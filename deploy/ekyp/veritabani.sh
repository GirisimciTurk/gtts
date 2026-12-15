#!/usr/bin/env bash
# Database steps of the move (tasi.sh calls them; each also works on its own).
#
#   veritabani.sh donustur <döküm> <çıktı>   OLD server: whole-database dump → dump of schema `synchub` only.
#                                            Needs Docker; works in a throwaway PostgreSQL 16 container.
#   veritabani.sh sayim                      SQL: exact row count of every SyncHUB table (stdin of psql).
#   veritabani.sh yukle <döküm>              EKYP server, root: roles, extension, schema. Passwords come from the
#                                            environment: POSTGRES_OWNER_PASSWORD, GTTS_APP_PASSWORD, GTTS_IMHA_PASSWORD.
#                                            Refuses when the schema already exists.
#   veritabani.sh kaldir                     EKYP server, root: drops the schema (undo of an unfinished move).
#
# PSQL / PG_RESTORE override how the EKYP database is reached (default: sudo -u postgres, database ekyptr).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DB=${EKYP_DB:-ekyptr}
PSQL=${PSQL:-"sudo -u postgres psql -X -q -v ON_ERROR_STOP=1 -d $DB"}
PG_RESTORE=${PG_RESTORE:-"sudo -u postgres pg_restore -d $DB"}
die() { echo "✗ $*" >&2; exit 1; }

# The same query before and after: compares the two layouts table by table (partitions are counted by their parent).
SAYIM="SELECT c.relname, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r','p') AND NOT c.relispartition AND n.nspname = (SELECT relnamespace::regnamespace::text FROM pg_class WHERE relname = 'agent_events' AND relkind = 'p')
  ORDER BY 1"

case "${1:-}" in
donustur)
	in=${2:?döküm}; out=${3:?çıktı}
	c="synchub-donustur-$$"
	trap 'docker rm -f "$c" >/dev/null 2>&1 || true' EXIT
	docker run -d --name "$c" --network none -e POSTGRES_USER=gtts_owner -e POSTGRES_PASSWORD=gecici -e POSTGRES_DB=gtts \
		postgres:16-alpine >/dev/null
	# During its first start PostgreSQL listens only on the socket; ready when TCP answers.
	for _ in $(seq 1 120); do docker exec "$c" pg_isready -q -h 127.0.0.1 -U gtts_owner -d gtts && break; sleep 1; done
	for r in gtts_app gtts_imha gtts_kullanici gtts_app_user gtts_imha_user; do
		docker exec "$c" psql -X -q -v ON_ERROR_STOP=1 -U gtts_owner -d gtts -c "CREATE ROLE $r NOLOGIN"
	done
	docker exec -i "$c" pg_restore -U gtts_owner -d gtts --exit-on-error <"$in"
	docker exec -i "$c" psql -X -q -U gtts_owner -d gtts <"$HERE/sema.sql"
	docker exec "$c" pg_dump -U gtts_owner -d gtts --format=custom --schema=synchub >"$out"
	;;
sayim)
	echo "$SAYIM"
	;;
yukle)
	in=${2:?döküm}
	: "${POSTGRES_OWNER_PASSWORD:?}" "${GTTS_APP_PASSWORD:?}" "${GTTS_IMHA_PASSWORD:?}"
	[ "$($PSQL -Atc "SELECT count(*) FROM pg_namespace WHERE nspname = 'synchub'")" = 0 ] \
		|| die "synchub şeması zaten var; taşıma tamamlanmadıysa önce: veritabani.sh kaldir"
	q() { printf "'%s'" "${1//\'/\'\'}"; }
	# The owner is NOT a superuser here. Group roles must exist before the grants in the dump are restored.
	$PSQL <<-SQL
		SET log_statement = 'none';
		SET log_min_error_statement = 'panic';
		DO \$\$
		DECLARE r text;
		BEGIN
		    FOREACH r IN ARRAY ARRAY['gtts_owner','gtts_app','gtts_imha','gtts_kullanici','gtts_app_user','gtts_imha_user'] LOOP
		        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF;
		    END LOOP;
		END \$\$;
		ALTER ROLE gtts_owner     LOGIN NOSUPERUSER PASSWORD $(q "$POSTGRES_OWNER_PASSWORD");
		ALTER ROLE gtts_app_user  LOGIN NOSUPERUSER PASSWORD $(q "$GTTS_APP_PASSWORD");
		ALTER ROLE gtts_imha_user LOGIN NOSUPERUSER PASSWORD $(q "$GTTS_IMHA_PASSWORD");
		GRANT gtts_app TO gtts_app_user;
		GRANT gtts_imha TO gtts_imha_user;
		GRANT gtts_kullanici TO gtts_app;
		ALTER ROLE gtts_owner     IN DATABASE $DB SET search_path = synchub, public;
		ALTER ROLE gtts_app_user  IN DATABASE $DB SET search_path = synchub, public;
		ALTER ROLE gtts_imha_user IN DATABASE $DB SET search_path = synchub, public;
		CREATE EXTENSION IF NOT EXISTS btree_gist SCHEMA public;
	SQL
	$PG_RESTORE --exit-on-error --single-transaction <"$in"
	$PSQL -c "ANALYZE" >/dev/null
	;;
kaldir)
	$PSQL -c "DROP SCHEMA IF EXISTS synchub CASCADE"
	;;
*) sed -n '2,16p' "$0"; exit 2 ;;
esac
