#!/bin/sh
# Yedek testi için pg_dump: üretimdeki imajla aynı ana sürüm (PostgreSQL 16), Docker'da. Yeni sürüm bir
# pg_dump'ın yazdığı döküm, geri yükleme betiğindeki pg_restore 16 ile açılamaz. Bağlantı ortamdan.
exec docker run --rm -i --network host -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGDATABASE \
  postgres:16-alpine pg_dump "$@"
