#!/bin/sh
# Yalnızca veritabanı ilk kez oluşturulurken çalışır (docker-entrypoint-initdb.d).
# Grup rollerini (gtts_app, gtts_imha) migration 0002 oluşturur ve yetkileri verir;
# burada onlara üye olacak giriş kullanıcıları açılır.
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_pw="$GTTS_APP_PASSWORD" -v imha_pw="$GTTS_IMHA_PASSWORD" <<'SQL'
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE ROLE gtts_app NOLOGIN;
CREATE ROLE gtts_imha NOLOGIN;
CREATE ROLE gtts_app_user LOGIN PASSWORD :'app_pw' IN ROLE gtts_app;
CREATE ROLE gtts_imha_user LOGIN PASSWORD :'imha_pw' IN ROLE gtts_imha;
SQL
