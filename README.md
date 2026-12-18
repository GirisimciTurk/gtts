# SyncHUB

> Ürünün eski adı GTTS (Girişimci Türk Takip Sistemi); 9 Aralık 2026'da SyncHUB oldu. Kurulu bilgisayarlar ve
> sunucular bozulmasın diye teknik adlar aynı kaldı: `GTTS_*` ortam değişkenleri, `X-GTTS-*` başlıkları,
> `HKLM\SOFTWARE\GTTS` ve `C:\ProgramData\GTTS`, `gtts-agent` paket ve servis adları, `@gtts/*` paketleri,
> `gtts` veritabanı ve rolleri, sertifika adları (`CN=GTTS`), apt deposunun Origin/Label değeri.

Çalışma süresi ve görev takip sistemi. Ajan içerik kaydetmez; yalnızca olay türünü ve
zamanını gönderir, bütün hesaplama Zaman Servisinde yapılır.

- **Şartname (v2):** https://claude.ai/artifact/6ESdxvFmqGJa4rPfd1i5LT — bütün kararların kaynağı
- **v1 şartname (PDF):** ekibin yerel kopyasında (depoda değil)
- **Lisans:** [GNU Affero Genel Kamu Lisansı v3](LICENSE) (AGPL-3.0-only)

> Çalışanlardan gerçek veri toplanmadan önce 0. aşamanın hukuki işleri tamamlanmalıdır:
> aydınlatma metninin tebliği, KVKK m.9 yurt dışı aktarım sözleşmesi ve avukat incelemesi.

## Yapı

| Klasör | İçerik |
| --- | --- |
| `packages/api` | Ortak API sözleşmesi: zod şemaları ve üretilen `openapi.json`. CRM ve React Native uygulaması tipleri buradan alır |
| `server` | Zaman Servisi: TypeScript, Fastify, Drizzle, PostgreSQL 16 |
| `server/migrations` | Elle yazılmış SQL migration'ları (şemanın kaynağı) |
| `agent` | Masaüstü ajanı: Rust workspace. `gtts-agent` sistem servisi, `gtts-tray` kullanıcı süreci (tepsi, boşta algılama), `gtts-ui` pencereler (Tauri, gerektiğinde), `gtts-agent-core` ortak çekirdek |
| `deploy` | Docker Compose (Caddy, PostgreSQL, Redis, RustFS, ClamAV, Zaman Servisi) |
| `tools/deneme-panel` | Deneme paneli (React + Vite + Tailwind); deneme CRM'i `/panel/` altında sunar. Geliştirme: deneme CRM'i :9100'de çalışırken `pnpm --filter @gtts/deneme-panel dev` |
| `tools/dev-crm` | Sahte CRM (cihaz akışı, token, JWKS): geliştirmede Caddy yerine yerel mTLS vekiliyle; sunucuda gerçek CRM bağlanana kadar deneme ortamı (aşağıda) |

## Geliştirme

Gerekenler: Node 24, pnpm, Rust (stable), Docker.

```sh
pnpm install
pnpm --filter @gtts/api build

# Test veritabanı
docker run -d --rm --name gtts-test-pg -e POSTGRES_PASSWORD=gtts -e POSTGRES_DB=gtts_test \
  -p 55432:5432 postgres:16-alpine

# Testler (TEST_DATABASE_URL yoksa entegrasyon testleri atlanır; veritabanı sıfırlanır)
TEST_DATABASE_URL=postgres://postgres:gtts@localhost:55432/gtts_test pnpm test

# Yük ölçümü (300 kişi, 60 günlük olay; ayrı veritabanı, sıfırlanır): uç nokta süreleri ve en pahalı sorgular
YUK_DATABASE_URL=postgres://postgres:gtts@localhost:55432/gtts_yuk pnpm --filter @gtts/server exec tsx test/yuk.ts

# Sunucu
DATABASE_URL=postgres://postgres:gtts@localhost:55432/gtts_test pnpm db:migrate
DATABASE_URL=postgres://postgres:gtts@localhost:55432/gtts_test pnpm dev

# OpenAPI belgesini yeniden üret (rota şeması değişince)
pnpm --filter @gtts/server openapi

# Ek deposu (RustFS), gerçek ClamAV ve SMTP (Mailpit) testleri (CI'da "Ek deposu, ClamAV ve SMTP" işi)
docker run -d --rm --name gtts-test-rustfs -p 127.0.0.1:59000:9000 -e RUSTFS_VOLUMES=/data \
  -e RUSTFS_ACCESS_KEY=gtts -e RUSTFS_SECRET_KEY=gtts-test-secret rustfs/rustfs:1.0.7
docker run -d --rm --name gtts-test-clamav -p 127.0.0.1:53310:3310 clamav/clamav:1.5-debian13-slim
server/test/helpers/s3-policies.sh http://127.0.0.1:59000 gtts gtts-test-secret
docker run -d --rm --name gtts-test-mailpit -p 127.0.0.1:51025:1025 -p 127.0.0.1:58025:8025 axllent/mailpit:v1.29
cd server && TEST_S3_ENDPOINT=http://127.0.0.1:59000 TEST_S3_POLICIES=1 TEST_CLAMAV_HOST=127.0.0.1 \
  TEST_CLAMAV_PORT=53310 TEST_SMTP_HOST=127.0.0.1 TEST_SMTP_PORT=51025 TEST_SMTP_API=http://127.0.0.1:58025 \
  pnpm vitest run test/s3-store.int.test.ts test/s3-policies.int.test.ts test/clamav.int.test.ts test/smtp.int.test.ts; cd ..

# Ajan testleri
cd agent && cargo test --workspace
```

### Yerelde uçtan uca (sahte CRM + mTLS + ajan)

```sh
mkdir -p .dev && pnpm --filter @gtts/server device-ca "$PWD/.dev"   # cihaz CA'sı (bir kez)
pnpm --filter @gtts/dev-crm start        # CRM :9000, mTLS vekili :8443 → :8080

# Zaman Servisi (ayrı terminal); CRM_ISSUER'daki personel numarası employees.crm_personel_id ile eşleşmeli
cd server && DATABASE_URL=postgres://postgres:gtts@localhost:55432/gtts_dev \
  CRM_JWKS_URL=http://localhost:9000/jwks CRM_ISSUER=http://localhost:9000 \
  DEVICE_CA_CERT_FILE=../.dev/device-ca.pem DEVICE_CA_KEY_FILE=../.dev/device-ca-key.pem \
  CLIENT_CERT_HEADER=X-Client-Cert pnpm dev

# Ajan (ayrı terminal)
export GTTS_SERVER_URL=https://localhost:8443/api/v1 GTTS_CRM_ISSUER=http://localhost:9000 \
  GTTS_STATE_DIR=$PWD/.dev/agent GTTS_SERVER_CA_FILE=$PWD/.dev/tls-ca.pem RUST_LOG=info
cargo run --manifest-path agent/Cargo.toml -p gtts-agent -- register --sahiplik SIRKET
#   → gösterilen adresi açın: ali@sirket.test / gtts  (DEV_CRM_USERS ile değiştirilir)
cargo run --manifest-path agent/Cargo.toml -p gtts-agent

# CRM ekranı token'ı (Benim günüm, Canlı durum denemek için)
curl -s localhost:9000/dev/token -d '{"sub":"CRM-1"}'
```

## Kurulum (sunucu)

```sh
cd deploy && cp .env.example .env              # parolalar, GTTS_DOMAIN, CRM_JWKS_URL, CRM_ISSUER
mkdir -p secrets && sudo chown 1000:1000 secrets   # imajdaki node kullanıcısı
docker compose run --rm --no-deps -v "$PWD/secrets:/out" migrate \
  node server/dist/tools/device-ca.js /out      # cihaz CA'sı (bir kez; anahtarı yedekleyin)
# Ek deposu kök anahtarı (yalnızca kova kurulumu): .env'deki RUSTFS_ACCESS_KEY / RUSTFS_SECRET_KEY
. ./.env && printf %s "$RUSTFS_ACCESS_KEY" > secrets/s3-root-access-key && printf %s "$RUSTFS_SECRET_KEY" > secrets/s3-root-secret-key
openssl rand -base64 32 > secrets/ozel-ek-anahtari   # sağlık raporu ekleri (bir kez; yedekleyin)
printf %s 'SMTP-PAROLASI' > secrets/smtp-password     # .env'de SMTP_HOST verildiyse (bildirim özet e-postası)
openssl rand -hex 32 > secrets/ekyp-hook-secret   # .env'de EKYP_HOOK verildiyse; EKYP ekibine ayrı yoldan verilir
docker compose up -d rustfs && docker compose run --rm bucket-init   # kova, nesne kilidi açık
# Uygulama anahtarı (yazar, okur, kilidi uzatır; silemez) → secrets/s3-access-key, s3-secret-key
# (aşağıdaki "Ek deposu hesapları"); yedek klasörü, ofisin okuma hesabı ve .env'de BACKUP_AGE_RECIPIENTS
# (aşağıdaki "Yedekleme"), sonra:
docker compose up -d
```

### Güncelleme ve geri dönüş

Yeni sürüm yönetici bilgisayarından (ya da CI'dan, aşağıda) kurulur:

```sh
GTTS_SUNUCU=root@<sunucu> GTTS_ALAN=<alan> GTTS_SSH="ssh -i ~/.ssh/<anahtar>" deploy/kur.sh [COMMIT]
```

Betik commit'in CI'ı başarılı değilse kurmaz; kaynağı `/opt/gtts`'e açar, `.env`'e `GTTS_SURUM=<commit>`
yazar, imajları bu etiketle derler (`gtts-server:<commit>`) ve servisleri yeniden başlatır. `/health`
yanıtında yeni commit 3 dakika içinde "ok" görünmezse günlükleri yazar ve önceki commit'e döner (önceki
imaj önbellekte). Son üç sürümün imajı saklanır. Migration'lar geri alınmaz; bu yüzden her migration
bir önceki sürümün koduyla da çalışmalı: sütun ve tablo eklenir, kaldırma bir sonraki sürüme bırakılır.

Dış imajlar (`postgres`, `caddy`, `redis`, `rustfs`, `clamav`, Dockerfile'lardaki `node`) özetle
sabitlidir; Dependabot haftada bir güncelleme PR'ı açar (`.github/dependabot.yml`), bağımlılıklardaki
bilinen açıklar "Güvenlik taraması" iş akışında (`cargo audit`, `pnpm audit`) her push'ta ve haftada
bir denetlenir.

Gece uçtan uca testi (`.github/workflows/gece.yml`, İstanbul saatiyle 02:00; elle de başlatılır): main'in
kaynağıyla bütün yığını kurar (alan adı `localhost`, Caddy'nin yerel CA'sı, deneme CRM'i), gerçek ajanı
cihaz girişiyle kaydeder (kod betikle onaylanır), tepsi kanalından hesap bilgisi, tanılamalı sorun
bildirimi ve bir ek gönderir; panelden cihaz sürümünü, bildirimleri, sistem sağlığını ve "Verilerimi
indir"i denetler, yedeği bir kez alıp ofis anahtarıyla açar. Başarısız olursa GitHub e-posta gönderir.
Yerelde (80 ve 443 boşken): `cargo build --release -p gtts-agent` ve `deploy/e2e/uctan-uca.sh`.

CI'dan kurulum (`.github/workflows/kurulum.yml`): main'de CI başarıyla bitince deneme ortamına kurar; o
çalışmada Windows paketi derlendiyse (aşağıda, "Windows derlemesi") onu da depoya koyar. Kurulum için ayrı bir ssh anahtarı üretilip sunucuya eklenir,
gizli yarısı GitHub'a konur:

```sh
ssh-keygen -t ed25519 -N '' -f gtts_kurulum -C gtts-kurulum
ssh-copy-id -i gtts_kurulum.pub root@<sunucu>
gh secret set GTTS_DEPLOY_SSH_KEY < gtts_kurulum && rm gtts_kurulum
gh variable set GTTS_DEPLOY_HOST --body root@<sunucu>
gh variable set GTTS_DEPLOY_ALAN --body <alan>
gh variable set GTTS_DEPLOY_KNOWN_HOSTS --body "$(ssh-keyscan -t ed25519 <sunucu-ip>)"
```

Gizli yokken iş bir not yazıp geçer.

### Ek deposu hesapları

Uygulama kök anahtarla çalışmaz: kilitli eki silebilecek yetki yalnızca ayrı imha hesabındadır.
`deploy/rustfs/` altındaki politikalar RustFS 1.0.7'de CI'da her gönderimde denenir (uygulama anahtarı
silmede ve kilidi aşmada `AccessDenied`, imha anahtarı yazmada `AccessDenied`, imha bütün sürümleri siler;
`server/test/s3-policies.int.test.ts`, kurulum `server/test/helpers/s3-policies.sh`). Hesaplar RustFS imajındaki
`rc` istemcisiyle kurulur (MinIO istemcisi `mc` arşivlendi, dağıtılmıyor); `deploy` klasöründe:

```sh
. ./.env
printf gtts-app > secrets/s3-access-key && openssl rand -hex 20 > secrets/s3-secret-key
IMHA_SECRET=$(openssl rand -hex 20); echo "$IMHA_SECRET"   # imha görevlisine verilir, sunucuya konmaz
docker compose run --rm --no-deps -v "$PWD/rustfs:/p:ro" --entrypoint sh \
  -e RK="$RUSTFS_ACCESS_KEY" -e RS="$RUSTFS_SECRET_KEY" -e APP_SECRET="$(cat secrets/s3-secret-key)" \
  -e IMHA_SECRET="$IMHA_SECRET" rustfs -c '
    set -e
    rc alias set g http://rustfs:9000 "$RK" "$RS" >/dev/null
    rc admin policy create g gtts-app  /p/gtts-app-policy.json
    rc admin policy create g gtts-imha /p/gtts-imha-policy.json
    rc admin user add g gtts-app  "$APP_SECRET"
    rc admin policy attach g gtts-app  --user gtts-app
    rc admin user add g gtts-imha "$IMHA_SECRET"
    rc admin policy attach g gtts-imha --user gtts-imha'
```

İmha (İK onayından sonra, imha görevlisi; tutanak `GET /attachment-destructions`'ta):

```sh
docker compose run --rm --no-deps -e IMHA_DATABASE_URL=postgres://gtts_imha_user:…@postgres:5432/gtts \
  -e ATTACHMENT_STORE=s3 -e S3_ENDPOINT=http://rustfs:9000 -e S3_BUCKET=gtts-ekler \
  -e S3_ACCESS_KEY_FILE=/imha/key -e S3_SECRET_KEY_FILE=/imha/secret -e IMHA_OPERATOR="Ad Soyad" \
  -v /guvenli/yer/imha:/imha:ro migrate node server/dist/tools/attachment-destroy.js
```

Kişi bazında imha (ayda bir, imha görevlisi; aynı ortamla `person-destroy.js`, önce `--deneme` ile
yalnızca listelenir): ayrılışının üzerinden 6 yıl geçmiş çalışanların verisi ve dosyaları silinir,
tutanak `GET /person-destructions`'ta (İK). Bekleyen kişi sayısı `GET /admin/health`'te görünür.

```sh
docker compose run --rm --no-deps -e IMHA_DATABASE_URL=… -e ATTACHMENT_STORE=s3 … \
  -v /guvenli/yer/imha:/imha:ro migrate node server/dist/tools/person-destroy.js --deneme
```

Deneme ortamında kurulumla denendi (2026-12-07, sunucu konteynerinde uygulamanın kendi depo ve tarayıcı
sınıflarıyla): ClamAV EICAR'ı yakalar, zararsız dosyaya temiz der; uygulama hesabı yönetişim kilidiyle yazar
ve okur, aynı anahtarın üzerine yazamaz, kilidi aşarak silemez; imha hesabı yazamaz, kilitli nesneyi bütün
sürümleriyle siler; `person-destroy.js --deneme` imha veritabanı hesabıyla çalışır.

`secrets/device-ca-key.pem` kaybolursa ya da değişirse bütün cihazlar yeniden kaydolmak zorundadır.
`secrets/ozel-ek-anahtari` kaybolursa sağlık raporu ekleri okunamaz. Ek kovası nesne kilidi açık
oluşturulmalıdır (sonradan açılamaz); `bucket-init` kova varsa kilidin açık olduğunu denetler.
Zaman Servisinin portu dışarı açılmaz; `X-Client-Cert` başlığına yalnızca Caddy üzerinden güvenilir.

### Yedekleme

Şartname: veritabanının ve dosya deposunun günlük şifreli yedeği ofisteki bir cihaza (NAS ya da ofis
sunucusu) alınır, geri yükleme ayda bir denenir.

- **Sunucu** (`backup` servisi, `server/src/backup/backup.ts`): her gün 03:30'da (İstanbul) tablo sahibi
  olarak `pg_dump` alır, ek deposunun yeni nesnelerini kopyalar; hepsini [age](https://age-encryption.org)
  ile ofisin açık anahtarına şifreleyip `/var/backups/gtts`'e yazar. Çözme anahtarı sunucuda yoktur.
  Dökümler 14 gün tutulur. Depodan kalkan (imha edilen) ekin kopyası 14 gün `silinen/` altında durur, sonra
  silinir; bir hata depoyu boşaltırsa ekler bu sürede geri getirilebilir. Her çalışma `backup_runs`'a
  yazılır. 26 saat başarılı yedek yoksa ya da son deneme başarısızsa `YEDEK` alarmı açılır
  (`GET /admin/health`, alarm e-postası).
- **Ofis cihazı** (`deploy/ofis/yedek-cek.sh`, her gün 06:00): yedekleri sunucudaki salt okunur
  `gtts-yedek` hesabıyla rsync ile çeker. Veritabanı dökümlerini 30 gün tutar; sunucu ele geçirilip
  yedekler silinse de ofisteki dökümler kalır. İmha edilen veri yedeklerde en fazla 30 gün kalır.
- **Aylık geri yükleme denemesi** (`deploy/ofis/yedek-dogrula.sh`, yalnızca Docker gerekir): en yeni
  dökümü geçici bir PostgreSQL'e geri yükler, sayıları yazar, her etkin ekin dosyasının yedekte
  olduğunu denetler ve örnek eklerin şifresini çözer. Çıktı aylık deneme kaydına eklenir. Betik CI'da
  her gönderimde gerçek bir yedekle çalıştırılır (`server/test/backup.int.test.ts`).

Kurulum:

```sh
# Ofiste: yedek anahtarı (gizli anahtar ofiste kalır; parola yöneticisine ve kâğıda da yedekleyin).
docker run --rm alpine sh -c 'apk add -q age && age-keygen' > gtts-yedek.key   # "# public key: age1…"
ssh-keygen -t ed25519 -N '' -f ~/.ssh/gtts_yedek                              # çekme hesabının SSH anahtarı
# Sunucuda: .env'de BACKUP_AGE_RECIPIENTS=age1… (yukarıdaki açık anahtar), sonra
sudo deploy/yedek-erisimi.sh gtts_yedek.pub     # /var/backups/gtts ve salt okunur gtts-yedek hesabı
docker compose up -d backup && docker compose logs backup   # ilk yedek hemen alınır
# Ofiste: zamanlanmış görevler
#   0 6 * * *  /opt/gtts/yedek-cek.sh gtts.sirket.com /volume1/gtts-yedek
#   ayda bir:  /opt/gtts/yedek-dogrula.sh /volume1/gtts-yedek /guvenli/yer/gtts-yedek.key
```

Felaket durumunda: yeni sunucuda `postgres` servisi boş veritabanıyla açılır (`postgres-init` rolleri
kurar), döküm `age -d -i gtts-yedek.key db/gtts-….dump.age | docker compose exec -T postgres pg_restore
-U gtts_owner -d gtts` ile, ekler `ekler/` altındaki dosyalar çözülüp aynı anahtarlarla kovaya
yazılarak geri getirilir. `secrets/` (cihaz CA'sı, özel ek anahtarı) yedekte değildir; kurulumda ayrıca
güvenli bir yere alınır.

### Deneme ortamı (gerçek CRM bağlanana kadar)

Ürünü CRM olmadan uçtan uca denemek için sunucuda **deneme CRM'i** (`tools/dev-crm`, compose profili
`deneme`) çalıştırılır: ajan girişi (cihaz akışı), token ve JWKS, ilk kurulumda organizasyon dosyasından
personel ve ofis aktarımı, `https://<alan>/deneme-crm/panel/` altında **deneme paneli** (`tools/deneme-panel`,
React + Vite + Tailwind; telefonda da kullanılır): Bugünüm (sabah planı, Günlük işlerim, açık işler, Başarı Puanı ve kupalar, sorular,
“Bugün ne başardın?” sorusuyla akşam raporu, saha bildirimi, düzeltme talebi; saatler kapalı bölümde), Haftam, İzinlerim (talep, geri çekme, bakiye), Canlı durum, Ekip planları, Günlük
özetler (ekip ve kişi süzgeci, CSV, gerekçeyle dakika düzeyinde çizelge), Bildirimler (okundu, ilgili ekrana
gitme), Görevler, **Kupa ve alkış** (takdir jetonları, şirket içi kupa akışı), **Soru Sor** (adıyla ya da anonim soru, Haftanın Merak Sorusu), **Açık Görev Pazarı** (ilan, üstlenme); serbest uzmana **İş beyanım** (haftalık süre ve teslim beyanı); herkese **Başarı Puanı** (aylık BP dökümü, kademe, onur listesi; Günün Yıldızına ana ekranda tebrik); İK ve muhasebeye **Başarı ödülleri** ve **Hakediş** (ödeme profilleri, ay sonu, CSV/Excel aktarımı); herkese **Hakedişim**, **Kahve Ruleti** ve **Demo Day**; yöneticiye ve İK'ya **İstisnalar** ve **Onay kuyruğu** (izin, zaman düzeltmesi, saha
bildirimi, haftalık fazla çalışma; menüde bekleyen sayısı); İK ve muhasebeye **Puantaj** (aylık çizelge, onaylı fazla çalışma, Excel/CSV); yetkiye göre **Personel** (işe alma, Excel/CSV'den toplu aktarım, kart, mesai, mola hakkı, yetkiler, işten
çıkarma), **Birimler ve mola**, **Yetkiler** (şablonlar), mesai yetkisiyle **Vardiyalar** (şablonlar, haftalık çizelge, vardiya izni), İK'ya **Tatiller ve izin türleri** (takvimi onaylama), genel müdür ve İK'ya **Denetim kaydı**; sistem yönetimi yetkisine Cihazlar, Ofisler,
Sistem sağlığı. Panel, oturumdaki kişi adına 10 dakikalık token üretip istekleri Zaman Servisine iletir
(yazma istekleri `x-gtts-panel` başlığıyla); yetkiyi Zaman Servisi uygular.

Şifreler (2026-12-05): ortak deneme şifresi kalktı; herkes kişiye özel şifresiyle girer (panel ve ajanın
cihaz girişi). Şifresi olmayan hesap giremez ve "Şifren tanımlı değil; yöneticinden ya da İK'dan geçici
şifre iste." görür. Yönetici işe alırken ilk şifreyi verir (form rastgele üretir); Excel'den toplu aktarımda
her kişiye ayrı geçici şifre üretilir ve liste bir kez gösterilir (kopyala, CSV). Şifresini unutana
kartından geçici şifre verilir: yetkiyi Zaman Servisi denetler (`POST /manage/employees/{id}/password-reset`:
birimi kapsayan `PERSONEL_DUZENLE`; kendine, genel müdüre, kendi yöneticisine ve sende olmayan bir yetkisi
olan kişiye verilmez), denetim kaydına `SIFRE_SIFIRLAMA` yazar ve kişiye bildirim gider. Geçici şifreyle
giren kişiye Hesabım'dan kendi şifresini belirlemesi hatırlatılır; şifre değişince ya da sıfırlanınca
kişinin açık panel oturumları kapanır. Şifreler yalnızca deneme CRM'inde scrypt özeti olarak tutulur
(`/data/sifreler.json`), Zaman Servisine gitmez: gerçek CRM bağlanınca giriş onundur. Hatalı girişte
hesap başına 5, adres başına 20 denemeden sonra bekleme süresi artar (en çok 15 dakika / 1 saat). Ajanın
cihaz girişi sayfasında kod, e-posta ve şifreden sonra isteyen bilgisayarın adı gösterilir; kişi Onayla ya
da Reddet der (ret ajana `access_denied` döner).

Kimse giremiyorsa ya da şifresi olmayan biri varsa operatör konteynerin içinden geçici şifre verir (kişi
ilk girişte kendi şifresini belirler; denetim kaydına yazılmaz, sunucu erişimi olan operatör içindir):

```sh
docker compose exec deneme-crm node_modules/.bin/tsx src/sifre.ts ayse@sirket.com.tr   # ya da personel no; şifre gizli sorulur, boşsa üretilir
printf '%s\n' "$YENI_SIFRE" | docker compose exec -T deneme-crm node_modules/.bin/tsx src/sifre.ts P-0007
docker compose exec -T deneme-crm node_modules/.bin/tsx src/sifre.ts --sifresizler > gecici-sifreler.csv   # şifresi olmayan herkese
```

Geçiş: `.env`'de `DENEME_ORTAK_SIFRE_GECIS=1` (compose'da deneme-crm ortamına geçirilir) iken kişiye özel
şifresi olmayan hesaplar ortak şifreyle (`secrets/deneme-crm-sifre`) girebilir; açılışta kaç hesabın
şifresiz olduğu günlüğe yazılır. Herkes kendi şifresini belirleyince satır silinir ve deneme CRM'i yeniden
başlatılır.

Yönetim modeli (2026-12-04 kararı): personel, mesai, birimler, mola kuralları ve yetkiler SyncHUB'da
yönetilir (`/api/v1/manage/...`); CRM yalnızca giriş kimliği sağlar. Şirket biriminin yöneticisi (genel
müdür) her yetkiye sahiptir ve başkalarına rol şablonu (Müdür yardımcısı, Ekip lideri, İnsan kaynakları,
Muhasebe, Sistem yöneticisi ya da kendi şablonları) veya tek tek yetki verir; her atamanın kapsamı tüm
şirket ya da bir birimdir (alt birimler dahil). Yetki veren yalnızca sahip olduğu yetkiyi kendi kapsamında
verebilir, kendine veremez; şablondan gelen tek bir yetki kişiden kaldırılabilir. Birim yöneticileri kendi
birimlerinde personeli görür ve görev atar. Her değişiklik denetim kaydına yazılır. Günlük mola hakkı
kişide ya da birimde tanımlanır; aşılınca `MOLA_ASIMI` istisnası üretilir.

```sh
cd deploy
cp deneme/deneme-crm.example.json secrets/deneme-crm.json   # ofisler, birimler, personel (+ roller); düzenleyin
openssl rand -base64 12 > secrets/deneme-crm-sifre   # yalnızca geçiş kipinde kullanılır
sudo chown 1000:1000 secrets/deneme-crm.json secrets/deneme-crm-sifre
mkdir -p caddy-ek && cp deneme/deneme-crm.caddy caddy-ek/
# .env:
#   COMPOSE_PROFILES=deneme
#   CRM_ISSUER=https://<alan>/deneme-crm
#   CRM_JWKS_URL=http://deneme-crm:9000/jwks
docker compose up -d --build
docker compose logs deneme-crm    # "aktarım: …" satırı: personel ve ofisler Zaman Servisinde
# İlk yöneticiye (genel müdür) şifre; sonra herkese panelden verilir:
docker compose exec deneme-crm node_modules/.bin/tsx src/sifre.ts <genel-müdürün-e-postası>
```

Windows'ta çift tıklanarak kurulum için `deneme/gtts-kur.cmd` alan adıyla depoya konur:

```sh
sed 's/__ALAN__/<alan>/' deneme/gtts-kur.cmd > depo/windows/gtts-kur.cmd
sed 's/__ALAN__/<alan>/' deneme/gtts-sac-kapat-kur.cmd > depo/windows/gtts-sac-kapat-kur.cmd
```

Windows 11'de Akıllı Uygulama Denetimi açıksa SyncHUB'ın kendi sertifikasıyla imzalı paketi çalıştırılmaz:
kurulum `msiexec 1603` (Hata 1920, servis başlatılamadı) ile geri alınır, Sistem günlüğünde "Uygulama
Denetimi ilkesi bu dosyayı engelledi" yazar. Denetim zorlamadaysa paketin kendisi de reddedilebilir:
`msiexec 1625`, kurulum günlüğünde `Note: 1: 1718` (18 Ara 2026, sıkı ayarlı Windows 11 sanal makinesinde
görüldü); `kur.ps1` iki durumda da nedeni söyler. Deneme için `gtts-sac-kapat-kur.cmd` denetimi (onay
istedikten sonra) kapatıp kurulumu yapar; çalışan bilgisayarları için kalıcı çözüm paketi tanınmış bir
kod imzalama sertifikasıyla imzalamaktır.

Deneme ortamının MSI'ı adresleri içinde taşır (CI'ın `gtts-agent-msi-deneme-ortami` çıktısı;
`build-msi.ps1 -ServerUrl https://<alan>/api/v1 -CrmIssuer https://<alan>/deneme-crm`), `depo/windows/`
altına konur. Çalışan yönetici PowerShell'de `irm https://<alan>/depo/windows/kur.ps1 | iex` çalıştırır
ya da `gtts-kur.cmd`'yi indirip çift tıklar (aynı betiği çalıştırır; tarayıcıyla indirildiği için
SmartScreen bir kez sorabilir); ikisi de şirketin imza sertifikasını ekleyip paketi denetleyerek kurar
(→ Şirket bilgisayarlarına kurulum). Kurulumdan sonra servis CRM girişini kendisi başlatır, tepsi giriş
sayfasını tarayıcıda açar; çalışan şirket e-postası ve şifresiyle giriş yapınca bilgisayar kaydolur.
Sayfa kapanırsa tepsi menüsünde "Bu bilgisayarı kaydet" durur. Sahiplik varsayılan olarak şirket
cihazıdır; kişisel bilgisayarda `msiexec /i gtts-agent.msi SAHIPLIK=KISISEL`.

Organizasyon dosyası yalnızca ilk açılışta bir kez aktarılır (`/data/ilk-aktarim-tamam`); sonra personel
panelden yönetilir ve deneme CRM'i giriş için kişi listesini SyncHUB'dan alır (`GET /sync/people`, 30 sn).
Panelden işe alınan kişi verilen ilk şifreyle hemen giriş yapabilir; organizasyon dosyasından gelenlere
şifreyi yönetici panelden ya da operatör `src/sifre.ts --sifresizler` ile verir. Ajan `GTTS_CRM_ISSUER=https://<alan>/deneme-crm` ile kurulur. Gerçek
CRM bağlanınca: `.env`'den `COMPOSE_PROFILES` satırı silinir, `CRM_*` gerçek CRM'e çevrilir,
`caddy-ek/deneme-crm.caddy` kaldırılır ve ajanlar yeniden kayıt olur (deneme CRM'inin token'ları geçersiz
olur). Alan adı değişince de ajanlarda `GTTS_SERVER_URL` / `GTTS_CRM_ISSUER` güncellenip yeniden kayıt
yapılır.

### EKYP ile giriş (verimx7 → SyncHUB)

14 Aralık 2026 kararı: SyncHUB, EKYP web uygulamasının içinde (verimx7 → SyncHUB, `/verimx7/synchub`) çerçevede
açılır ve kişi EKYP hesabıyla, ekran görmeden girer. Kimliği EKYP'nin OpenID Connect sağlayıcısı verir (Ekip
verimx7 ile aynı sağlayıcı, ikinci istemci); SyncHUB'da şifre tutulmaz.

- **Kim girer:** EKYP tarafında verimx7 erişimi olan hesap (kurucu ya da EKYP panelinden yetki verilen) ve
  e-postası doğrulanmış olmalı; erişimi olmayan EKYP'nin yetkilendirme ekranında reddedilir. SyncHUB tarafında
  EKYP'nin doğruladığı e-posta, **etkin bir çalışanın** e-postasıyla eşleşmeli (büyük-küçük harf fark etmez);
  eşleşmeyen "SyncHUB'da personel olarak kayıtlı değil" görür. Yani kişiyi Personel ekranından EKYP
  e-postasıyla işe almak girişini açar; işten çıkarmak kapatır.
- **Ne görür:** roller ve yetkiler eskisi gibi SyncHUB'dan gelir (genel müdür, birim yöneticisi, yetki
  şablonları; dosyadaki token rolleri). EKYP SyncHUB'da hiçbir yetki vermez; grup bilgisi de gelmez.
- **Akış:** deneme CRM'i (ağ geçidi) EKYP'nin gizli istemcisidir (authorization code, `client_secret_basic`).
  `GET /panel/sso/giris` EKYP'ye yönlendirir (state çerezi + nonce), `GET /panel/sso/donus` kodu değiştirir,
  ID token'ı EKYP'nin JWKS'iyle doğrular (iss, aud, nonce, süre) ve panel oturumunu açar. Zaman Servisi
  değişmez: yine yalnızca ağ geçidinin anahtarına (`CRM_ISSUER`/JWKS) güvenir, istek başına kısa token
  üretilir; EKYP'nin token'ı Zaman Servisine hiç gitmez.
- **Çerçeve ve çıkış:** panel yalnızca `EKYP_SSO_WEB_ORIGIN` tarafından çerçevelenebilir (`frame-ancestors`).
  EKYP her açılışta `…/panel/sso/giris`'i açar (çerçevede hep o anki EKYP kullanıcısı); EKYP'den çıkınca gizli
  çerçevede `…/panel/sso/cikis` açılır ve panel oturumu kapanır. EKYP oturumu yoksa panel EKYP'nin giriş
  ekranına gider.
- **Masaüstü ajanı:** cihaz sayfası (`/device`) yalnızca kodu sorar, "EKYP ile devam et" EKYP girişine gider;
  dönüşte Onayla / Reddet adımı açılır (aynı e-posta eşleşmesi).
- **Şifre ekranları:** bu kipte panelde şifre alanı yoktur (işe alma, toplu aktarım, şifre sıfırlama, Hesabım);
  `/panel/giris`, `/panel/sifre`, `/panel/personel-sifre` 403 döner. `src/sifre.ts` kurtarma komutu gereksizdir.

Ortam (deneme CRM'i; dördü birlikte ya da hiç, hiçbiri yoksa eski şifreli giriş):

| Değişken | Örnek (canlı) | Not |
| --- | --- | --- |
| `EKYP_SSO_ISSUER` | `https://api.ekyp.tr/oidc` | keşif: `<issuer>/.well-known/openid-configuration` |
| `EKYP_SSO_CLIENT_ID` | `synchub` | EKYP'de `OIDC_SYNCHUB_CLIENT_ID` |
| `EKYP_SSO_CLIENT_SECRET_FILE` | `/run/gtts/ekyp-sso-secret` | en az 32 karakter; EKYP'de `OIDC_SYNCHUB_CLIENT_SECRET` |
| `EKYP_SSO_WEB_ORIGIN` | `https://ekyp.tr` | çerçeveleyen ve çıkış mesajının gideceği köken |

Dönüş adresi sabittir: `<DEV_CRM_ISSUER>/panel/sso/donus` (canlıda `https://<alan>/deneme-crm/panel/sso/donus`);
EKYP'de `OIDC_SYNCHUB_REDIRECT_URIS`'e birebir yazılır.

**Canlıya alma (henüz yapılmadı) — yapılacaklar:**

1. Alan adı: SyncHUB'ı EKYP ile **aynı site** altında açın (ör. `synchub.ekyp.tr`). Panel çerezi
   `SameSite=Strict`; başka bir alan adında (ör. `sirket-synchub.com`) EKYP'nin çerçevesinde üçüncü taraf çerez
   sayılır ve tarayıcı göndermez, çerçevede oturum açılmaz.
2. Sırlar: `openssl rand -base64 48 > deploy/secrets/ekyp-sso-secret` (`chown 1000:1000`); aynı değer EKYP
   sunucusunun `.env`'ine `OIDC_SYNCHUB_CLIENT_SECRET` olarak (verimx7'nin sırrından farklı olmalı, EKYP
   açılışta denetler). Sır dosyası `docker-compose.override.yml` ile bağlanır:
   `services: { deneme-crm: { volumes: ["./secrets/ekyp-sso-secret:/run/gtts/ekyp-sso-secret:ro"] } }`.
3. SyncHUB `.env`: `COMPOSE_PROFILES=deneme`, `EKYP_SSO_*` (yukarıdaki tablo), `WEB_PANEL_URL=https://<alan>/deneme-crm/panel/`.
4. EKYP backend `.env`: `OIDC_SYNCHUB_CLIENT_ID=synchub`, `OIDC_SYNCHUB_CLIENT_SECRET`, `OIDC_SYNCHUB_REDIRECT_URIS`.
5. EKYP Caddyfile: `ekyp.tr`'nin CSP'sinde `frame-src`'e SyncHUB kökeni; `/oidc/authorize`'ın
   `frame-ancestors`'ına SyncHUB kökeni eklenir (çerçeve zinciri ekyp.tr → SyncHUB → ekyp.tr/oidc/authorize).
6. EKYP web `.env.production`: `VITE_SYNCHUB_URL=https://<alan>/deneme-crm/panel`.
7. İlk kurulum: organizasyon dosyasında (`secrets/deneme-crm.json`) genel müdürün e-postası EKYP kurucusunun
   doğrulanmış e-postası olmalı; diğer herkes panelden EKYP e-postasıyla işe alınır. Kişinin EKYP'de verimx7
   erişimi de açılmalı (EKYP paneli → verimx7).
8. Ajanlar: `GTTS_CRM_ISSUER=https://<alan>/deneme-crm` aynı kalır; kayıt artık EKYP girişiyle olur.

Yerelde (14 Aralık 2026, uçtan uca denendi): EKYP API :8080 (`OIDC_SYNCHUB_*`), EKYP web :5173
(`VITE_SYNCHUB_URL=http://localhost:9100/panel`), Zaman Servisi :8790, deneme CRM'i :9100
(`DEV_CRM_ISSUER=http://localhost:9100`, `EKYP_SSO_ISSUER=http://localhost:8080/oidc`,
`EKYP_SSO_WEB_ORIGIN=http://localhost:5173`).

## Veritabanı kuralları

- Şemanın kaynağı `server/migrations/*.sql` dosyalarıdır. Uygulanmış bir dosya değiştirilmez;
  her değişiklik yeni bir dosyadır (çalıştırıcı özet uyuşmazlığında durur).
- `server/src/db/schema.ts` yalnızca uygulamanın sorgu yazdığı tabloları Drizzle ile tanımlar
  ve SQL ile uyumlu tutulur. Bölümleme, EXCLUDE kısıtları, roller ve RLS yalnızca SQL'dedir.
- Uygulama `gtts_app`, imha işi `gtts_imha` rolüyle bağlanır. Ham olay ve girdi tablolarında
  uygulamanın UPDATE/DELETE yetkisi yoktur.
- `agent_events` aylık bölümlenir. Günlük hesaplama işi her turda bu ay ve sonraki iki ayın bölümünü
  açar (`gtts_ensure_month_partition`, tablo sahibi yetkisiyle çalışan SECURITY DEFINER fonksiyon).
- **Satır düzeyi güvenlik (RLS):** CRM kullanıcısı adına yapılan sorgular `withViewer` ile tek bir
  salt okunur işlemde `gtts_kullanici` rolüne geçer ve izleyeni `gtts.kullanici`/`gtts.ik` ayarlarıyla
  bildirir. Politikalar (0009): süre verisi (time_entries, classifications, allocations, timer_events,
  daily_plans, daily_summaries) kendisi ve yönetici zinciri; ham olaylar ve toplantılar canlı durum
  görünürlüğüyle (ekip, yönetici zinciri, ofis müdürü, İK). Kolon düzeyi (0013): tablolar en dar kapsamla
  açılır, daha geniş kitle kırpılmış görünümlerden okur — `mesai_ozetleri` (İK: yalnızca mesai kolonları),
  `plan_kartlari` (ekip arkadaşı: plan/rapor ve görevler, süresiz), `izin_gorunumu` (ekip ve ofis müdürü
  yalnızca "izinli"; yönetici türü görür ama raporlu gün türsüz; İK türüyle), `saha_gorunumu` (ekip ve
  ofis müdürü yalnızca "sahada"; yönetici ve İK notuyla). tasks ve daily_plan_items da RLS altındadır.
  Ajan, senkronizasyon ve işler `gtts_app` rolüyle çalışır. Yeni bir CRM ekranı uç noktası mutlaka
  `withViewer` içinde okumalıdır.
- Ham SQL okumaları `queryRows` ile yapılır: `db.execute` zaman damgalarını metin döndürür.

### Kayıt mühürleri (kurcalanmazlık kanıtı)

Günlük iş her UTC günü kapandıktan 10 dakika sonra o gün yazılan kayıtları mühürler
(`server/src/evidence/seal.ts`, `evidence_seals`):
- ajan olayları çalışan başına tek satır: sayı ve olay satırlarının SHA-256 özeti (kimlik, cihaz, tür,
  cihaz ve sunucu zamanı, ofis, ağ, saat sapması, gecikme, zaman doğrulaması, bildirilen zaman),
- denetim kaydının her satırı (işlem, yapan, hedef, ayrıntı, zaman),
- her ek (dosyanın SHA-256'sı, kayıt, yükleyen, yükleme ve çekim zamanı).

Satırlar sıralanır (`icerik`) ve önceki günün köküne zincirlenir: `kok = sha256(onceki_kok + "\n" +
icerik)`; ilk günün önceki kökü 64 sıfırdır. `TSA_URL` verilirse kök RFC 3161 ile damgalanır
(`zaman_damgasi`, DER TimeStampToken; damga zamanı TSA'nındır). Hukuki geçerlilik için 5070 sayılı Kanun
kapsamında yetkili bir sağlayıcının (ör. Kamu SM) zaman damgası gerekir; adres yoksa mühürler damgasız
kalır, adres sonradan verilince geçmiş mühürler de damgalanır. TSA ulaşılamazsa sonraki turda yeniden
denenir. Mühür satırı değiştirilemez ve silinemez (tetikleyici; uygulama yalnızca boş damgayı bir kez
doldurur, imha rolünün silme yetkisi yok).

Doğrulama bugünkü veriden aynı satırları yeniden üretir; değişen, silinen ve sonradan eklenen satırlar gün
ve tür bazında bildirilir, zincir ve damga da denetlenir. Kişi bazında imha edilen çalışanın eksik
satırları "imha" sayılır, öbür satırlar ve zincir doğrulanmaya devam eder:

```sh
docker compose exec server node server/dist/tools/evidence-verify.js --from 2026-12-01 --to 2026-12-31 [--ayrinti]
```

Sistem sağlığı sayfası son 30 günü aynı yolla doğrular (`GET /admin/evidence-seals?from=&to=&dogrula=true`;
kişi verisi yok, farklar türe ve duruma göre sayılır). Bir günün damgası
`GET /admin/evidence-seals/{gun}/timestamp` ile indirilir ve SyncHUB olmadan doğrulanabilir:
`openssl ts -verify -digest <kok> -sha256 -in damga.tsr -token_in -CAfile tsa-kok.pem`.

### Aylık puantaj onayı

Ay bitince çalışan masaüstünde Geçmiş sekmesinde ayın günlerini ve toplamını görür. Doğruysa onaylar,
yanlış bir gün varsa düzeltme ister ya da gerekçeyle itiraz eder (`server/src/timesheet.ts`,
`timesheet_approvals`). Karar, gösterilen puantajın kanonik metnine (`icerik`: gün gün durum, beklenen
başlangıç, geliş, çıkış, net çalışma, geç gelme, erken çıkış, devamsızlık; ay toplamı) ve onun SHA-256
özetine bağlanır. Durumlar:
- `HAZIR_DEGIL`: ay bitmedi.
- `BOS`: çalışma beklenen gün yok.
- `DUZELTME_BEKLIYOR`: ayda sonuçlanmamış düzeltme talebi var.
- `BEKLIYOR`: karar verilmedi.
- `ONAYLANDI` / `ITIRAZ`: son karar şu anki puantaja ait.
- `DEGISTI`: puantaj karardan sonra değişti (onaylanan düzeltme, geç gelen kayıt); yeniden karar istenir.

Satırlar değişmez; her karar yeni satırdır ve denetim kaydına (`PUANTAJ_ONAY`, `PUANTAJ_ITIRAZ`) yazılır,
yani günlük mühürle zincirlenir. Ayın 3'ünden itibaren karar vermemiş, o ay bitmeden SyncHUB'ı kurmuş
çalışana bir kez `PUANTAJ` bildirimi gider. Kararları İK herkes için, yönetici yönettikleri için
`GET /timesheets?ay=` (panelde "Puantaj onayları") ile görür.

### SynergyHub

Serbest uzmanlar ve şehirler arası ekipler için SyncHUB modülü; aşama aşama eklenir.

- **Çalışma türü** (`employees.calisma_turu`): `TAM_ZAMANLI` ya da `SERBEST`. Serbest uzmanın mesaisi,
  mola hakkı, vardiyası, izin hak edişi, günlük hesabı, istisnası ve puantajı olmaz; masaüstü ajanını
  kaydedemez. Zaman takibi yalnızca beyandır. Personel kartında **şehir** tutulur; İstanbul, Ankara, Berlin
  ve Boston saat dilimini ve ülkeyi doldurur. Personel ekranı İstanbul saatiyle 16:30–19:30 Altın Çakışma
  Penceresini her şehrin saatine çevirir (`tools/deneme-panel/src/sehirler.ts`).
- **Takdir jetonları ve kupalar** (`recognitions`, `packages/api/src/recognitions.ts`): herkesin haftada
  5 jetonu olur (verenin saat dilimiyle pazartesiden); her jeton gerekçeli bir kupadır, bir kişiye haftada
  en fazla 2. Kişiden kişiye kupanın türü yoktur, veren 10, 15 ya da 20 puan seçer; sistem Bilgelik +15,
  Merak +10 ve Sinerji +10 verir (`awardSystemKupa`, aynı `kaynak` için bir kez). Sınırlar kişi başına
  danışma kilidiyle eşzamanlı isteklerde de tutar. Akış şirket içinde herkese açıktır; İK gerekçeyle gizler
  (`KUPA_GIZLE`), gizlenen kupayı yalnızca İK, veren ve alan görür (RLS) ve puana sayılmaz. Alana `TAKDIR`
  bildirimi gider. Uçlar: `GET /recognitions`, `GET /recognitions/me`, `GET /recognitions/people`,
  `POST /recognitions`, `POST /recognitions/{id}/hide`.
- **Soru Sor** (`questions`, `question_answers`, `src/routes/questions.ts`): herkes adıyla ya da anonim sorar,
  yanıtlar adıyladır. Soran en aydınlatıcı yanıtı bir kez seçer; yazana Bilgelik Kupası (+15, kendi yanıtı
  seçilmez). Anonim soruda soranın kimliği hiçbir yere yazılmaz: `soran_id` boş, denetim kaydı yok, hata
  kaydında kişi yok, Soru Sor rotalarının hiçbirinde istek günlüğü (IP, adres) yok. Sorana bir kez rastgele
  bir anahtar verilir (yalnızca SHA-256 özeti saklanır); yanıtları `POST /questions/mine` ile görmek ve yanıt
  seçmek onunla olur, panel anahtarı tarayıcıda kişiye ayrı tutar. Anahtarı kaybeden soruyu sahiplenemez;
  anonim soruya yanıt bildirimi gidemez. **Haftanın Merak Sorusu**nu İK bir hafta için yayımlar
  (`POST /questions/merak`, İstanbul takvimiyle pazartesi açılır); o hafta yanıtlayan bir kez +10 Merak alır.
  İK soruyu ve yanıtı gerekçeyle gizler (`SORU_GIZLE`, `YANIT_GIZLE`). Kişi imhasında yanıtları silinir,
  adıyla sorduğu sorular başkalarının yanıtlarıyla kalır ama adsızlaşır.
- **Story point** (`tasks.story_point`, Fibonacci 1–13): kartın puanını atanan kişi belirlemez; görevi düzenleyebilen
  başka biri belirler. Açık Görev kartının puanı ilandan gelir, teslimi onaylanan kartın puanı kilitlenir.
- **İş beyanı** (`work_declarations`, `src/routes/work.ts`): serbest uzman izlenmez; çalıştığı süreyi ve teslimi
  kendisine atanmış bir karta beyan eder ("kart yoksa ödeme yok"; bu hafta ve önceki dört hafta). Beyanlar taslakta
  toplanır, `POST /me/declarations/submit` ile hafta Pod Liderine gider: Açık Görev kartında ilanı yayımlayana,
  diğerlerinde kişinin yönetici zincirine (bildirim `BEYAN`; pod'u olmayan gönderemez). Karar Onay kuyruğundadır
  (`POST /declarations/{id}/decision`, haftanın tamamı `POST /declarations/approve`); ret gerekçelidir ve serbest
  uzmana bildirilir. Teslim, fikri mülkiyet devri metninin (`IP_DEVRI_SURUM`) onayını ister; onaylanan teslim kartı
  tamamlar ve story point'i beyana kilitler. Onaylanan beyan değişmez (tetikleyici) ve hakedişe girer.
- **Açık Görev Pazarı** (`bounties`): Pod Lideri (birim yöneticisi ya da GOREV_ATA) acil ya da ek işi ödül, para
  birimi, story point ve son tarihle yayımlar (`ACIK_GOREV_YAYINLA`); serbest uzman ve tam zamanlı (12 Aralık
  2026'dan beri; dış pazarlamacı değil) tek tıkla üstlenir, kendisine kart açılır. Serbest uzman teslimi haftalık
  beyanla bildirir. Tam zamanlı saat beyanı yazmaz: işi bitince Pazar'da "Teslim et"e basar
  (`POST /bounties/{id}/deliver`, geri çekmek `…/withdraw`), Günlük işlerim'de kartı işaretler ya da akşam
  raporunda "Tamamlandı" seçer; üçü de süresiz bir teslim beyanı açar (`src/bounty-delivery.ts`). Fikri mülkiyet
  iş sözleşmesiyle şirkettedir, ayrı devir onayı istenmez (`IP_IS_SOZLESMESI`). Kart elle tamamlanmaz; teslim
  yayımlayanın Onaylar kuyruğuna düşer, ret kartı açık bırakır ve işaret kalkar. Teslimi beyan edilmeden
  üstlenen vazgeçebilir (ilan yeniden açılır), yayımlayan iptal edebilir. Teslim onaylanınca Açık Görev Kupası
  (+20) verilir; ödül serbest uzmanın hizmet bedeline, tam zamanlının performans primine eklenir. Kişi imhasında beyanları silinir; üstlendiği ilan
  ve kartı şirket kaydı olarak kalır, üstlenen boşalır.
- **Başarı Puanı** (`achievement_entries`, `achievement_awards`, `src/achievements.ts`): onaylı çalışma saati
  +2 BP/saat (tam zamanlıda kapanmış günün net çalışması, serbest uzmanda onaylanan beyan, onay gününe), tamamlanan
  kart +10 BP/SP (kart bir kez sayılır), alınan kupa +3, Bilgelik yanıtı +40. Gün kişinin saat dilimindedir; günlük iş
  herkes için kapanan ve günlük özeti hesaplanan günleri sırayla kesinleştirir (adım `basari_puani`; ilk çalıştırma
  geçmişe dönmez) ve kalemleri deftere yazar. **Günün Yıldızı** günün katkısında (saat hariç BP) birincidir, 25 USD;
  **Haftanın En İyisi** pazartesi–pazar toplam BP'de, 100 USD; **aylık kademe** Bronz 600 / Gümüş 900 / Altın 1.200 /
  Süpernova 1.500 BP → 150 / 350 / 750 / 1.500 USD. Eşitlikte hepsi kazanır. Tam zamanlıya bordroda performans primi,
  serbest uzmana faturada başarıya bağlı ek hizmet bedeli (success fee); ücretli izin (Gümüş 1, Süpernova 2 gün,
  yıllık izin bakiyesine düzeltme) ve eğitim bütçesi (Altın) yalnızca tam zamanlıya. Kazanana `BASARI` bildirimi
  gider. `GET /me/achievements` (kesinleşmemiş günler anlık), `GET /achievements/hall` (onur listesi, herkese),
  `GET /achievements/awards` (İK ve muhasebe). Kişi imhasında kalemleri ve ödülleri silinir.
- **Hakediş ve muhasebe aktarımı** (`payment_profiles`, `payout_runs`, `payouts`, `payout_lines`,
  `src/payouts.ts`): muhasebe kişinin ödeme profilini tutar (ülke TR/DE/US, ödeme para birimi; serbest uzmanda
  sözleşme para biriminde saatlik ücret, ülkeye uygun belge türü: e-SMM, e-Arşiv, AB ters ibraz faturası, W-8BEN,
  W-9/1099-NEC; vergi kaydının doğrulandığı gün ve doğrulayan). Vergi numarası tutulmaz. Kendi profilini kimse
  düzenleyemez. Ay bitince muhasebe ayın kurlarını (1 USD = ? EUR / TRY) girip önizler ve kesinleştirir:
  onaylanan beyan saati × saatlik ücret, tamamlanan kart 5 USD/SP, kupa 0,50 USD/kupa puanı, teslimi onaylanan
  Açık Görev ödülü, Başarı Puanı ödülleri. Kalem bir kez ödenir. Tam zamanlının hakedişi bordroya performans
  primi olarak gider (`BORDRO`). Serbest uzmanın profili, belge türü, doğrulanmış vergi kaydı ya da saatlik ücreti
  yoksa hakedişi bekletilir (`BEKLETILDI`); kalemleri ödenmiş sayılmaz, sonraki aya devreder. Aylar sırayla
  kesinleşir; Başarı Puanı ayı kesinleşmeden ve ay bitmeden kesinleşmez; kesinleşen ay değişmez. Serbest uzmana
  `HAKEDIS` bildirimi gider (tutar ve belge türü ya da bekletme nedeni). Muhasebe aktarımı
  `GET /payouts/runs/{ay}/export?tur=KALEMLER|TOPLU_ODEME&format=csv|xlsx`: bütün kalemler ya da ödenecek serbest
  uzmanların toplu ödeme listesi (belge notuyla). Deel/Remote gibi ödeme sağlayıcısına doğrudan bağlantı yoktur;
  toplu ödeme listesi onlara ya da bankaya yüklenir. `GET /me/payouts` kişinin profili, bekleyen kalemleri ve
  kesinleşen hakedişleri. Kişi imhasında profili, hakedişleri ve kalemleri silinir; ayın kaydı kalır.
- **Kahve Ruleti** (`coffee_optins`, `coffee_rounds`, `coffee_matches`, `coffee_members`, `src/coffee.ts`):
  gönüllüdür (`PUT /coffee/optin`). Günlük iş (adım `kahve_eslestirme`) her hafta (İstanbul, pazartesi) katılan
  etkin kişileri bir kez eşler: farklı şehir, son 4 haftanın eşi olmamak ve farklı saat dilimi öncelikli; tek sayıda
  bir grup üçlü olur. Kişiye `KAHVE` bildirimi gider (eşi ve Altın Çakışma Penceresi kendi saatiyle). Grubun etkin
  herkesi `POST /coffee/matches/{id}/done` deyince her birine +10 Sinerji Kupası (eşleşme haftası ve sonraki hafta
  içinde). İK son haftaların katılımını görür (`GET /coffee/stats`); kimin kimle eşleştiğini görmez.
- **Demo Day** (`demo_days`, `demo_entries`, `demo_votes`, `demo_thanks`): her cuma 17:00 İstanbul, 15 dakika.
  Hafta içinde herkes bir işi aday gösterir (kişi başına 3), İK en fazla 3'ünü sahneye alır (sahibine `DEMO_DAY`
  bildirimi; sunum gönüllüdür, sahibi geri çekebilir) ve oturum bağlantılarını girer. Oturum başlayınca sahne
  kilitlenir, alkış oylaması açılır, pazar bitince kapanır: kişi başına bir oy, kendi işine verilmez, kimin kime
  verdiği görünmez; en çok oy alan (eşitlikte hepsi) Demo Day birincisidir (ödül yok). Geçen haftanın en iyisi
  (Başarı Puanı) teşekkür notu yazar. `GET /demo-day?hafta=`. Kişi imhasında oyları, işi (işine verilen oylarla) ve
  notu silinir; aday gösterdiği başkasının işinde gösteren boşalır.

## Günlük hesaplama

Hesaplama saf bir fonksiyondur (`server/src/compute/day.ts`); ham olaylar ve çalışan girdileri
verilince günün zaman çizelgesini ve özetini üretir. Türetilmiş tablolar (`time_entries`,
`daily_summaries`) her zaman bu girdilerden yeniden üretilebilir.

- **İş günü:** çalışanın yerel saatiyle 05:00 – ertesi 05:00. Gün 05:30'da "kapanır".
- **Kuyruk:** ajan olayları düştükleri günü `recompute_queue`'ya yazar. Sunucu içindeki iş
  (`JOBS_ENABLED`, `JOB_INTERVAL_SEC`, varsayılan 300 sn) kapanmış günleri hesaplar ve kaydeder;
  olay gelmeyen günler (izin, tatil, devamsızlık) için de son 3 günün özetini oluşturur. Birden Aynı iş zamanı gelen rapor aboneliklerini de gönderir.
  çok sunucu örneğinde advisory lock ile tek örnek çalışır. Geç gelen olay günü yeniden kuyruğa alır.
- **Geliş/çıkış:** aralarında 15 dakikadan kısa boşluk olan aktif aralıklar bir küme olur. İlk
  10 dakikasında 2 dakika aktiflik olmayan küme sahte uyanmadır ve atılır. Geliş ilk kümenin başı,
  çıkış son kümenin sonudur (son girdi anı: kilitleyip giden için LOCK, boşta bırakıp giden için
  IDLE_START). Kapanış olayı yoksa son HEARTBEAT esas alınır ve çıkış "tahmini"dir.
- **Beklenen süre** mesai saatleri − tatil/izin/rapor saatleridir ve öğle arasını içerir;
  `mesai_sn` (çıkış − geliş) ile karşılaştırılır.
- Bugün için "Benim günüm" o ana kadarki değerleri canlı hesaplar (`kesin: false`).

## CRM token sözleşmesi

CRM ekranları Zaman Servisini `Authorization: Bearer <JWT>` ile, oturumdaki kullanıcı adına çağırır.
Zaman Servisi imzayı `CRM_JWKS_URL` adresindeki anahtarlarla doğrular.

| Alan | Değer |
| --- | --- |
| `iss` | `CRM_ISSUER` |
| `aud` | `CRM_AUDIENCE` (varsayılan `gtts-zaman-servisi`) |
| `sub` | Çalışanın CRM personel numarası (`employees.crm_personel_id`) |
| `iat`, `exp` | Zorunlu; token en fazla 15 dakikalık olabilir |
| `roller` | İsteğe bağlı dizi: `IK`, `MUHASEBE`, `SISTEM_YONETICISI` |

Yöneticilik ve ofis müdürlüğü token'dan alınmaz; hiyerarşiden (`org_units.yonetici_id`,
`offices.mudur_id`) ve vekaletlerden (`delegations`) hesaplanır.

## CRM senkronizasyonu

CRM, personel kartı ve organizasyon değiştiğinde `POST /api/v1/sync/employees` çağırır (ilk kurulumda
tam liste, sonra yalnızca değişenler). Kimlik: CRM servis hesabının OAuth2 client credentials token'ı
(`azp` = `CRM_SYNC_CLIENT_ID`, varsayılan `crm-sync`; en fazla 1 saat). Bu token kişi verisi okuyamaz;
CRM ekranı uçları onu reddeder.

- **Birimler** `crm_birim_id`, **personel** `crm_personel_id` ile eşlenir; Zaman Servisi kendi kimliğini üretir.
- **Ofis** personel kartında `ofis_kodu` ile gelir ve `offices.kod` ile eşlenir; ofisler (ağ parmak izi,
  öğle arası) Zaman Servisinde yönetilir.
- **Ekip değişikliği:** `ekip.baslangic` önceki ekibin başlangıcından sonra olmalı; önceki üyelik o tarihte
  kapanır (görünürlük tarihlidir). `ekip: null` açık üyeliği bugün kapatır.
- Sıra: birimler → üst birimler (döngü reddedilir) → personel ve üyelikler → birim yöneticileri; aynı
  gönderimde birbirine başvuran kayıtlar sıradan bağımsız yazılır. Hatalı kayıt yalnızca kendisini düşürür
  ve `hatalar` listesinde döner.
- Mesai saatleri ya da saat dilimi değişince geçmiş günlerin özetleri yeniden hesaplanmaz.

Sahte CRM'de servis token'ı: `curl localhost:9000/oauth/token -d grant_type=client_credentials -d client_id=crm-sync -d client_secret=gelistirme`

## Ajan kimliği

1. **Giriş (OAuth2 cihaz akışı, RFC 8628):** `gtts-agent register --sahiplik SIRKET|KISISEL` CRM'in
   `{CRM_ISSUER}/.well-known/openid-configuration` belgesinden uçları bulur, adres ve kodu gösterir;
   çalışan tarayıcıda şirket e-postası ve CRM şifresiyle onaylar. İstemci kimliği `gtts-ajan`, kapsam
   `openid offline_access`.
2. **Kayıt:** ajan ECDSA P-256 anahtar çiftini kendisi üretir ve `POST /agent/register`'a yalnızca CSR
   gönderir. Zaman Servisi cihazı çalışana ve personel kartındaki ofise bağlar, CSR'yi cihaz CA'sıyla
   imzalar (1 yıl, CN = cihaz kimliği) ve parmak izini `devices`'a yazar.
3. **Her istek:** mTLS (cihaz sertifikası, Caddy doğrular ve `X-Client-Cert` ile iletir) + Bearer
   erişim token'ı. Sunucu sertifikayı CA'ya göre yeniden doğrular, parmak izini ve cihazın aktifliğini
   kontrol eder, token'ın `sub`'ının cihaz sahibi olduğuna bakar. Cihazı devre dışı bırakmak sertifikayı
   anında geçersiz kılar.
4. **Token yenileme ve yeniden giriş:** erişim token'ı bitmeden 60 sn önce yenileme token'ıyla
   yenilenir. CRM yenileme token'ını reddederse (oturum iptal edildi, uzun süre çevrimdışı kalındı) ajan
   yeniden girişi kendisi başlatır: cihaz akışının adresini ve kodunu tepsiye bildirir (`Status.giris`),
   tepsi tarayıcıyı açar. Kod yalnızca çalışan bilgisayarın başındayken (kilitsiz, uyanık, boşta değil)
   alınır; üç kod üst üste kullanılmazsa yarım saat beklenir. Giriş yapanın cihazın sahibi olduğu sunucuya
   sorularak denetlenir; başka çalışanın hesabıyla girilirse token'lar atılır ve tepside açıklama görünür.
   Kayıt (kimlik, sertifika) değişmez; bu sırada kayıtlar bilgisayarda birikir ve 7 gün sınırıyla silinmez.
5. **Uzaktan denetim (panel → Sistem → Cihazlar):** sistem yöneticisi cihazı devre dışı bırakır ya da
   siler (gerekçe zorunlu, `audit_log`'a `CIHAZ_DEVRE_DISI` / `CIHAZ_ETKIN` / `CIHAZ_SILINDI`). Sunucu bu
   cihaza yalnızca sertifikasına bakarak (token beklemeden; oturumu bitmiş ajan da alır) 403 +
   `kod: CIHAZ_DEVRE_DISI` ya da 410 + `kod: CIHAZ_SILINDI` döner ve komutun ulaştığı anı
   (`devices.komut_iletildi`) yazar; panel "cihaza iletildi" / "cihazın bağlanması bekleniyor" gösterir.
   - **Devre dışı:** ajan olay toplamayı durdurur, tepsiye `KAPAT` gönderir (tepsi bildirim gösterir, açık
     pencereleri kapatır ve 75 koduyla çıkar; tepsi her bağlandığında yeniden alır) ve 5 dakikada bir
     yeniden etkinleştirilmiş mi diye bakar. Etkinleşince kayda devam eder; Windows'ta tepsiyi açık
     oturumlarda yeniden başlatır, Linux'ta tepsi bir sonraki oturum açılışında gelir.
   - **Silme (geri alınamaz):** ajan tepsiyi kapatır, gönderilmemiş kuyruğu boşaltır, durum klasöründeki
     SyncHUB kimliğini siler (önce `device.json`) ve durur. Linux'ta systemd servisi yeniden başlatır, ajan
     `sudo gtts-agent register …` ile yeniden kaydedilmeyi bekler; Windows'ta servis
     `HKLM\SOFTWARE\GTTS\Silindi` işaretini bırakır, açılışta kayda girmez ve tepsi açılmaz. Yeniden
     kullanmak için yönetici olarak
     `gtts-agent register --sahiplik …` (işareti kaldırır) ya da kaldırıp yeniden kurun. Sunucudaki geçmiş
     kayıtlar silinmez; yeniden kaydedilen bilgisayar yeni bir cihaz olur. Linux'ta systemd kimlik
     bilgisi deposundaki şifreli anahtarlar sertleştirilmiş servisten silinemez (sertifikasız işe yaramaz).
   - **Çalışan ayrıldı:** işten çıkarılan (CRM'den ayrılışı gelen ya da panelden çıkarılan) kişinin
     cihazına sunucu, yine yalnızca sertifikaya bakarak, 403 + `kod: CALISAN_KAYDI_KAPALI` döner. Bilgisayar
     kilitlenmez: ajan gönderilmemiş kuyruğu (ayrılanın kayıtları; yeni kayıtla başkasının adına gitmemeli)
     ve SyncHUB kimliğini siler, tepsiyi kapatmaz. Windows'ta servis süreci durum bildirmeden çıkar, kurtarma
     eylemi 5 sn sonra yeniden başlatır (hata koduyla durmak kurtarma eylemini tetiklemez); kayıtsız açılan servis girişi başlatır, tepsi giriş sayfasını açar ve "Bu
     bilgisayarı kaydet" gösterir. Bilgisayarı devralan ya da SyncHUB'ı yeniden kuran kendi hesabıyla girer;
     ayrılanın geçmiş kayıtları sunucuda kalır. Linux'ta ajan durur, `gtts-agent register` ile yeniden
     kaydedilir.

CRM'in ajan için sağlaması gerekenler: `gtts-ajan` istemcisi, cihaz akışı ve `refresh_token` grant'i,
erişim token'ında `azp: "gtts-ajan"`, en fazla 1 saat ömür, aynı JWKS. Örnek uygulama: `tools/dev-crm`.

Durum klasörü (`GTTS_STATE_DIR`; Linux'ta varsayılan `/var/lib/gtts-agent`): `device.json`,
`device-cert.pem`, `tokens.json` (0600), `queue.db`, `config.json`; `device-key.pem` ve `queue.key`
(0600) yalnızca işletim sistemi deposu kullanılamıyorsa.

**Açılış ve bağlantı:** ajan önce yalnızca yerel adımları yapar (kimlik, sertifika, kuyruk), sonra
toplayıcıları ve tepsi kanalını açar; CRM adresleri ilk gerektiğinde öğrenilir. Açılışta ağ yoksa da
(otel ağı, VPN kapalı, CRM bakımda) kayıt başlar. Yerel bir sorunla açılamazsa servis durmaz, artan
aralıklarla (30 sn'den 15 dk'ya) yeniden dener; Windows'ta MSI hata koduyla duran servisi de yeniden
başlatır (`FailureActionsWhen`). Linux'ta kayıtsız ajan kaydı bekler (`sudo gtts-agent register …`);
kayıt gelince bir kez çıkar ve systemd onu 5 sn sonra yeniden başlatır, çünkü yeni cihaz anahtarı
(`ImportCredential`) servise yalnızca başlarken açılır. Çıkmasaydı silinen kaydın eski anahtarıyla yeni
sertifika uyuşmaz, ajan her denemede `KeyMismatch` hatası verirdi.
Sertifika yenilemesinde yeni sertifika önce `device-cert.pem.yeni` adıyla yazılır, sonra anahtar; yenileme
yarıda kalırsa açılışta anahtarla eşleşen sertifika seçilir.

**Olay zamanının doğrulanması:** her olay ve her gönderim bilgisayarın açılış sayacını taşır
(`sayac`: ajan çalışmasının kimliği ve açılıştan beri geçen ms, uyku dahil; Linux `CLOCK_BOOTTIME`,
Windows `GetTickCount64`; kullanıcı değiştiremez). Olay ile gönderim aynı çalışmadaysa sunucu olayın
gerçek zamanını kendi saatinden hesaplar: `sunucu zamanı − (gönderim sayacı − olay sayacı)`
(`agent_events.zaman_dogrulandi`). Bilgisayarın bildirdiği zaman bundan 2 dakikadan fazla saparsa (ağ
yokken saat geri ya da ileri alınmış) olay gerçek zamanıyla kaydedilir, bildirilen zaman
`bildirilen_zaman`da saklanır ve olay `saat_sapmasi` işaretlenir. Önceki çalışmadan kalan olayın
(çevrimdışıyken yeniden başlatılmış bilgisayar) ve eski ajanların gerçek zamanı hesaplanamaz.

Sunucu bir olay grubunu tek bir olay yüzünden reddederse (400, ayrıntıda `/events/N`) önceki olaylar
gönderilir ve sorunlu olay atılır (bir gönderimde en fazla 20); isteğin bütünüyle ilgili 400 hiçbir olayı
silmez. Tepsi durumu bağlantıyı, sunucunun reddini (`sorun`), 2 dakikadan büyük saat sapmasını (yanıtın
`Date` başlığından) ve bekleyen kayıt sayısını taşır. Pencerelere dönen ajan hatası (502) `kod` taşır:
`CEVRIMDISI`, `OTURUM_BITTI`, `CIHAZ_DEVRE_DISI`, `CIHAZ_SILINDI`, `CALISAN_KAYDI_KAPALI`, `REDDEDILDI`;
teknik metin `ayrinti`dadır. `agent.log` 5 MB'ta döndürülür (`agent.log.1`); aynı gönderim hatası yarım
saatte bir yazılır. Durdurulurken son gönderime 5 sn ayrılır; Windows servisi "duruyor" bildirir.

Windows kaydında (servis içinden) giriş yapıldığı hâlde sunucu kaydı reddederse neden
`HKLM\SOFTWARE\GTTS\Kayit` anahtarının `Hata` değerine yazılır ve tepsi gösterir; yeni kod 5 dakika
sonra alınır. Üç kod üst
üste kullanılmazsa CRM 30 sn'de bir yoklanır. Cihaz akışı isteğine bilgisayar adı (`cihaz_adi`) ve
`platform` eklenir: CRM'in onay sayfası kodun hangi bilgisayardan istendiğini gösterir.

**Kuyruk şifrelemesi:** her satırın olay türü ve zamanı XChaCha20-Poly1305 ile şifrelenir (olay kimliği
AAD); açıkta yalnızca rastgele olay kimliği ve gün düzeyinde eklenme tarihi kalır. Eski düz kuyruk ilk
açılışta şifrelenip taşınır ve `VACUUM` edilir. **Anahtarlar** (kuyruk anahtarı, cihaz özel anahtarı):
Linux'ta servis root olarak ve systemd ≥ 254 ile çalışıyorsa `systemd-creds` ile şifrelenip
`/etc/credstore.encrypted/gtts-*` altına yazılır; birim `ImportCredential=gtts-*` ile başlarken
çözer. Aksi halde durum klasöründe 0600 dosya. Kuyruk anahtarı kaybolursa okunamayan satırlar atılır.

## Ajanın süreçleri

| Süreç | Ne yapar | Bekleme belleği (Linux, sürüm derlemesi, Pss) |
| --- | --- | --- |
| `gtts-agent` (sistem servisi) | Oturum/kilit/uyku olayları, kuyruk, sunucu bağlantısı (mTLS + token), tepsi kanalı | ~13 MB |
| `gtts-tray` (kullanıcı servisi) | Tepsi simgesi ve menüsü (Linux'ta StatusNotifierItem, GTK yok), boşta algılama | ~7 MB |
| `gtts-ui` (yalnızca pencere açıkken) | Mola, sabah planı, akşam raporu pencereleri (Tauri); pencere kapanınca süreç biter | açıkken ~240 MB, kapalıyken 0 |

Şartnamenin 60 MB sınırı (bekleme halinde iki süreç toplamı) bu yüzden ayrık yapıyla sağlanır: Tauri
süreci penceresiz bile ~51 MB tuttuğu için (WebKitGTK ve GTK yüklenir) tepsi Tauri'siz yazıldı.

**Tepsi kanalı:** `gtts-tray` ve `gtts-ui` sistem servisine Unix soketiyle bağlanır
(`/run/gtts-agent/agent.sock`, `GTTS_SOCKET`; yol 108 karakteri geçmemeli). Satır başına bir JSON mesajı
(`gtts-agent-core/src/ipc.rs`). Bağlanan kullanıcı işletim sisteminden (SO_PEERCRED) okunur ve yerel
grafik oturumu olmalıdır. Sunucu çağrıları yalnızca izinli `/agent/...` yollarıyla, sistem servisi
üzerinden yapılır; cihaz anahtarı ve token'lar kullanıcı süreçlerine hiç verilmez.

**Birden çok işletim sistemi hesabı:** bilgisayar bir çalışana kayıtlıdır; SyncHUB yalnızca açık olduğu
hesaplarda çalışır (`hesaplar.json`, durum klasöründe; Linux `uid:<sayı>`, Windows SID;
`gtts-agent/src/accounts.rs`). Kayıtta kaydı yapan hesap eklenir (Linux: `sudo`/`pkexec` ile çalıştıranın
kullanıcısı; Windows: kayıt tamamlandığında fiziksel konsoldaki oturumun kullanıcısı). Liste boşsa (bu
özellikten önce kaydedilmiş bilgisayar) yerel konsoldan bağlanan ilk tepsinin hesabı eklenir. Başka bir
hesapta (BT yöneticisi, uzak masaüstü, ortak ofis bilgisayarı) tepsi "SyncHUB: bu hesapta kapalı" der ve
yalnızca "Bu hesapta SyncHUB'ı aç…", "SyncHUB hakkında" ve "Çıkış"ı gösterir: çalışanın görevleri, bildirimleri
ve pencereleri gelmez, sunucu çağrıları `HESAP_KAPALI` (403) ile reddedilir, o hesabın oturum, kilit ve
boşta olayları çalışana yazılmaz. "Bu hesapta SyncHUB'ı aç…" CRM girişi başlatır; giriş yapan bilgisayarın
sahibiyse (sunucu denetler) hesap eklenir, tepsi kendiliğinden açılır ve o hesabın açık oturumu o andan
izlenir; başkası giriş yaparsa nedeni tepside görünür. Windows servisi kapalı hesabın oturumunda tepsiyi
yeniden başlatmaz (orada tepsi yalnızca oturum açılışında gelir).

**Pencereler (`gtts-ui`):** mola penceresi (ajan servisinin `siniflandir` bildirimiyle), sabah planı ve
akşam raporu. Plan ve raporun ne zaman açılacağına sunucu karar verir: `/agent/events` yanıtındaki
`pencereler` (PLAN: günün ilk LOGON/UNLOCK/WAKE'i ve plan yok; RAPOR, rapor onaylanmamışsa: mesai bitince
gelen ilk HEARTBEAT, kişi o sırada başında değilse mesai sonrası 15 dk'dan uzun kilitten dönüş; plan girilmemiş
olsa da gelir; tatil/izin günlerinde gelmez). Tepsi menüsünden de açılır
(`/agent/day/bugun/...`). "Ertele" ile kapanan plan penceresi (çıkış kodu 10) 30 dk sonra bir kez daha açılır.

**Çıkış:** mesai penceresinde (iş günlerinde mesai başlangıcından 1 saat önce – bitişinden 2 saat sonra;
Güne başla ile açılır, akşam raporu onaylanınca o anda biter) tepsi menüsünde "Çıkış" yoktur, şirket ve
kişisel bilgisayarda aynı. Bu sırada tepsi zorla kapatılırsa yeniden açılır: Windows'ta ajan servisi 30 sn'de
bir bakar ve açık oturumlarda başlatır, Linux'ta kullanıcı birimi (`Restart=always`) başlatır. Mesai dışında
"Çıkış" tepsiyi ve açık pencereleri kapatır (çıkış kodu 75; Linux birimi `RestartPreventExitStatus=75` ile
yeniden başlatmaz) ve tepsi bir sonraki mesai penceresinin başında kendiliğinden açılır: Windows'ta ajan
servisi, Linux'ta tepsinin kurduğu geçici systemd kullanıcı zamanlayıcısı (`gtts-tepsi-donus.timer`)
açar. Ajan servisi arka planda oturum, kilit ve uyku olaylarını kaydetmeyi sürdürür. Pencereler ajan
durumunda (`mesaide`, `sonraki_mesai`) gelir; ayarların `mesai_pencereleri` alanından hesaplanır.

**Bu bilgisayar kimin:** çalışan Hesabım penceresinde "Şirket bilgisayarı" ya da "Kişisel bilgisayarım"
seçer (`PUT /agent/device/ownership`). Kişisel bilgisayarda yalnızca mesai penceresinde kayıt yapılır,
şirket bilgisayarında her zaman. Ajan ayarlarını hemen yeniler (tepsi simgesi ve Güne başla değişir).
Değişiklik denetim kaydına `CIHAZ_SAHIPLIK` olarak eski ve yeni değerle yazılır; yönetici cihaz listesinde
güncel sahipliği görür.

**Boşta algılama:** Wayland'de `ext-idle-notify-v1` (COSMIC, KDE, wlroots; uyku engellemelerine uyar),
GNOME'da Mutter IdleMonitor (15 sn'de bir; oturum yöneticisinin boşta engellemesine bakılır), diğer X11
masaüstlerinde (XFCE, MATE, Cinnamon, KDE X11) MIT-SCREEN-SAVER (saf Rust X11 istemcisi, libXss gerekmez;
`org.freedesktop.PowerManagement.Inhibit` engellemesine bakılır; CI'da Xvfb ile denenir). Eşik
`/agent/config`'ten gelir. Tepsi "boşta" bildirince ajan IDLE_START yazar ve HEARTBEAT'i durdurur. Boşta
durumu tepsi bağlantısı başına tutulur: bağlı tepsilerin hepsi boştaysa boşta sayılır, kapanan oturumun son
bildirimi yeni oturumda HEARTBEAT'i durdurmaz. Windows'ta konsol ekranı kapalıyken (modern bekleme kipinde
kapak kapanınca uyku bildirimi gelmez) HEARTBEAT gönderilmez.

## Linux paketleri

```sh
agent/packaging/linux/build-packages.sh [çıktı]   # .deb (dpkg-deb ya da ar+tar) ve pacman paketi (makepkg)
```

CI her `main` gönderiminde Ubuntu'da `.deb` üretir (Actions → çalıştırma → `gtts-agent-deb`); pacman
paketi aynı ikililerden Arch kabında üretilir (`GTTS_BIN=<klasör>` derlemeyi atlar).

### Paket deposu (imzalı apt ve pacman)

```sh
GTTS_REPO_KEY=<parmak izi> agent/packaging/linux/build-repo.sh <paket-klasörü> <depo-klasörü>
```

Paketleri depoya ekler (var olan depoda eski sürümler korunur; pacman veritabanında paket başına en
yeni sürüm kalır) ve imzalar: apt'de `Release` (`InRelease`, `Release.gpg`; paketlerin SHA-256 özetleri
oradan zincirlenir), pacman'da veritabanı ve her paket ayrı imzalı. Açık anahtar depo kökünde
(`gtts.asc`, `gtts-archive-keyring.gpg`). Anahtar gpg anahtarlığında olmalı; parolalıysa
`GTTS_REPO_KEY_PASSFILE`. `test-repo.sh` depoyu temiz bir Ubuntu ya da Arch kabında dener: imzalı depo
kabul edilip paket kurulur; bilinmeyen anahtar, imzadan sonra değişmiş dizin, bozuk ya da imzasız
veritabanı reddedilir.

CI depoyu her `main` gönderiminde üretip dener (Actions → `gtts-depo`). İmza anahtarı depo gizi
`GTTS_DEPO_GPG_KEY` (ASCII zırhlı gizli anahtar; parolalıysa `GTTS_DEPO_GPG_PASSPHRASE`); giz yokken
tek kullanımlık deneme anahtarıyla imzalanır ve `gtts-depo-deneme` adıyla yüklenir: bu çıktı
yayınlanmaz. Anahtarı bir kez üretip (ör. `gpg --quick-gen-key "SyncHUB Paket Deposu" ed25519 sign 3y`)
gizli yarısını gize, yedeğini kasaya koyun.

Yayın: `gtts-depo` çıktısının içeriği sunucuda `deploy/depo/`'ya konur; Caddy `https://<alan>/depo/`
altında sunar (Zaman Servisine gitmez). İstemci ayarı (ilk kurulumda bir kez; sonra güncellemeler
dağıtımın olağan güncellemesiyle gelir):

```sh
# Ubuntu
sudo curl -fsSLo /usr/share/keyrings/gtts-archive-keyring.gpg https://gtts.example.com/depo/gtts-archive-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/gtts-archive-keyring.gpg] https://gtts.example.com/depo/apt stable main" \
  | sudo tee /etc/apt/sources.list.d/gtts.list
sudo apt update && sudo apt install gtts-agent

# CachyOS / Arch
curl -fsSL https://gtts.example.com/depo/gtts.asc | sudo pacman-key --add -
sudo pacman-key --lsign-key <parmak izi>
printf '[gtts]\nSigLevel = Required\nServer = https://gtts.example.com/depo/pacman/$arch\n' | sudo tee -a /etc/pacman.conf
sudo pacman -Sy gtts-agent
```

Anahtarın parmak izi istemciye depodan ayrı bir yoldan (kurulum belgesi, İT duyurusu) bildirilmelidir.

Kurulum: paketi kurun, `/etc/gtts-agent/agent.env` içine `GTTS_SERVER_URL` ve `GTTS_CRM_ISSUER` yazın,
`sudo gtts-agent register --sahiplik SIRKET` (ya da `KISISEL`) ile çalışan girişi yapsın, sonra
`sudo systemctl start gtts-agent`. Ajan servisi cihaz kaydedilene kadar başlamaz; tepsi her kullanıcı
oturumunda (`systemctl --global enable gtts-tray`) açılır. Ajan ayarları ortamda yoksa
`/etc/gtts-agent/agent.env`'den okur (`GTTS_CONFIG_FILE` ile değiştirilir).

### Şirket bilgisayarlarına kurulum (Windows)

Paket şirketin kendi kod imzalama sertifikasıyla imzalanır (2026-12-05 kararı: yalnızca şirket içine
dağıtılır, Store ya da ücretli sertifika yok). Her bilgisayarda bir kez, yönetici PowerShell'de:

```powershell
irm https://<alan>/depo/windows/kur.ps1 | iex
# kişisel bilgisayarda önce: $env:GTTS_SAHIPLIK = "KISISEL"
```

Betik (`agent/packaging/windows/kur.ps1`) sertifikayı bilgisayarın Güvenilen Kök ve Güvenilen
Yayımcılar deposuna ekler, depodaki güncel MSI'ı indirir (PowerShell indirdiği için SmartScreen
sormaz), SHA-256 özetini ve şirket sertifikasıyla imzalı olduğunu denetler, sessizce kurar; kuruluysa
yalnızca sertifikayı ekler. Sonraki güncellemeleri ajan kendisi kurar ve imzacının aynı olduğunu denetler.

Kurulum yalnızca yönetici yetkisiyle yapılır. `kur.ps1` yönetici olmayan PowerShell'de çalıştırılırsa
Windows yönetici onayı (UAC) ister ve kendini yönetici penceresinde baştan çalıştırır (sahiplik seçimi
korunur); onay verilmezse kurmadan durur. Deneme ortamının `gtts-kur.cmd`'si de aynı şekilde onay ister.
MSI'ın `Privileged` başlatma koşulu vardır: çift tıklayınca UAC sorar, yetkisiz sessiz kurulum
(`msiexec /qn`) yarıda kalmadan "yönetici yetkisi ister" iletisiyle durur.

- Sertifika: kendinden imzalı, `CN=GTTS`, yalnızca kod imzalama, 2031-12-05'e kadar. Açık kısmı
  `agent/packaging/windows/gtts-imza.cer`; gizli anahtar `GTTS_WINDOWS_SIGN_PFX` ve
  `GTTS_WINDOWS_SIGN_PASSWORD` gizlerinde, yedeği sistem yöneticisinde. CI ikisinin aynı sertifika
  olduğunu denetler.
- İmzalar zaman damgasız: sertifikanın süresi dolmadan yenilenmeli. Yenilerken konu adı `CN=GTTS`
  kalmalı ve yeni `gtts-imza.cer` önce bütün bilgisayarlara `kur.ps1` ile eklenmeli; yoksa ajan yeni
  imzalı güncellemeyi reddeder.
- Akıllı Uygulama Denetimi (Windows 11) açık olan bilgisayarda şirket sertifikası yetmez; kapatılmalı.
- Betik depoya `deploy/depo-yayinla.sh --alan <alan>` ile konur (aşağıda).

### Ajan güncellemesi

Paketlerin sürümü CI'da derleme numarasıdır (`0.1.<çalışma no>`, `agent/packaging/surum-ayarla.sh`);
her derleme bir öncekinden büyük olduğu için apt ve pacman yeni paketi olağan güncellemeyle kurar. Ajan
sürümünü her istekte bildirir (`User-Agent: gtts-agent/0.1.123`); Sistem → Cihazlar'da "Ajan sürümü"
sütununda görünür, depodakinden eski Windows cihazları "güncellenecek" diye işaretlenir.

Windows ajanı kendini günceller: sunucu `deploy/depo/windows/surum.json`'daki sürümü `/agent/config`
yanıtında duyurur (`AGENT_UPDATE_DIR`, compose'da `/srv/depo`); ajan duyuruya açılışta ve sonra 8 saatte
bir (günde 3 kez) bakar, daha yeni bir sürüm görürse MSI'ı aynı sunucunun `/depo/` yolundan indirir, SHA-256 özetini doğrular, kendisi
güvenilir bir sertifikayla imzalıysa MSI'ın aynı imzacıdan geldiğini denetler ve `msiexec /qn` ile
kurar. Kurulum açık pencereleri kapattığı için yeni sürüm çalışan bilgisayarın başında değilken kurulur:
ekran kilitliyken ya da kişi boştayken (mesai dışı tek başına yetmez: akşam raporu mesaiden sonra yazılır);
en geç iki gün sonra. Bekleyen sürüm tepsi menüsünde ve pencerenin durum kontrolünde "Şimdi güncelle"
olarak görünür; kişi isterse beklemeden kurdurur. Kurulum servisi durdurup
yeniden başlatır, ayarlar (sunucu adresi, sahiplik) korunur. Başarısız
kurulum aynı sürüm için 6 saat sonra yeniden denenir; günlük `C:\ProgramData\GTTS\guncelleme\`.
Elle: `gtts-agent install-update <dosya.msi>` (yönetici).

Depo açık olduğundan GitHub'ın standart makineleri ücretsizdir: CI her push'ta sunucuyu, Linux ve Windows
ajanını, paketleri ve MSI'ı derler (MSI ~20 dakika). macOS derlemesi yalnızca elle başlatılır:

```sh
gh workflow run ci.yml --ref main
```

Yeni sürümü yayınlamak (Windows paketi olan son başarılı çalışmanın çıktısını indirir, özeti doğrular,
sunucuya koyar; `surum.json` en son yazılır):

```sh
deploy/depo-yayinla.sh --alan <alan> --crm <crm issuer> root@<sunucu>:/opt/gtts/deploy/depo   # şirket imzalı paket ve kur.ps1
deploy/depo-yayinla.sh --deneme --alan <alan> root@<sunucu>:/opt/gtts/deploy/depo            # deneme ortamının paketi
# belirli bir CI çalışması: -r <çalışma no>; ssh anahtarı: GTTS_SSH="ssh -i ~/.ssh/anahtar"
```

## Hazır paketler (GitHub sürümü)

main'e her push'ta (ya da elle başlatılan CI'da), bütün derleme ve kurulum denemeleri geçince `son-surum` sürümü (GitHub
Release) o commit'e taşınır ve dosyaları sabit adlarla yenilenir; bağlantılar hep son derlemeyi verir:

| Dosya | Ne için |
| --- | --- |
| [`gtts-agent-windows-deneme-ortami.msi`](https://github.com/GirisimciTurk/gtts/releases/latest/download/gtts-agent-windows-deneme-ortami.msi) | Windows, deneme ortamının adresleri gömülü: çift tıklayıp kurun |
| [`gtts-agent-windows.msi`](https://github.com/GirisimciTurk/gtts/releases/latest/download/gtts-agent-windows.msi) | Windows, adressiz (`SERVER_URL`, `CRM_ISSUER` kurulumda verilir) |
| [`gtts-agent-linux-amd64.deb`](https://github.com/GirisimciTurk/gtts/releases/latest/download/gtts-agent-linux-amd64.deb) | Ubuntu |
| [`gtts-agent-linux-x86_64.pkg.tar.zst`](https://github.com/GirisimciTurk/gtts/releases/latest/download/gtts-agent-linux-x86_64.pkg.tar.zst) | CachyOS / Arch |

İmza gizleri (`GTTS_WINDOWS_SIGN_PFX`, `GTTS_DEPO_GPG_KEY`) tanımlanana kadar paketler deneme imzalıdır.
Deneme ortamı sunucusunda da (oturum gerekmez): `https://<alan>/depo/windows/gtts-agent.msi`.

## Windows paketi

```powershell
# agent klasöründe (Windows; WiX 5: dotnet tool install --global wix --version 5.0.2,
#   wix extension add -g WixToolset.Util.wixext/5.0.2)
cargo build --release -p gtts-agent -p gtts-tray -p gtts-ui
packaging\windows\build-msi.ps1            # → target\gtts-agent.msi
```

CI her `main` gönderiminde MSI'ı derler, çalıştırıcıda kurar, yükseltir ve kaldırır
(`packaging/windows/test-msi.ps1`; Actions → `gtts-agent-msi`).

**Kod imzalama** (`packaging/windows/sign.ps1`, signtool, SHA-256): `build-msi.ps1 -SignPfx imza.pfx`
(parola `GTTS_SIGN_PASSWORD`) ya da `-SignThumbprint <parmak izi>` (sertifika deposunda; anahtarı HSM'de
ya da akıllı kartta duran sertifika da olur) verilirse üç ikili MSI'a girmeden önce bir kopyada, MSI de
derlendikten sonra imzalanır; `GTTS_SIGN_TIMESTAMP_URL` RFC 3161 zaman damgası ekler (sertifikanın süresi
bitince de imza geçerli kalır). CI'da sertifika `GTTS_WINDOWS_SIGN_PFX` gizinden (base64 .pfx; parola
`GTTS_WINDOWS_SIGN_PASSWORD`, zaman damgası sunucusu `GTTS_SIGN_TIMESTAMP_URL` değişkeni); giz yokken
tek kullanımlık, kendinden imzalı bir deneme sertifikası üretilir, çalıştırıcıda güvenilir kılınır ve
paket `gtts-agent-msi-deneme` adıyla yüklenir (dağıtılmaz). Deneme MSI'ın ve kurulan üç ikilinin aynı
sertifikayla imzalı olduğunu denetler. Kamu sertifika otoriteleri kod imzalama anahtarını artık yalnızca
HSM'de verdiği için .pfx yolu şirketin kendi CA'sı (ör. AD CS; kök ve "Güvenilir Yayımcılar" grup
ilkesiyle dağıtılır) içindir; kamu sertifikası alınırsa `-SignThumbprint` kullanılır.

Kurulum (yönetici; grup ilkesi ya da Intune ile sessiz kurulabilir):

```powershell
msiexec /i gtts-agent.msi /qn SERVER_URL=https://gtts.example.com/api/v1 CRM_ISSUER=https://crm.example.com [SAHIPLIK=KISISEL]
```

- Adresler `HKLM\SOFTWARE\GTTS` (`ServerUrl`, `CrmIssuer`) altına yazılır; ajan bunları ortam ve
  `C:\ProgramData\GTTS\agent.env`'de yoksa okur. Yükseltmede verilmezse kayıtlı değerler korunur;
  adres verilmeden ya da https olmayan adresle ilk kurulum reddedilir. `build-msi.ps1 -ServerUrl … -CrmIssuer …`
  ile derlenen paket adresleri içinde taşır ve parametresiz (çift tıklamayla) kurulur; komut satırı ve
  önceki kurulumun değerleri yine önce gelir. `SAHIPLIK` (varsayılan `SIRKET`) `Sahiplik` değerine yazılır.
- `GttsAgent` servisi (LocalSystem, gecikmeli otomatik, çökünce yeniden başlar) kurulumda başlar. Cihaz
  kayıtlı değilse CRM'de cihaz akışını kendisi başlatır ve doğrulama adresiyle kodu `HKLM\SOFTWARE\GTTS\Kayit`
  altına yazar (kullanıcılar okur, yalnızca servis ve yöneticiler yazar); tepsi giriş sayfasını tarayıcıda
  bir kez açar, menüde "Bu bilgisayarı kaydet (kod …)" gösterir. Çalışan giriş yapınca servis cihazı
  `Sahiplik` ayarıyla kaydeder ve çalışmaya başlar; kodun süresi dolarsa yenisini alır. Kayıt komut
  satırından da yapılabilir: `gtts-agent.exe register --sahiplik SIRKET|KISISEL` (yönetici).
- Tepsi her kullanıcı oturumunda başlar (HKLM Run), oturum başına tek kopya. Kurulum, yükseltme ve kaldırma
  açık oturumlardaki tepsi ve pencereleri kapatır; servis açılınca tepsiyi açık oturumlarda kullanıcı adına
  yeniden başlatır (yükseltmeden sonra oturumu kapatıp açmak gerekmez). Pencereler WebView2 çalışma zamanını kullanır
  (Windows 10/11'de hazır gelir).
- `C:\ProgramData\GTTS` yalnızca SYSTEM ve Yöneticilere açıktır; kaldırınca kalır (cihaz kimliği,
  anahtarlar, gönderilmemiş olaylar). Cihazı tamamen silmek için klasör elle silinir.
- `packaging/windows/install.ps1` MSI'sız geliştirme kurulumudur.

## Linux ajanı

Sistem servisi olarak çalışır (`agent/packaging/linux/gtts-agent.service`, yapılandırma
`/etc/gtts-agent/agent.env`); tepsi kullanıcı servisidir (`gtts-tray.service`). Sistem servisi sistem
D-Bus'ından systemd-logind'i dinler:

| Olay | Kaynak |
| --- | --- |
| LOGON / LOGOFF | `SessionNew` / `SessionRemoved`; yalnızca yerel grafik oturumlar (SSH, konsol, giriş ekranı sayılmaz) |
| LOCK / UNLOCK | Oturumun `LockedHint` özelliği (GNOME, KDE ve COSMIC ekran kilitleyicileri ayarlar) |
| SLEEP / WAKE | `PrepareForSleep`; uykudan önce olay yazılsın diye logind'den "delay" kilidi alınır |
| HEARTBEAT | Yalnızca ön planda, kilidi açık bir oturum varken ve uykuda değilken, 5 dakikada bir |
| AGENT_STOP | SIGTERM / Ctrl+C |

**Ayarlar (`GET /agent/config`):** ajan açılışta ve saatte bir çeker, `config.json`'a yazar. Boşta
eşiği birimden (yoksa üst birimden, o da yoksa 15 dk) gelir. **Kişisel cihazda** sunucu toplama
pencerelerini hesaplar: çalışma günlerinde mesai başlangıcından 1 saat önce – bitişinden 2 saat sonra;
resmi tatil, tam gün izin, raporlu gün ve hafta tatilinde pencere yok; mesai girilmemişse 09:00–18:00.
Ajan pencere dışında olay yazmaz, HEARTBEAT göndermez, MAC okumaz; ayar hiç alınamadıysa ya da 3 günden
eskiyse kişisel cihaz hiç toplamaz. Sunucu da pencere dışından gelen olayları kaydetmez (`yok_sayilan`).
Tepsideki **Güne başla** (`POST /agent/day/bugun/start`) toplamayı o andan gün sonuna açar; kişisel
cihazdan akşam raporunu onaylamak (**Günü kapat**) o andan sonrasını kapatır (`collection_overrides`).
Ajan bu iki çağrıdan sonra ayarları hemen yeniler. Her cihaza ayrıca `mesai_pencereleri` gider (aynı
hesap, şirket bilgisayarında da; günü kapatınca o anda kesilir): tepside Çıkış'ın görünmesi buna bağlıdır.

**Ofis doğrulaması:** varsayılan ağ geçidinin MAC adresi `/proc/net/route` + `/proc/net/arp`'tan okunur
ve her gönderimde iletilir; sunucu ofisin kayıtlı adresleriyle karşılaştırır (`ag_eslesti`).

Olay eşlemesi platformdan bağımsızdır (`gtts-agent-core/src/presence.rs`); Windows ve macOS
toplayıcıları aynı izleyiciyi besleyecek. Ajan başladığında zaten açık olan oturum için LOGON
üretilmez; sunucu ilk HEARTBEAT'i aktifliğin başı sayar.

## Durum (1. aşama)

Yapılan:
- Tam v2 şeması, roller ve yetkiler
- `POST /api/v1/agent/events`: tekilleştirme, saat sapması, gecikme, ağ eşleşmesi, mola penceresi aralıkları (toplantı çakışması hariç)
- `GET /api/v1/health`, OpenAPI üretimi
- Ajan çekirdeği: olay modeli, SQLite kuyruğu (7 gün), toplu gönderim, HEARTBEAT, AGENT_STOP
- Günlük hesaplama işi: `time_entries`, `daily_summaries`, yeniden hesaplama kuyruğu
- CRM kullanıcı token'ı doğrulaması (JWKS)
- `GET /me/day/{tarih}`, `GET /me/week` ("Benim günüm"), `GET /presence/live` ("Canlı durum")
- Ajan kimliği: cihaz akışıyla giriş, `/agent/register`, cihaz CA'sı, Caddy mTLS, token yenileme
- Linux toplayıcısı (logind): LOGON/LOGOFF, LOCK/UNLOCK, SLEEP/WAKE; HEARTBEAT yalnızca kullanıcı başındayken; systemd servisi
- Tepsi kanalı (Unix soketi), `gtts-tray` (StatusNotifierItem tepsi, toplantı düğmesi, Wayland/GNOME/X11 boşta algılama)
- `gtts-ui` pencereleri: mola, sabah planı (yöneticinin atadıkları işaretli gelir, kişi kendi işlerini tek tek ekler; ertele, zamanlayıcı), akşam raporu (“Bugün ne başardın?”: en az bir somut örnek; durumlar, dağıtım, onay); sunucunun pencere ipuçları
- RLS (kullanıcı bağlamı, kapsam fonksiyonları, politikalar) ve aylık bölüm işi
- Düzeltme talepleri (`GET/POST /corrections`, `POST /corrections/{id}/decision`): SINIFLANDIRMA, GOREV, SAHA ("müşterideydim" → onaylı saha günü), MESAI (geliş/çıkış; hesaplama onaylı son düzeltmeyi esas alır); eski değer sunucuda Benim günüm'ün gösterdiği kayıttan doldurulur (kapanmamış günde canlı çizelge), onaylanan düzeltme ayrı kayıt olarak eklenir, RLS: çalışan ve yönetici zinciri. `GET /me/day/{tarih}` düzeltme bağlamını da verir: günün talepleri ve kararları, aralığın en geç anı, GOREV için seçilebilen görevler
- Ekler (`POST/GET /attachments`, `GET /attachments/{id}`, `/verify`, `/withdraw`): tür içerikten (JPG, PNG, HEIC, PDF, DOCX, XLSX; 25 MB), ClamAV taraması (zararlı → karantina, indirilemez; tarayıcı yoksa yükleme reddedilir), SHA-256 ham dosyadan, EXIF çekim zamanı ve 24 saat farkı uyarısı, belgeler zstd, sağlık raporu ayrı anahtarla AES-256-GCM, S3 nesne kilidi (yönetişim, 1 yıl; CI'da RustFS 1.0.7 ve gerçek ClamAV ile test edilir) ya da geliştirmede klasör deposu; görünürlük RLS'de kayıt türüne göre; her indirme access_log'a, yükleme ve geri çekme denetim kaydına
- Ek kanıt değeri: PDF doğrulama raporu (`/attachments/{id}/verify.pdf`; DejaVu Sans gömülü, doğrulama da erişim kaydına), kilit süresi işi (yaklaşan kilit 1 yıl uzar, ayrılanınki ayrılış + 6 yıla sabitlenir, kısaltılmaz), kalıcı silme (`/attachments/{id}/destroy` İK emri → `attachment-destroy` aracı imha hesabıyla bütün sürümleri siler, IMHA, tutanak; uygulama anahtarı silemez). Kişi bazında imha (`person-destroy` aracı, `server/src/destruction/person.ts`): ayrılış + 6 yıl dolan çalışanın kendi kayıtları (ham olaylar, özetler, çizelge, plan, izin, saha, düzeltme, toplantı kayıtları, bildirimler, tercihler, üyelikler, cihazlar, kendisine atanmış ve başkasının kaydında geçmeyen görevler, ekleri ve dosyaları, kendisi hakkındaki erişim ve denetim satırları) tek işlemde silinir; başkalarının kaydındaki işlemleri (onay, yükleme, açtığı görev, vekalet, düzenlediği toplantı) kalır, bu yüzden çalışan satırı silinmez, kişisel alanları boşaltılır (`crm_personel_id` → `IMHA-<id>`, `imha_zamani`). Kilidi bitmemiş ya da silinemeyen dosyası olan kişi bekletilir. Tutanak (`person_destructions`): CRM personel numarası, ayrılış, tablo bazında silinen satır, dosya ve sürüm sayısı, zaman, görevli; CRM aynı kişiyi yeniden gönderirse senkronizasyon reddeder. Boşalan geçmiş ham olay bölümleri kaldırılır (`gtts_drop_empty_event_partitions`). Yeni bir tabloya kişi kolonu eklenince silme planına ya da gerekçeli kalanlar listesine yazılmazsa `test/person-destroy.int.test.ts` düşer
- Ajandan ek: akşam raporu, saha ve izin pencerelerinde "Dosya ekle" (liste, geri çekme). Dosya pencereden ajan servisine tepsi kanalında 128 KB'lık parçalarla gelir (kanal sürümü 2, en fazla 25 MB, iki eşzamanlı; ajan dosya yolu okumaz), ajan `POST /agent/attachments`'a yükler. JPEG pencerede en fazla 2560 piksele küçültülüp %80 kaliteyle yeniden kodlanır (konum dahil üst veri düşer), EXIF çekim zamanı önceden okunup gönderilir. Akşam raporu eki tarihle bağlanır (gün kaydı yoksa açılır)
- Uygulama penceresi: simgeye sol tık (ya da menüde "Bugünüm…"; Windows'ta her yerden Ctrl+Alt+G) kare, sekmeli bir pencere (720×720) açar (Bugün · Geçmiş · Toplantılar · İzinler · Ayarlar):
  - **Bildirim çanı** (üst çubukta, sağda): rozette okunmamış sayısı; tıklayınca son 30 günün bildirimleri açılır (yeniden eskiye, okunmamışlar mavi noktalı, "3 dk önce" / saat / tarih). Bildirime tıklamak onu okundu sayar, "Tümünü okundu say" hepsini; okunan bildirim tepside ve CRM'de de okunmuş görünür. Dışarı tıklamak ya da Esc kapatır; 30 sn'de bir yenilenir. Uçlar: `GET /agent/notifications/inbox`, `POST /agent/notifications/read`
  - **Bugün** (ana ekran, 11 Aralık 2026): geliş, çıkış ve süre gösterilmez; işi öne alır. **Günlük işlerim** ("3/5 iş tamamlandı" ve ilerleme çubuğu), **Açık işler** (sana atanmış ama bugünün listesinde olmayan görevler; "Bugüne al" plana ekler: `POST /agent/day/bugun/work/{task_id}`; altında Açık Görev Pazarı'nın son ilanları, ödülüyle; "Üstlen" işi açık işlere düşürür), bugünkü toplantılar, **Başarı Puanım** (bu ayın puanı, bugün kazanılan, sonraki kademeye kalan), **Kupalarım** (tür tür sayıları ve son kupanın mesajı; günün yıldızı ya da haftanın en iyisiysen üstte kutlama) ve **Sorular** (Haftanın Merak Sorusu ve yanıt bekleyen son üç soru; satıra tıklayınca yanıtlar ve yanıt kutusu açılır, adınla soru sorulur, kendi sorunda en iyi yanıt seçilir). Kayıt durumu ve kısayollar (toplantı, sabah planı, akşam raporu, saha, izin) yerinde. İşler 30 sn'de, diğerleri 5 dakikada bir yenilenir. Sorular, ilanlar, puan ve kupalar web rotalarından gelir (`/agent/web/…`); anonim soru masaüstünden sorulmaz ve izlenmez (400), çünkü cihaz bağlantısı bilgisayarın görülme anını tutar.
  - Günlük 11 saatlik sınır aşılırsa ana ekranda uyarı çıkar. Mesai bitince çıkan "Bugünün özeti" bildirimi de saat değil tamamlanan işleri yazar ("Bugünün işlerinden 2/3 tamamlandı.").
  - **Günlük işlerim**: sabah planındaki işler madde madde (yöneticinin atadıkları önce, "X atadı" etiketiyle). Yapılan işin kutusu tıklanınca hemen işaretlenir (`PUT /agent/day/bugun/work/{task_id}`); işaret plan kalemine ve göreve yazılır: akşam raporunda "Tamamlandı" hazır gelir, yöneticinin Görevler ekranında görev tamamlanmış görünür. Gün kapanana kadar geri alınabilir; raporda "devam" ya da "bloke" seçilen iş yeniden açılır. Plan yeniden kaydedilince işaretler korunur. Plan girilmediyse "İşlerimi gir" sabah planını açar; "İş ekle" de öyle. Aynı liste panelde Bugünüm'de (`GET/POST/PUT /me/day/{tarih}/work…`); geçmiş günler salt okunur. Panelin Bugünüm sayfası da aynı düzendedir: işler, açık işler, puan, kupalar, sorular; geliş-çıkış, süreler ve günün akışı "Saatlerim ve günün akışı" bölümünde kapalı durur (geçmiş bir gün seçilince açık gelir).
  - **Geçmiş**: en üstte kapalı duran "Saatlerim: bugün ve bu hafta" (geliş, çıkış, net çalışma, toplantı, mola ve kalan mola hakkı, açıklanmamış süre, haftanın günleri; `GET /agent/day/{tarih}/summary`, `GET /agent/web/me/week`), ay seçici, ay toplamı (gelinen iş günü, geç gelme gün/dakika, erken çıkış, devamsızlık, net çalışma) ve renkli takvim (zamanında, geç, gelmedi, izin, hafta tatili); güne tıklayınca beklenen başlangıç, geliş, çıkış, net çalışma. Geliş ya da çıkış yanlışsa "Saatleri düzelt" ile mesai düzeltmesi istenir (`POST /agent/corrections`, yalnızca MESAI; kurallar CRM'deki `POST /corrections` ile aynı, `src/corrections.ts`). Aynı gün için bekleyen talep varken yenisi açılmaz. Talep yöneticiye gider; durumu takvimde (turuncu nokta bekliyor, mavi nokta düzeltildi) ve gün ayrıntısında görünür; onaylanınca o günün gecikme ve devamsızlığı yeni saatlere göre hesaplanır, ham kayıt değişmez. Veri `GET /agent/history?ay=YYYY-AA`; kurallar istisna ekranıyla aynı (10 dk tolerans), bugün o ana kadar hesaplanır.
  - **Toplantılar**: 30 günlük planlı toplantılar (katılıyorum / katılmıyorum, düzenleyen için iptal) ve yeni toplantı formu (başlık isteğe bağlı, gün, saat, süre, katılımcı arama). Uçlar: `GET/POST /agent/meetings`, `POST /agent/meetings/{id}/answer`, `POST /agent/meetings/{id}/cancel`. Toplantı en fazla 8 saat, 90 gün içinde, 1–50 katılımcı; iptal ve yanıt yalnızca başlamadan. Düzenleyen ve kabul edenler için `calendar_events`e `kaynak = 'plan'` satırı yazılır, hesaplamada TOPLANTI sayılır. Davet, yanıt ve iptal `TOPLANTI` türünde bildirim olarak gider; tepsi kabul edilen toplantıyı 10 dk önce hatırlatır.
  - **İzinler**: kalan bakiye, bekleyenler onaylanırsa bakiye ve izin talepleri; "Yeni izin talebi" izin penceresini açar.
  - **Ayarlar**: dil (Türkçe, English), bölge biçimi (tarih ve sayı), saat sistemi (24/12), haftanın ilk günü ve para birimi; canlı önizleme. Kişi başına sunucuda saklanır (`GET/PUT /agent/preferences`, tablo `employee_preferences`); kayıt yoksa ülkeden türetilir (`server/src/preferences.ts`). Ülke, saat dilimi ve ofis CRM'den (İK) gelir, burada yalnızca gösterilir: iş günü sınırı ve tatiller bunlara bağlıdır. Pencereler son bilinen tercihi yerel depodan okur (`ortak.js`), sunucudakini arka planda çeker; saat, tarih ve süre biçimleri bütün pencerelerde tercihe uyar. Çeviri: metinler Türkçe yazılır ve `ceviri.js`'teki İngilizce sözlükle çevrilir: `ortak.js` açılışta tercihi en fazla 1 sn bekler, sayfanın sabit metinlerini ve pencere başlığını (`baslik` komutu) çevirir; `el()` sabit metin çocuklarını kendiliğinden çevirir, değişken içeren metinler `t("… {ad} …", { ad })` ile yazılır. Bütün pencereler çevrilidir; tepsi menüsü, durum metni ve toplantı hatırlatması `ui_common::tr` ile çevrilir (tepsi tercihi dakikada bir okur, dil ya da saat sistemi değişince menüyü yeniden çizer). Sunucunun hata metinleri de çevrilir (`server/src/i18n.ts`): `{ hata }` taşıyan yanıtlar isteği yapan çalışanın Ayarlar'daki diline, kimlik doğrulamadan önceki hatalarda (doğrulama, token, sertifika) Accept-Language'a göre çevrilir; `test/i18n.test.ts` kaynaktaki her hata metninin karşılığı olduğunu denetler. Sunucudan gelen veriler (izin türü adları, görev başlıkları) Türkçe kalır. Toplantı bildirimleri alıcının dilinde ve saat biçiminde yazılır.
  Menü sağ tıkla açılır (Windows'ta `with_menu_on_left_click(false)`)
- Logo: kaynak `assets/logo.jpeg`; işaret vektör olarak `assets/isaret.svg` (uygulama simgesi `assets/simge.svg`, tepsi için kalın çizgili `assets/isaret-tepsi*.svg`). `assets/simgeler.sh` bunlardan tepsi simgesini (ham RGBA, 22/32/48 px, kayıt yapılmıyorken gri), pencere simgelerini (`gtts-ui/icons`), panel başlığındaki işareti, "Hakkında"daki tam logoyu üretir; MSI "Programlar ve Özellikler"de aynı simgeyi gösterir
- Tepsiden izin talebi: "İzin talebi…" menüsü ve `izin` penceresi (tür, gün / yarım gün / saat, bakiye, taleplerim, geri çekme / iptal); ajan uçları `GET/POST /agent/leave`, `POST /agent/leave/{id}/cancel` (yalnızca kendi talebi)
- Tatil takvimi (`GET/PUT /holidays?yil=&ulke=`): ülke ve yıl başına takvim; Türkiye takvimi ilk açılışta (günlük iş bu ve gelecek yılı açar) sabit tarihli resmi tatillerle gelir; Ramazan (3 gün) ve Kurban (4 gün) bayramları arifeleriyle (arife 13:00'ten sonra yarım gün: beklenen çalışma öğlene kadar, izinden 0,5 gün düşer) Diyanet takvimi bilinen yıllarda (`TR_RELIGIOUS_FIRST_DAYS`) onaylanmamış takvime kendiliğinden eklenir, onaylanmış takvimde eksikler `oneriler` olarak döner; diğer yıllarda İK panelde bayramın 1. gününü verir, arife ve bayram günleri birlikte eklenir. İK takvimi onaylar; onaylanmamış takvim için İK'ya hatırlatma (aralıkta gelecek yıl; takvim yanıtında ve haftalık bildirimle). Kaydetme yılın bütün listesiyle yapılır, kaldırılan tatil pasif olur; değişen tarihte hesaplanmış günler yeniden hesaplanır ve o tarihi içeren izinlerin düşülen günü güncellenir (onaylı izinde fark bakiyeye düzeltme hareketiyle). Ofise özel şirket tatili. İK izin türü ekler, adını ve bakiyeden düşmesini değiştirir, pasifleştirir (`POST /leave-types`, `PATCH /leave-types/{id}`; birim ve özel nitelik değişmez)
- Anlık bildirimler (`GET /notifications`, `POST /notifications/read`; ajan: `GET /agent/notifications?sonra=`): günlük iş her turda bugünün istisnalarından bildirim üretir. Geç gelme, plan yok, farklı ağ, ajan durdurma, günlük 11 saat ve yıllık fazla çalışma çalışanın en yakın yöneticisine ve vekillerine gider (zincirin üstüne gitmez); yasal sınırlar İK'ya da gider. Onaylanmamış tatil takvimi İK'ya haftada bir hatırlatılır. Aynı olay bir alıcıya bir kez gider, kayıtlar 90 gün tutulur. İK, son 90 günde CRM token'ında İK rolüyle görülen kişidir. Tepsi yenileri dakikada bir imleçle çeker (açılışta eskiler gösterilmez; kişisel cihazda yalnızca toplama penceresinde) ve masaüstü bildirimi olarak gösterir: Linux'ta org.freedesktop.Notifications, Windows'ta geçici bir bildirim alanı simgesinin balonu (Windows 10/11 bildirimi olarak görünür). Windows, kişi bilgisayarın başında değilken bildirimi ekranda tutar; bu yüzden simge ve tıklama eylemi bildirime tıklanana, yenisi gelene ya da 4 saat geçene kadar kalır. Yeniden giriş tamamlanınca "yeniden giriş gerekli" bildirimi geri çekilir. Okunmuş ve 24 saatten eski bildirim gösterilmez. Ayrıca kişi başına günde bir özet e-postası gider (alıcının yerel saatiyle 17:30'dan sonraki ilk turda; e-postayla gitmemiş, okunmamış, son 24 saatin bildirimleri; okunmamış yoksa gitmez; gönderim başarısızsa sonraki turda yeniden denenir). Gönderen Zaman Servisidir, şirketin SMTP sunucusuyla (`SMTP_HOST`, `SMTP_PORT`, `SMTP_TLS`, `SMTP_USER`, `SMTP_PASSWORD_FILE`, `SMTP_FROM`; `SMTP_HOST` yoksa e-posta gitmez); adres CRM senkronizasyonundaki e-postadır. CI'da Mailpit'e gerçek gönderim denenir
- İzin talep ve onay akışı (`/leave-types`, `/leave-requests`, karar, iptal) ve bakiye (`/leave-balances/{id}`, İK düzeltmesi): düşülen gün hafta tatili ve resmi tatil hariç; rapor İK'ya; başlamış izni yalnızca İK iptal eder; iptal edilen onaylı iznin günleri bakiyeye döner; varsayılan izin türleri göçle gelir
- Günlük istisnalar (`GET /exceptions`): geç gelme / erken çıkma (10 dk tolerans, yalnızca beklenen saatler), tahmini çıkış, 60 dk'yı aşan açıklanmamış süre, plan yok, farklı ağ, ajan durdurma, günlük 11 saat, yıllık fazla çalışma (220/270 saat, TR); İK yalnızca geç gelme, erken çıkma ve yasal sınırlar
- CRM'den saha bildirimi (`POST /field-days`): ajanla aynı kurallar (ortak `src/field-days.ts`); açılış denetim kaydına (`SAHA_TALEP`)
- Onay yönlendirmesi (doğrudan yönetici; kendi biriminin yöneticisiyse üst birim; etkin vekalette vekil; yönetici izinli ve vekilsizse üst kademe) ve saha onayı: `GET /field-days` (liste ya da `bekleyen=true` kuyruk), `POST /field-days/{id}/decision` (ret gerekçeli, denetim kaydı, gün yeniden hesaplanır)
- Sistem sağlığı (`GET /admin/health`, yalnızca sistem yöneticisi; kişi verisi yok): açık ve son 30 günde kapanan alarmlar, bu sunucu örneğinin son 60 dakikasındaki istek ve 5xx sayısı, son 24 saatte mesai içindeki ajan kesintileri (oturum açıkken 15 dakikadan uzun olay gelmemesi) ve AGENT_STOP sayısı, kapanmış ama hesaplanmamış gün kuyruğu, bekleyen dosya imha emirleri ve ek deposu doluluğu. Sağlık işi dakikada bir koşar (`server/src/jobs/system-health.ts`, advisory lock ile tek örnek): bir ofiste (yalnızca OFIS türü) mesai içinde, son 15 dakika boyunca çalışması beklenen (izinli, raporlu, tatilde, sahada ya da öğle arasında olmayan) en az bir çalışan varken o ofisin çalışanlarından hiç olay gelmezse `OFIS_SESSIZ`, ek deposu `ATTACHMENT_QUOTA_GB`'nin (varsayılan 200) %80'ini geçerse `DEPO_DOLULUK` alarmı açılır (%75'in altında kapanır), 26 saat başarılı günlük yedek yoksa ya da son yedek başarısızsa `YEDEK` alarmı açılır (bkz. Yedekleme; son yedek zamanı da `GET /admin/health`'te). Alarmlar `system_alarms`'a yazılır, açılınca ve kapanınca `ALARM_EMAIL` adreslerine (SMTP gerekir) e-posta gider; kapananlar bir yıl tutulur
- EKYP toplantı webhook'u (`POST /hooks/ekyp`; EKYP tarafı `ekyptr-backend`'de, dakikada bir uzlaştırarak gönderir): EKYP toplantının son hâlini gönderir (`olay_id`, `tur` OLUSTURULDU/DEGISTI/IPTAL, `degisiklik_zamani`, toplantı kimliği, isteğe bağlı `seri_id`, başlangıç, bitiş, katılımcıların şirket e-postaları ve yanıtları; düzenleyen şirket dışındaysa gönderilmez; isteğe bağlı toplam `katilimci_sayisi`). İmza: `X-EKYP-Timestamp` (Unix saniye) ve `X-EKYP-Signature: sha256=<hex>` = HMAC-SHA256(paylaşılan anahtar, `<zaman>.<ham gövde>`), ±5 dakika; anahtar `EKYP_HOOK_SECRET_FILE` (en az 32 karakter), yoksa uç 503 döner. Aynı `olay_id` bir kez işlenir (30 gün tutulur), daha eski `degisiklik_zamani` yok sayılır. Düzenleyen ve reddetmeyen katılımcılar e-postayla (büyük-küçük harf fark etmez) aktif çalışanlara eşlenir ve her biri için `calendar_events`'e `kaynak = 'ekyp'` satırı yazılır: hesaplamada TOPLANTI, o sırada mola penceresi açılmaz; eşleşmeyen adresler yalnızca katılımcı sayısına girer. Başlık, açıklama ve ekler alınmaz. Değişiklikte saat güncellenir, çekilenin ve iptalde herkesin kaydı silinir (kapanmış günün çizelgesindeki bağ kaldırılır), değişen günler yeniden hesaplanır. Toplantı en fazla 24 saat. Ajan EKYP toplantılarını görür ve proje ya da müşteri etiketi verir (`GET /agent/meetings/ekyp`, `PUT /agent/meetings/ekyp/{id}/label`); tekrarlayan toplantıda etiket serinin sonraki toplantılarına da yazılır, yeni gelen toplantı serideki son etiketi alır
- Günlük özetler (`GET /summaries?from=&to=&ekip=&employee_id=`; en fazla 62 gün, kapanmış günler): her kişi-gün için en geniş izinli görünüm: kendisi ve o tarihte yönetici zinciri bütün süreler (`TAM`, tablo RLS'i), İK mesai toplamları (`MESAI`, `mesai_ozetleri`), ekip arkadaşı ve ofis müdürü yalnızca geliş-çıkış, ofis ve gün durumu (`GELIS_CIKIS`, `gelis_cikis_ozetleri` görünümü); raporlu gün kendisi ve İK dışında `IZIN` görünür
- Dakika düzeyinde zaman çizelgesi (`GET /employees/{id}/timeline/{tarih}?gerekce=`): yalnızca o tarihte yönetici zinciri (vekalet dahil); gerekçe zorunlu (10–500 karakter) ve her çağrı `access_log`'a (`ZAMAN_CIZELGESI:<tarih>`) yazılır, çalışan `GET /me/access-log`'da görür. Gün Benim günüm'deki gibi hesaplanır (kapanmadıysa o ana kadar); çizelgedeki görevlerin başlıklarıyla
- Görev listesi (`GET/POST /tasks`, `PATCH /tasks/{id}`): herkes kendine yalnızca başlıkla görev açar; yönetici zinciri (vekalet dahil) yönettiği birim ve alt birimlerdeki kişilere atar, yeniden atar; ekip arkadaşına ve başka departmana atanamaz. Görevi atanan, açan, atananın ekip arkadaşları ve yönetici zinciri görür (RLS; İK görmez); atanan kendi görevini düzenler ve tamamlar (`tamamlanma_zamani` tetikleyiciyle, akşam raporundan kapanınca da). Süzgeçler: durum, atanan, birim (alt birimler dahil), proje, müşteri, başlıkta arama; açıklar önce, imleçle sayfalama. Proje atananın bugünkü ekibinin etkin listesinden; ekip değişen atamada eski proje yeni ekipte yoksa proje de verilir. Atama `audit_log`'a (`GOREV_ATAMA`) yazılır ve atanana `GOREV` bildirimi gider (dilinde)
- Proje listesi (`GET/POST /projects`, `PATCH /projects/{id}`): ekibin üyeleri ve yönetici zinciri görür, yönetici zinciri (ekip lideri ve üstü, vekalet dahil) ekler, adını değiştirir, pasifleştirir; ekipte ad tekildir (büyük/küçük harf duyarsız); pasif proje yeni görevde seçilemez. Her değişiklik `audit_log`'a (`PROJE_TANIMI`, `PROJE_DEGISIKLIGI`)
- Ekip kartları (`GET /plans`): plan, gerçekleşen, bloke olanlar, notlar; ekip arkadaşı süresiz (`plan_kartlari`), yönetici zinciri sürelerle (RLS); plan durumu GIRILDI / BEKLENIYOR / PLAN_YOK (yerel 11:00) / BEKLENMIYOR
- Vekaletin CRM'den aktarımı (`/sync/employees` → `vekaletler`): CRM kimliğiyle ekleme/güncelleme, iptal (kayıt silinmez), her değişiklik ve süre bitişi `audit_log`'a; vekil süre boyunca verenin birimlerini görür
- Kolon düzeyi görünürlük: İK için mesai görünümü, ekip arkadaşı için süresiz plan kartları, izin türü ve saha notu maskeleme
- Linux paketleri (.deb, pacman), kurulum sonrası servisler; ajan `/etc/gtts-agent/agent.env`'i okur
- MSI ve ikililerin Authenticode imzası (`sign.ps1`; CI'da deneme sertifikasıyla imzalanıp kurulumda denetlenir)
- İmzalı apt ve pacman deposu (`build-repo.sh`), Caddy'den `/depo/` altında yayın; CI'da Ubuntu ve Arch kaplarında kabul ve ret denemeleri
- Kişisel cihazda "Güne başla" / "Günü kapat"
- Kuyruk şifrelemesi (satır düzeyi XChaCha20-Poly1305) ve Linux anahtar deposu (systemd-creds)
- Sertifika yenileme (`POST /agent/renew`; ajan bitişe 30 gün kala kendisi yeniler, önceki sertifika bir sonraki yenilemeye kadar geçerli)
- Windows sistem servisi: servis denetim iletilerinden oturum/kilit/uyku olayları (WTS), named pipe tepsi kanalı (SYSTEM/yönetici/etkileşimli kullanıcı, session 0 reddi), DPAPI anahtar deposu, ağ geçidi MAC (GetIpForwardTable2/GetIpNetTable2), MSI paketi (WiX 5; CI'da kurulum, yükseltme ve kaldırma denenir; ayarlar HKLM\SOFTWARE\GTTS'ten, servis kayıt yapılana kadar bekler); tepsi (tray-icon, kendi Win32 mesaj döngüsü, menü Linux'la aynı; Windows 11 yeni simgeleri görev çubuğunun gizli alanına koyduğu için tepsi kendi simgesini görünür yapar: `HKCU\Control Panel\NotifyIconSettings` → `IsPromoted = 1`, yalnızca değer yoksa, kişi sonradan gizlerse dokunulmaz) ve boşta algılama (GetLastInputInfo, ES_DISPLAY_REQUIRED varken boşta sayılmaz), her oturumda HKLM Run ile başlar. Windows hedefine çapraz derlenip CI'da test edilir; gerçek Windows makinesinde denenmedi
- Pencereler: saha bildirimi (bildirim, durum, gerçekleşen saatler), toplantı katılımcısı seçimi, gelen toplantı önerileri (5 dk'da bir yoklanır)
- Yönetim (sistem yöneticisi): `GET /admin/devices` (durum, son bağlantı, komutun cihaza ulaştığı an), cihazı uzaktan devre dışı bırakma / etkinleştirme / silme (`POST /admin/devices/{id}/disable|enable|delete`; bkz. "Ajan kimliği" 5), `GET/PUT /admin/offices/{kod}`; `audit_log`
- Aylık bordro çıktısı (`GET /crm-reports/payroll?ay=&ofis=&format=json|csv|xlsx&gorunum=ozet|gunluk`; yalnızca İK ve muhasebe): kişi başına çalışılan gün, net çalışma, beklenen, haftalık 45 saati aşan süre (Pazartesi–Pazar; hafta bittiği ayın çıktısına yazılır; yalnızca TR), tatilde çalışma, izinli / raporlu / devamsız gün (izinli gün yalnızca çalışma günlerini sayar, bakiyeden düşülenle aynı: izindeki hafta tatili ve resmi tatil sayılmaz, arife yarım gün; raporlu gün takvim günüyle: rapordaki hafta tatili de sayılır, gün durumu ise olağan izindeki gibi hafta tatili görünür), açıklanmamış süre (bilgi); günlük görünümde geliş-çıkış çalışanın yerel saatiyle. Kaynak kapanmış günlerin özetleri; `kesin` ay bitip kuyruk boşalınca true. CSV Excel uyumlu (UTF-8 BOM, `;`), başlıklar ve sayılar isteyenin dil ve bölge tercihine göre; XLSX iki sayfalı (özet, günlük; dondurulmuş kalın başlık, biçimli sayı hücreleri), bağımlılıksız yazıcı `server/src/reports/xlsx.ts` (Node zlib); her çıktı `audit_log`'a (`BORDRO_CIKTISI`)
- Birimlere harcanan zaman (`GET /crm-reports/time-by?boyut=musteri|proje|departman|is_turu&from=&to=&birim=&format=json|csv|xlsx`; yalnızca yöneticiler, yalnızca yönettikleri birimler ve alt birimleri, vekaletler dahil; şirket toplamını kök birimi yöneten genel müdür görür): kırılım başına saat, kişi sayısı ve dönemsel eğilim (aralık ≤ 62 gün ise haftalık, değilse aylık seri; en fazla 366 gün). Kaynak kapanmış günlerin `time_entries` aralıkları, mola hariç; her aralık yazıldığı tarihteki birime aittir (ekip değişince geçmiş kaymaz). Müşteri: görevin, toplantının ya da (dağıtılmamış saha aralığında) onaylı saha gününün CRM müşterisi; proje: görevin ya da toplantının; departman: ekibin bağlı olduğu departman. Etiketsiz süre `anahtar: null` satırında. CSV/XLSX bordroyla aynı kurallarla; her çıktı `audit_log`'a (`ZAMAN_RAPORU`)
- Müşteri kartında zaman (`GET /crm-reports/customers/{musteri}?birim=`; aynı yetki ve kapsam): bu ay (izleyenin saat dilimiyle) ve toplam süre, kişi sayısı, ilk/son tarih, en çok zaman alan 10 görev (atanan, durum, bu ayki süre), göreve bağlı olmayan süre (etiketli toplantı, dağıtılmamış saha) ve son 20 onaylı saha ziyareti (ziyaret günü kapsamdaki bir birimde olan çalışanlardan). `sirket_geneli: true` yalnızca kök birimi yönetene (genel müdür); her açılış `audit_log`'a (`MUSTERI_ZAMANI`)
- Toplantı yükü (`GET /crm-reports/meeting-load?from=&to=&birim=&format=json|csv|xlsx&gorunum=kisi|ekip`; aynı yetki ve kapsam): kişi ve ekip başına toplantı saati, net çalışma (mola dışı), toplantı oranı, hafta başına toplantı saati (Pazartesi haftaları) ve çalışılan hafta başına ortalama (izinli hafta ortalamayı düşürmez); en yüksek oran önce. Kişinin birimi aralıktaki son çalışma gününün birimi; ekip satırları aralığın yazıldığı birime göre. XLSX iki sayfalı (kişiler, ekipler); her çıktı `audit_log`'a (`TOPLANTI_YUKU`)
- Dış sistemler: API istemcileri (`GET/POST /api-clients`, `DELETE /api-clients/{id}`; yalnızca genel müdür, yani kök birimi yöneten ya da vekili). İstemci başına birimler (alt birimleriyle), rapor türleri (`mesai`, `zaman`, `toplanti`, `izin`) ve kişi bazında veri izni (varsayılan yalnızca toplamlar). API anahtarı (`gtts_…`) ve HMAC imza anahtarı yalnızca oluşturma yanıtında bir kez gösterilir; sunucu API anahtarının yalnızca SHA-256 özetini saklar; iptal anahtarı hemen geçersiz kılar. Rapor çekme `GET /ext/reports/{tur}?from=&to=&birim=&boyut=&format=json|csv` (`Authorization: Bearer gtts_…`): mesai (kapanmış gün özetlerinden; açıklanmamış süre yok), izin (izinli iş günü: hafta tatili ve resmi tatil sayılmaz, arife yarım gün; raporlu gün ayrılmaz, tür verilmez), birimlere harcanan zaman ve toplantı yükü (kişi satırları yalnızca izinliyse). CSV başlıkları `Accept-Language`'a göre. Tanım, iptal ve her çekim `audit_log`'da (`API_ISTEMCISI_TANIMI`, `API_ISTEMCISI_IPTALI`, `DIS_RAPOR`)
- Zamanlanmış rapor dağıtımı (API anahtarıyla `GET/POST /ext/report-subscriptions`, `DELETE /ext/report-subscriptions/{id}`, `GET /ext/report-subscriptions/{id}/deliveries`; istemci başına en fazla 20 etkin abonelik): rapor türü, sıklık (`GUNLUK` dün, `HAFTALIK` Pazartesi–Pazar, `AYLIK` takvim ayı), hedef adres, biçim (json/csv), CSV dili. Hesaplama işi dönemi, son gününün ertesi günü 12:00 UTC'den sonra hedefe POST eder (`server/src/jobs/report-delivery.ts`). İmza: `X-GTTS-Signature: sha256=hex(HMAC-SHA256(imza_anahtari, X-GTTS-Timestamp + "." + gövde))`; ayrıca `X-GTTS-Delivery` (deneme kimliği), `X-GTTS-Subscription`, `X-GTTS-Period`. 2xx başarı, yönlendirme izlenmez; başarısızlıkta 15 dk, 1 sa, 4 sa, 16 sa sonra yeniden denenir, beşinci başarısızlıktan sonra o dönem atlanır; her deneme `report_deliveries`'e yazılır. Hedef yalnızca https ve genel internet adresi olabilir; ad bağlantı anında çözümlenip özel ağ, loopback ve link-local adresler reddedilir (geliştirmede `REPORT_DELIVERY_ALLOW_PRIVATE=true` http'ye ve özel adreslere izin verir)
- `GET /me/leave-balance` (yıllık izin hak edişi İş Kanunu m.53'e göre günlük işte; TR çalışanları) ve `GET /me/access-log`
- `GET /agent/config`, kişisel cihaz toplama pencereleri (ajan ve sunucu), birim bazında boşta eşiği, ağ geçidi MAC adresi (Linux)
- Çalışan girdileri: `POST /agent/classify` (mola penceresi; yalnızca son 48 saat ve kapatılmamış gün),
  `PUT /agent/timer` (zamanlayıcı iş günü sınırını geçmez; iş yapıldı işaretlenince, iptal edilince ya da gün
  kapatılınca durur), `GET/POST /agent/tasks`, `PATCH /agent/tasks/{id}` ve `PATCH /me/tasks/{id}` (kendi
  açtığı görevi yeniden adlandırma ya da iptal; yöneticinin atadığı görevde 403),
  `POST /agent/meeting` (başlat/bitir; bitirilmezse 2 saat sonra biter), `GET /agent/meeting` (açık toplantı), katılımcı önerileri
  (`GET /agent/meeting/suggestions`, `POST /agent/meeting/suggestions/{id}`), `GET /agent/people`;
  `/agent/events` yanıtında öğle arası kuralı
- `POST /sync/employees`: CRM servis hesabıyla personel kartı, birimler, ekip üyelikleri ve birim yöneticileri
- Sabah planı ve akşam raporu: `GET/PUT /agent/day/{tarih}/plan`, Günlük işlerim `GET /agent/day/{tarih}/work`, `PUT /agent/day/{tarih}/work/{task_id}`, hızlı ekleme `POST /agent/day/{tarih}/work`, `GET /agent/day/{tarih}/report` (ön doldurulmuş),
  `POST /agent/day/{tarih}/close` (durumlar, dağıtım, sınıflandırma, günü kapatma; yalnızca bugün ve önceki 7 gün). Panel aynılarını
  `/me/day/{tarih}/…` altında kullanır (`server/src/day-plan.ts`, `server/src/daily-work.ts`). Saha bildirimi `GET/POST /agent/field-days`
  (gerçekleşen saatler planlanan günde ve ±3 saat içinde, en geç 7 gün sonra; onaylıda 60 dakikadan fazla taşma yeniden onaya düşer).
  Rapor “Bugün ne başardın?” diye sorar (`basarilar`: 1–10 örnek, her biri 15–300 karakter; `daily_plans.basarilar`). Yanıtlar kişinin kapanan gününde ve ekip kartında (`GET /plans`) görünür; masaüstü ve panel zorunlu tutar, alanı göndermeyen eski sürüm de günü kapatabilir.
- Bütün hatalar ortak `{ hata, ayrinti? }` biçiminde döner
- Hata kaydı (panelde Sistem → Hatalar; `server/src/error-log.ts`, migration 0042): uygulamanın kendi
  hataları kendiliğinden toplanır, çalışan bir şey yazmaz (o "Sorun bildir"dir). Kaynaklar: ajan servisi
  (WARN/ERROR günlük satırları ve çökmeler: çökme durum klasörüne `cokme.json` olarak yazılır, bir sonraki
  açılışta gider), tepsi (aynısı, çökme kullanıcının yerel klasöründe; beklenmedik kapanan pencere standart
  hata çıktısıyla), masaüstü pencereleri (yakalanmamış JavaScript hatası, başarısız sunucu çağrısı), panel
  (tarayıcı hataları, `POST /me/errors`) ve sunucu (beklenmeyen 5xx rota, kişi ve yığın iziyle; günlüğe
  error/fatal düzeyinde yazılan her şey, arka plan işleri ve yakalanmamış istisnalar dahil). Masaüstünde
  tepsi ve pencereler hatalarını ajana verir; ajan hepsini birleştirip dakikada bir `POST /agent/errors`
  ile gönderir, çevrimdışıyken bekletir (en fazla 100 ayrı hata, tekrarlar sayılır). Aynı hata (parmak izi:
  kaynak, düzey, bileşen, sayı ve kimliklerden arındırılmış ileti) aynı kaynaktan aynı gün tek satırda
  sayılır; kaynak başına günde en fazla 300 ayrı hata; 90 gün tutulur. Sistem yöneticisi grupları
  (`GET /admin/errors?kaynak=&durum=ACIK|TUMU&gun=`), cihaz/kişi/sürüm/yığın izi ayrıntısını
  (`GET /admin/errors/{parmak_izi}`) görür ve "çözüldü" işaretler (`POST|DELETE /admin/errors/{parmak_izi}/resolve`);
  işaretten sonra yeniden görülen grup açılır. Sistem sağlığında son 24 saatin hata ve çökme sayısı.
  Kişinin cihazından ya da oturumundan gelen kayıtlar "Verilerimi indir"de yer alır, kişi imhasında silinir

Sıradaki:
- Gerçek Windows makinesinde uçtan uca deneme (oturum, kilit, uyku olayları, tepsi, bildirim balonu, pencereler)
- Kod imzalama sertifikasının (şirket CA'sı ya da kamu) alınıp `GTTS_WINDOWS_SIGN_PFX` gizine konması (işletim)
- Depo imza anahtarının üretilip `GTTS_DEPO_GPG_KEY` gizine konması (işletim)

Sonraya bırakılan (macOS; Mac olmadan denenemiyor):
- macOS (System keychain) anahtar deposu; token dosyasının da depoya taşınması
- macOS ajanı (LaunchDaemon/Agent, olaylar, boşta algılama, tepsi, keychain)
- macOS'ta ağ geçidi MAC adresi

## Lisans

Copyright © 2026 GirişimciTürk.

SyncHUB özgür yazılımdır: [GNU Affero Genel Kamu Lisansı sürüm 3](LICENSE) (AGPL-3.0-only) koşullarıyla
kullanılabilir, değiştirilebilir ve dağıtılabilir. Değiştirilmiş bir sürümü ağ üzerinden başkalarına hizmet
olarak sunan, o sürümün kaynak kodunu da kullanıcılarına sunmak zorundadır. Yazılım hiçbir garanti
olmadan sağlanır.
