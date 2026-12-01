# GTTS — Girişimci Türk Takip Sistemi

Çalışma süresi ve görev takip sistemi. Ajan içerik kaydetmez; yalnızca olay türünü ve
zamanını gönderir, bütün hesaplama Zaman Servisinde yapılır.

- **Şartname (v2):** https://claude.ai/artifact/6ESdxvFmqGJa4rPfd1i5LT — bütün kararların kaynağı
- **v1 şartname (PDF):** depo kökünde

> Çalışanlardan gerçek veri toplanmadan önce 0. aşamanın hukuki işleri tamamlanmalıdır:
> aydınlatma metninin tebliği, KVKK m.9 yurt dışı aktarım sözleşmesi ve avukat incelemesi.

## Yapı

| Klasör | İçerik |
| --- | --- |
| `packages/api` | Ortak API sözleşmesi: zod şemaları ve üretilen `openapi.json`. CRM ve React Native uygulaması tipleri buradan alır |
| `server` | Zaman Servisi: TypeScript, Fastify, Drizzle, PostgreSQL 16 |
| `server/migrations` | Elle yazılmış SQL migration'ları (şemanın kaynağı) |
| `agent` | Masaüstü ajanı: Rust workspace (`gtts-agent-core`, `gtts-agent`); Tauri kullanıcı süreci eklenecek |
| `deploy` | Docker Compose (PostgreSQL, Redis, RustFS, ClamAV, Zaman Servisi) |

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

# Sunucu
DATABASE_URL=postgres://postgres:gtts@localhost:55432/gtts_test pnpm db:migrate
DATABASE_URL=postgres://postgres:gtts@localhost:55432/gtts_test pnpm dev

# OpenAPI belgesini yeniden üret (rota şeması değişince)
pnpm --filter @gtts/server openapi

# Ajan
cd agent && cargo test --workspace
GTTS_SERVER_URL=http://localhost:8080/api/v1 GTTS_DEVICE_ID=<devices.id> RUST_LOG=info cargo run -p gtts-agent
```

## Veritabanı kuralları

- Şemanın kaynağı `server/migrations/*.sql` dosyalarıdır. Uygulanmış bir dosya değiştirilmez;
  her değişiklik yeni bir dosyadır (çalıştırıcı özet uyuşmazlığında durur).
- `server/src/db/schema.ts` yalnızca uygulamanın sorgu yazdığı tabloları Drizzle ile tanımlar
  ve SQL ile uyumlu tutulur. Bölümleme, EXCLUDE kısıtları, roller ve RLS yalnızca SQL'dedir.
- Uygulama `gtts_app`, imha işi `gtts_imha` rolüyle bağlanır. Ham olay ve girdi tablolarında
  uygulamanın UPDATE/DELETE yetkisi yoktur.
- `agent_events` aylık bölümlenir. Zamanlanmış iş her ay tablo sahibi olarak
  `SELECT gtts_ensure_month_partition(<gelecek ay>)` çağırmalıdır (henüz yazılmadı).
- Ham SQL okumaları `queryRows` ile yapılır: `db.execute` zaman damgalarını metin döndürür.

## Günlük hesaplama

Hesaplama saf bir fonksiyondur (`server/src/compute/day.ts`); ham olaylar ve çalışan girdileri
verilince günün zaman çizelgesini ve özetini üretir. Türetilmiş tablolar (`time_entries`,
`daily_summaries`) her zaman bu girdilerden yeniden üretilebilir.

- **İş günü:** çalışanın yerel saatiyle 05:00 – ertesi 05:00. Gün 05:30'da "kapanır".
- **Kuyruk:** ajan olayları düştükleri günü `recompute_queue`'ya yazar. Sunucu içindeki iş
  (`JOBS_ENABLED`, `JOB_INTERVAL_SEC`, varsayılan 300 sn) kapanmış günleri hesaplar ve kaydeder;
  olay gelmeyen günler (izin, tatil, devamsızlık) için de son 3 günün özetini oluşturur. Birden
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
| `roller` | İsteğe bağlı dizi: `IK`, `SISTEM_YONETICISI` |

Yöneticilik ve ofis müdürlüğü token'dan alınmaz; hiyerarşiden (`org_units.yonetici_id`,
`offices.mudur_id`) ve vekaletlerden (`delegations`) hesaplanır.

## Durum (1. aşama)

Yapılan:
- Tam v2 şeması, roller ve yetkiler
- `POST /api/v1/agent/events`: tekilleştirme, saat sapması, gecikme, ağ eşleşmesi, mola penceresi aralıkları (toplantı çakışması hariç)
- `GET /api/v1/health`, OpenAPI üretimi
- Ajan çekirdeği: olay modeli, SQLite kuyruğu (7 gün), toplu gönderim, HEARTBEAT, AGENT_STOP
- Günlük hesaplama işi: `time_entries`, `daily_summaries`, yeniden hesaplama kuyruğu
- CRM kullanıcı token'ı doğrulaması (JWKS)
- `GET /me/day/{tarih}`, `GET /me/week` ("Benim günüm"), `GET /presence/live` ("Canlı durum")

Sıradaki:
- Kimlik: CRM OAuth2 cihaz akışı, `/agent/register`, mTLS + OIDC doğrulaması
- Platform toplayıcıları (Linux logind → Windows → macOS) ve Tauri kullanıcı süreci (tepsi, boşta algılama)
- Kuyruk şifrelemesi (SQLCipher + işletim sistemi anahtar deposu)
- RLS politikaları ve aylık bölüm oluşturma işi
- `/agent/events` yanıtında öğle arası kuralı (şimdilik yalnızca toplantı çakışması eleniyor)
- "Benim günüm" kalanları: izin bakiyesi, verisini kimin görüntülediği (access_log)
