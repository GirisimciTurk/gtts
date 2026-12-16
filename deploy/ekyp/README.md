# SyncHUB'ı EKYP sunucusuna taşıma

Bittiğinde: SyncHUB `https://synchub.ekyp.tr` adresinde, EKYP sunucusunda Docker içinde ve kendi PostgreSQL'iyle
çalışır; EKYP'in veritabanına dokunmaz. Herkes EKYP hesabıyla girer. Eski adres açık kalır ve yeni sunucuya
yönlendirir, bu yüzden kurulu masaüstü programlarına dokunulmaz.

## Önce

1. DNS: `synchub.ekyp.tr` → EKYP sunucusunun adresi (A kaydı).
2. EKYP backend'in SyncHUB'ı tanıyan sürümü yayında olmalı (tek giriş istemcisi, Caddyfile) ve
   `install-verimx7.sh` çalıştırılmış olmalı; `hazirla` ikisini de denetler ve durur.
3. Her personelin SyncHUB'daki e-postası, EKYP hesabının doğrulanmış e-postasıyla aynı olmalı ve hesaba verimx7
   erişimi verilmiş olmalı. Taşıma sonunda kimin giremeyeceği tablo hâlinde yazılır (`kur.sh esles`).

## Taşıma (yöneticinin bilgisayarında)

    deploy/ekyp/tasi.sh hazirla   # kesinti yok: sunucuyu denetler, Docker'ını açar, imajları kopyalar
    deploy/ekyp/tasi.sh tasi      # birkaç dakika kesinti; bilgisayarlar bu sırada kaydeder, sonra gönderir
    deploy/ekyp/tasi.sh geri      # eski sunucuya dönüş (taşımadan sonra oluşan kayıtlar aktarılmaz)

EKYP sunucusunun root parolası bir kez sorulur. `tasi` yarıda kalırsa eski sunucu kendiliğinden geri açılır ve yeni
sunucudaki yarım kurulum silinir. Bu bilgisayarın bağlantısı koparsa eski sunucu 30 dakika içinde kendini geri açar. Tabloların satır sayıları iki tarafta karşılaştırılır; tutmazsa taşıma durur.

Ardından EKYP web ve yönetim panelinin yeni sürümü yayına alınır: menüdeki SyncHUB bağlantısı ondan sonra görünür.

EKYP'in Araçlar sayfasındaki durum kartı ve indirme sayfası, EKYP'in toplantı aktarımıyla aynı imzalı kancayı
kullanır: `GTTS_WEBHOOK_URL`, `GTTS_WEBHOOK_SECRET` (EKYP) ve `secrets/ekyp-hook-secret` (SyncHUB) boşsa kart
“alınamadı” der. Windows paketinin yeni adrese bağlanması için depo değişkeni `SYNCHUB_ALAN=synchub.ekyp.tr` ayarlanır
ve paketler yeniden yayınlanır.

## Hesaplar

- EKYP hesabı olan herkesin SyncHUB hesabı vardır: şirketi ve bekleyen daveti olmayan kişi SyncHUB'ı ya da cihaz onayını
  ilk açtığında kişisel alanı kendiliğinden kurulur (yalnız kendisi görür). Sonradan şirket kurabilir, davet kabul
  edebilir. Hiç açmayanın SyncHUB'da kaydı oluşmaz.
- Yönetim hesabı (en üst yönetici) yalnız EKYP yönetim panelinden açılır; web'den ve cihaz onayından geri çevrilir, yani
  bilgisayar bağlanamaz. `deploy/ekyp/tasi.sh yonetim` hangi hesap olduğunu ve panele giren EKYP e-postasını sorar.
- Çalışanların SyncHUB'daki e-postası EKYP hesaplarınınkiyle aynı olmalı, yoksa kendi kayıtları yerine boş bir kişisel
  alana düşerler. `deploy/ekyp/tasi.sh calisanlar` eşleşmeyenlerin e-postasını tek tek sorar; `herkese ac`tan önce.
- Yeni sürüm: `deploy/ekyp/tasi.sh guncelle`. Açılmazsa eski sürüm kendiliğinden geri gelir.

## Herkese açma

Taşımadan sonra SyncHUB yalnız verimx7 erişimi verilenlere ve şirketin personeline açıktır. Başka şirketlere ve tek
başına kullananlara açmak iki ayardır; ikisini birlikte `deploy/ekyp/tasi.sh herkese ac` açar, `herkese kapat` kapatır:

- EKYP: `OIDC_SYNCHUB_OPEN=true` (doğrulanmış her EKYP hesabı SyncHUB'a girebilir, Araçlar'da kartı görür).
- SyncHUB: `/opt/synchub/.env` içinde `SYNCHUB_ACIK_KAYIT=1` (şirket kurma ve tek başına kullanma).

Açmadan önce: Windows paketinin imza sertifikası, aydınlatma metni ve veri işleyen sözleşmesi hazır olmalı. Ek dosya
kotası (`ATTACHMENT_QUOTA_GB`) bütün şirketlerin toplamıdır; şirket başına sınır yoktur.

## Veritabanı

- SyncHUB'ın kendi PostgreSQL 16'sı (`synchub-postgres-1`), eski sunucudakiyle aynı imaj. Veri klasörü olduğu gibi
  kopyalanır; dönüştürme yoktur. EKYP ile SyncHUB birbirinin tablolarını okuyamaz, yalnız imzalı kancayla konuşur.
- Yedek ayrıdır: SyncHUB kendi şifreli yedeğini `/var/backups/gtts` altına alır. Ofis cihazının yedekleri yeni
  sunucudan çekmesi için `deploy/yedek-erisimi.sh` orada bir kez çalıştırılır.

## Docker

Sistem Docker'ı CI kurulurken kapatılmıştı: CI işleri root yetkili bir Docker'a ulaşmasın. `hazirla` onu yeniden açar ve
CI kullanıcısının ulaşamadığını ölçer; ulaşabiliyorsa geri kapatır. Dışarı port açılmaz (yalnız 127.0.0.1:8790 ve 8791).

## Bellek

ClamAV bu ayarlarla yaklaşık 1,1 GB kullanır, güncellemede 1,4 GB'a çıkar. `hazirla`, sunucuda 2,5 GB kullanılabilir
bellek yoksa durur.
