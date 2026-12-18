/**
 * Hata metinlerinin çevirisi. Metinler Türkçe yazılır; yanıt `{ hata }` taşıyorsa uygulama kancası
 * isteği yapanın diline çevirir (ajan ya da kullanıcı token'ıyla: çalışanın Ayarlar'daki dili;
 * kimliksiz istekte Accept-Language). Değişken içeren metinler `{ad}` yer tutucusuyla yazılır ve
 * Türkçe metinden geri okunur; sözlükte olmayan metin Türkçe kalır.
 * `test/i18n.test.ts` kaynaktaki her hata metninin burada karşılığı olduğunu denetler.
 */
import type { Preferences } from "@gtts/api";

export const EN: Record<string, string> = {
  // Kimlik doğrulama
  "Ajan kimlik doğrulaması yapılandırılmadı (DEVICE_CA_*, CLIENT_CERT_HEADER, CRM_JWKS_URL)":
    "Agent authentication is not configured (DEVICE_CA_*, CLIENT_CERT_HEADER, CRM_JWKS_URL)",
  "Kullanıcı kimlik doğrulaması yapılandırılmadı (CRM_JWKS_URL)": "User authentication is not configured (CRM_JWKS_URL)",
  "Servis kimlik doğrulaması yapılandırılmadı (CRM_JWKS_URL)": "Service authentication is not configured (CRM_JWKS_URL)",
  "Bearer token gerekli": "A bearer token is required",
  "Geçerli bir ajan token'ı gerekli": "A valid agent token is required",
  "Geçerli bir CRM servis hesabı token'ı gerekli": "A valid CRM service account token is required",
  "Geçersiz ya da süresi dolmuş token": "Invalid or expired token",
  "Kullanıcı aktif bir çalışan değil": "The user is not an active employee",
  "Cihaz sertifikası gerekli": "A device certificate is required",
  "Cihaz sertifikası geçersiz": "The device certificate is invalid",
  "Cihaz kayıtlı değil": "The device is not registered",
  "Cihaz devre dışı": "The device is disabled",
  "Cihaz yönetici tarafından devre dışı bırakıldı": "The device was disabled by an administrator",
  "Cihaz yönetici tarafından silindi": "The device was deleted by an administrator",
  "Çalışanın kaydı kapalı": "The employee's record is closed",
  "Cihaz silinmiş; değiştirilemez": "The device has been deleted and cannot be changed",
  "Token cihazın sahibine ait değil": "The token does not belong to the device owner",
  "device_id cihaz sertifikasıyla uyuşmuyor": "device_id does not match the device certificate",
  "CSR okunamadı": "Could not read the CSR",
  "CSR imzası geçersiz": "The CSR signature is invalid",
  "Yalnızca ECDSA P-256 anahtarları kabul edilir": "Only ECDSA P-256 keys are accepted",
  "Bu işlem için sistem yöneticisi rolü gerekli": "This action requires the system administrator role",
  "Bu günün zaman damgalı mührü yok": "There is no timestamped seal for this day",

  // Aylık puantaj onayı
  "Ay bitmeden puantaj onaylanamaz": "The timesheet cannot be approved before the month ends",
  "Bu ay için puantaj yok": "There is no timesheet for this month",
  "Bekleyen düzeltme talebi sonuçlanınca puantaj onaylanabilir": "The timesheet can be approved once the pending correction request is decided",
  "Puantaj sen bakarken değişti; yeniden bak": "The timesheet changed while you were viewing it; please review it again",

  // Sorun bildirimleri
  "Tanılama bilgisi çok büyük": "The diagnostic information is too large",
  "Bugünkü sorun bildirme sınırı doldu (günde 10); acil bir durum yöneticiye doğrudan iletilebilir":
    "Today's problem report limit is reached (10 a day); urgent issues can be sent to your manager directly",
  "Bildirim bulunamadı": "Report not found",
  "Hata kaydı bulunamadı": "Error record not found",
  "Bildirim zaten kapalı": "The report is already closed",

  // Genel
  "Geçersiz istek": "Invalid request",
  "Sunucu hatası": "Server error",
  "Çalışan bulunamadı": "Employee not found",
  "Cihaz bulunamadı": "Device not found",
  "Ekip bulunamadı": "Team not found",
  "Proje bulunamadı": "Project not found",
  "Bu tarihte bir ekibe bağlı değilsin": "You are not in a team on this date",
  "Bu ekibin kartlarını görme yetkin yok": "You are not allowed to see this team's cards",
  "Kayıt gönderilemedi; pencere kapatılıp yeniden açıldıktan sonra tekrar gönderilebilir":
    "The record could not be sent; close and reopen the window, then send it again",
  "Zaman gelecekte olamaz": "The time cannot be in the future",
  "Aralık 24 saatten uzun olamaz": "The interval cannot be longer than 24 hours",
  "Bitiş başlangıçtan sonra olmalı": "The end must be after the start",
  "Bitiş başlangıçtan önce olamaz": "The end cannot be before the start",
  "Bitiş tarihi başlangıçtan önce olamaz": "The end date cannot be before the start date",
  "En fazla bir yıllık aralık sorgulanır": "At most one year can be queried",
  "Gelecek bir gün sorgulanamaz": "A future day cannot be queried",
  "Gelecek bir hafta sorgulanamaz": "A future week cannot be queried",
  "Gelecek bir ay sorgulanamaz": "A future month cannot be queried",
  "Gelecek bir gün için işlem yapılamaz": "No action is possible for a future day",
  "Gelecek bir aralık sınıflandırılamaz": "A future interval cannot be classified",
  "Gelecekteki bir gün için istisna yok": "There are no exceptions for a future day",

  // Gün, plan ve rapor
  "Güne yalnızca bugün başlanabilir": "You can only start today",
  "Plan yalnızca bugün için girilir": "A plan can only be entered for today",
  "Plan yalnızca size atanmış açık görevlerden oluşur": "A plan consists only of open tasks assigned to you",
  "Yalnızca bugünün işleri işaretlenir": "Only today's work items can be ticked",
  "Bugün için plan girilmedi": "No plan has been entered for today",
  "Gün kapatıldı; işaretler değiştirilemez": "The day is closed; ticks can no longer be changed",
  "Bu iş bugünkü planında yok": "This item is not in today's plan",
  "Gün kapatıldı; plan değiştirilemez": "The day is closed; the plan can no longer be changed",
  "Gün zaten kapatıldı; değişiklik için düzeltme talebi gerekir":
    "The day is already closed; changes need a correction request",
  "Gün kapatıldı; değişiklik için düzeltme talebi gerekir":
    "The day is closed; changes need a correction request",
  "Gün yalnızca bugün ve önceki 7 gün için kapatılabilir; daha eskisi için düzeltme talebi gerekir":
    "A day can only be closed for today and the previous 7 days; older days need a correction request",
  "Yalnızca son 48 saatteki aralıklar sınıflandırılabilir; daha eskisi için düzeltme talebi gerekir":
    "Only intervals from the last 48 hours can be classified; older ones need a correction request",
  "İş yalnızca bugünün listesine eklenir": "Work items can only be added to today's list",
  "Gün kapatıldı; iş eklenemez": "The day is closed; work items can no longer be added",
  "Yöneticinin atadığı görev değiştirilemez": "A task assigned by a manager cannot be changed",
  "Tamamlanmış görev iptal edilemez": "A completed task cannot be cancelled",
  "Her planlı görev için bir durum seçilmeli (ve yalnızca planlı görevler için)": "Select a status for every planned task (and only for planned tasks)",
  "Bloke görev için kısa bir neden yazılmalı": "Write a short reason for a blocked task",
  "Dağıtım ve sınıflandırma aralıkları günün içinde olmalı": "Allocation and classification intervals must be within the day",
  "Süre yalnızca size atanmış görevlere dağıtılabilir": "Time can only be allocated to tasks assigned to you",
  "Görev bulunamadı ya da sana atanmamış": "Task not found or not assigned to you",
  "Görev size atanmış açık bir görev değil": "The task is not an open task assigned to you",
  "Bu görev kimliği başka bir kayıtta kullanılmış": "This task ID is already used by another record",
  "Proje ekibinizin proje listesinde değil": "The project is not in your team's project list",
  // EKYP webhook'u ve EKYP toplantıları
  "İmza eksik": "Signature missing",
  "İmzanın zamanı geçersiz": "Signature timestamp is invalid",
  "İmza geçersiz": "Invalid signature",
  "Geçersiz JSON": "Invalid JSON",
  "EKYP webhook'u yapılandırılmadı": "The EKYP webhook is not configured",
  "Toplantı en fazla 24 saat sürebilir": "A meeting can last at most 24 hours",
  "En fazla 92 günlük aralık sorgulanır": "At most a 92-day range can be queried",
  // Günlük özetler ve zaman çizelgesi
  "Aralık en fazla 62 gün olabilir": "The range can be at most 62 days",
  "Bu çalışanın zaman çizelgesini görme yetkin yok": "You are not allowed to see this employee's timeline",
  // Görev ve proje listesi (CRM)
  "Görevi yalnızca kendine ya da yönettiğin birimlerdeki kişilere atayabilirsin":
    "You can assign tasks only to yourself or to people in the units you manage",
  "Proje atanan kişinin ekibinin proje listesinde değil": "The project is not in the assignee's team project list",
  "verimx7'den gelen görevin kime atandığı verimx7'de değiştirilir": "The assignee of a task from verimx7 is changed in verimx7",
  "Geçersiz sayfa imleci": "Invalid page cursor",
  "Görev bulunamadı": "Task not found",
  "Bu görev zaten tamamlandı": "This task is already done",
  "Anonim sorular yalnızca web hesabından sorulur ve izlenir": "Anonymous questions can only be asked and followed from your web account",
  "Bu görevi düzenleme yetkin yok": "You are not allowed to edit this task",
  "Bu ekibin proje listesini görme yetkin yok": "You are not allowed to see this team's project list",
  "Proje listesini yalnızca ekibin yönetici zinciri yönetir": "Only the team's management chain manages the project list",
  "Bu proje kimliği başka bir kayıtta kullanılmış": "This project ID is already used by another record",
  "Bu ekipte aynı adla bir proje var": "This team already has a project with this name",
  "En az bir alan gerekli": "At least one field is required",

  // Düzeltme talepleri
  "Gelecekteki bir gün düzeltilemez": "A future day cannot be corrected",
  "Aralık o iş gününün içinde ve geçmişte olmalı": "The interval must be within that working day and in the past",
  "Geliş ve çıkış o iş gününün içinde ve geçmişte olmalı": "Arrival and departure must be within that working day and in the past",
  "Çıkış gelişten sonra olmalı": "Departure must be after arrival",
  "Bu gün için onay bekleyen bir düzeltme talebin var":
    "You already have a correction request awaiting approval for this day",
  "Düzeltme talebi bulunamadı": "Correction request not found",
  "Bu talebe karar verme yetkin yok": "You are not allowed to decide on this request",
  "Bu talebe zaten karar verilmiş": "This request has already been decided",
  "Talep bu sırada değişti; yeniden deneyin": "The request changed in the meantime; try again",
  "Talep zaten kapanmış": "The request is already closed",

  // İzin
  "İzin talebi bulunamadı": "Leave request not found",
  "İzin türü bulunamadı": "Leave type not found",
  "Bu izin türü {birim} kapsamıyla girilir": "This leave type is entered with the {birim} scope",
  "En fazla {gun} gün": "At most {gun} days",
  "Son gün ilk günden önce olamaz": "The last day cannot be before the first day",
  "Bu aralıkla çakışan bir izin talebi var": "A leave request overlaps this interval",
  "Bu gün tam çalışma günü değil": "This day is not a full working day",
  "Mesai saatleri yarım gün izne uygun değil": "The working hours do not allow a half-day leave",
  "Saatlik izin tek bir iş günü içinde olmalı": "Hourly leave must be within a single working day",
  "Seçilen günlerde çalışma beklenmiyor (hafta tatili ya da resmi tatil)": "No work is expected on the selected days (weekend or public holiday)",
  "Başlamış ya da geçmiş tarihli izin için gerekçe yazılmalı": "A reason is required for leave that has started or is in the past",
  "Başlamış izni yalnızca İK iptal edebilir": "Only HR can cancel leave that has started",
  "Bu izni iptal etme yetkin yok": "You are not allowed to cancel this leave",
  "Raporu yalnızca İK onaylar": "Only HR approves sick notes",
  "Bakiyeyi yalnızca İK düzeltebilir": "Only HR can adjust the balance",
  "Kendi bakiyeni düzeltemezsin": "You cannot adjust your own balance",
  "Başkasının izin bakiyesini yalnızca İK görür": "Only HR can see another person's leave balance",
  "İzin türlerini yalnızca İK yönetir": "Only HR manages leave types",
  "İmha tutanaklarını yalnızca İK görür": "Only HR can see destruction records",
  "Bu adla etkin bir izin türü var": "An active leave type with this name exists",

  // Tatil takvimi ve yönetim
  "Tatil takvimini yalnızca İK değiştirebilir": "Only HR can change the holiday calendar",
  "{tarih}: \"{ad}\" iki kez yazılmış": "{tarih}: \"{ad}\" is listed twice",
  "{tarih}: başlangıç saati yalnızca yarım gün tatilde verilir": "{tarih}: a start time is only given for a half-day holiday",
  "{tarih}: tarih {yil} yılında olmalı": "{tarih}: the date must be in {yil}",
  "Ofis bulunamadı: {kod}": "Office not found: {kod}",
  "Ofis müdürü bulunamadı: {kod}": "Office manager not found: {kod}",
  "Geçersiz saat dilimi: {deger}": "Invalid time zone: {deger}",
  "Öğle arası başlangıcı ve bitişi birlikte verilmeli": "The lunch break start and end must be given together",

  // Raporlar
  "Bordro çıktısını yalnızca İK ve muhasebe alır": "Only HR and accounting can export payroll",
  "Puantaj dosyalarını yalnızca İK ve muhasebe alır": "Only HR and accounting can export timesheet files",
  "Gelecek bir tarih sorgulanamaz": "A future date cannot be queried",
  "Kişi bulunamadı ya da bu aralıkta puantajı yok": "Employee not found or has no timesheet in this range",
  "Bu aralıkta puantajı olan kimse yok": "Nobody has a timesheet in this range",

  // Saha
  "Saha bildirimi bulunamadı": "Field report not found",
  "Açık ya da onaylı bir saha bildirimi bulunamadı": "No open or approved field report was found",
  "Bu aralıkla çakışan bir saha bildirimi var": "A field report overlaps this interval",
  "Bu aralıkla çakışan bir saha bildirimi var; önce o bildirime karar verilmeli": "A field report overlaps this interval; decide on that report first",
  "Başlamış ya da geçmiş saha günü için gerekçe yazılmalı": "A reason is required for a field day that has started or is in the past",
  "Gerçekleşen saatler gelecekte olamaz": "Actual times cannot be in the future",
  "Saha aralığı 24 saatten uzun olamaz": "A field interval cannot be longer than 24 hours",
  "Gerçekleşen saatler planlanan saha günüyle aynı iş gününde olmalı": "The actual hours must be on the same business day as the planned field day",
  "Gerçekleşen saatler planlanandan en fazla 3 saat önce başlayıp 3 saat sonra bitebilir":
    "The actual hours may start at most 3 hours before and end at most 3 hours after the planned hours",
  "Gerçekleşen saatler saha gününden sonra en fazla 7 gün içinde girilebilir": "The actual hours can be entered up to 7 days after the field day",
  "Başlangıç tarihi bitişten sonra olamaz": "The start date cannot be after the end date",
  "Bu raporu yalnızca yöneticiler alır": "Only managers can view this report",
  "API istemcilerini yalnızca genel müdür tanımlar": "Only the general manager can manage API clients",
  "Bu adla etkin bir istemci zaten var: {ad}": "An active client with this name already exists: {ad}",
  "API istemcisi bulunamadı": "API client not found",
  "Birim bulunamadı: {id}": "Unit not found: {id}",
  // Companies and invitations.
  "Kişisel alanın zaten var": "You already have a personal space",
  "En fazla {x} ekip ya da şirket kurabilirsin": "You can create at most {x} teams or companies",
  "Davet bulunamadı ya da süresi doldu": "The invitation was not found or has expired",
  "Davet bulunamadı": "Invitation not found",
  "Bu e-posta şirkette zaten kayıtlı": "This email is already registered in the company",
  "Bu e-posta şirkette zaten kayıtlı; yöneticine haber ver": "This email is already registered in the company; tell your manager",
  "Şirket bulunamadı": "Company not found",
  "Bu şirkette bilgisayar takibi yok": "There is no computer tracking in this company",
  "Sistem sağlığını yalnızca SyncHUB'ı işleten şirket görür": "Only the company running SyncHUB sees the system health",
  "Takip yalnızca bugün duraklatılabilir": "Tracking can only be paused today",
  "Davetleri görme yetkin yok": "You are not allowed to see the invitations",
  "Kişisel alana başkası davet edilemez; önce ekip ya da şirket kur": "Nobody can be invited to a personal space; create a team or company first",
  "Çok fazla bekleyen davet var; önce eskileri iptal et": "There are too many open invitations; cancel old ones first",
  "Bu şirkete kişiler davetle katılır; e-posta adresine davet gönder": "People join this company by invitation; send an invitation to their email",
  "E-posta değiştirilemez; kişi yeni EKYP hesabıyla davet edilmeli": "The email cannot be changed; invite the person with their new EKYP account",
  "Bu birim istemcinin birimleri arasında değil": "This unit is not one of the client's units",
  "Bu istemci bu rapor türünü alamaz": "This client cannot receive this report type",
  "Hedef adres geçerli bir URL değil": "The target address is not a valid URL",
  "Hedef adres kullanıcı adı ya da parola içeremez": "The target address cannot contain a user name or password",
  "Hedef adres https olmalı": "The target address must use https",
  "Hedef adres özel ağda olamaz": "The target address cannot be on a private network",
  "Kırılım yalnızca birimlere harcanan zaman raporunda verilir": "A breakdown can only be given for the time-by-unit report",
  "Bir istemcinin en fazla {n} etkin aboneliği olabilir": "A client can have at most {n} active subscriptions",
  "Abonelik bulunamadı": "Subscription not found",
  "API anahtarı gerekli": "An API key is required",
  "API anahtarı geçersiz ya da iptal edilmiş": "The API key is invalid or revoked",
  "Tarih aralığı en fazla {gun} gün olabilir": "The date range can be at most {gun} days",
  "Bu birim yönettiğiniz birimler arasında değil": "This unit is not one of the units you manage",
  "Bu bildirime karar verme yetkin yok": "You are not allowed to decide on this report",
  "Bu bildirime zaten karar verilmiş": "This report has already been decided",

  // Toplantılar
  "Toplantı bulunamadı": "Meeting not found",
  "Toplantı iptal edildi": "The meeting was cancelled",
  "Toplantı zaten iptal edildi": "The meeting is already cancelled",
  "Başlamış toplantı iptal edilemez": "A meeting that has started cannot be cancelled",
  "Toplantı başladı; yanıt değiştirilemez": "The meeting has started; the answer cannot be changed",
  "Geçmiş bir saate toplantı planlanamaz": "A meeting cannot be planned in the past",
  "Toplantı en fazla {gun} gün sonrasına planlanır": "A meeting can be planned at most {gun} days ahead",
  "En az bir katılımcı seç":
    "Select at least one participant",
  "Seçilenlerden biri artık aktif çalışan değil; listeyi yenileyip yeniden seç":
    "One of the selected people is no longer an active employee; refresh the list and select again",
  "Bu toplantı kimliği başka bir kayıtta kullanılmış": "This meeting ID is already used by another record",
  "Karar bekleyen öneri bulunamadı": "No suggestion awaiting a decision was found",

  // Ekler
  "Ek bulunamadı": "Attachment not found",
  "Ek deposu yapılandırılmamış": "Attachment storage is not configured",
  "Dosya yükleme şu an kullanılamıyor; sistem yöneticisine haber ver":
    "File upload is not available right now; tell your system administrator",
  "Ekin bağlanacağı kayıt bulunamadı": "The record for the attachment was not found",
  "Bu kayda ek yükleme yetkin yok": "You are not allowed to attach files to this record",
  "Desteklenmeyen dosya türü (JPG, PNG, HEIC, PDF, DOCX, XLSX)": "Unsupported file type (JPG, PNG, HEIC, PDF, DOCX, XLSX)",
  "Dosya 25 MB'tan büyük olamaz": "The file cannot be larger than 25 MB",
  "Dosya bulunamadı (`dosya` alanı)": "File not found (`dosya` field)",
  "Dosya çok parçalı (multipart/form-data) gönderilmeli": "The file must be sent as multipart/form-data",
  "Dosyada zararlı içerik bulundu; dosya karantinaya alındı": "Malicious content was found; the file was quarantined",
  "Virüs taraması şu an yapılamıyor; dosya biraz sonra yeniden yüklenebilir":
    "Virus scanning is unavailable right now; the file can be uploaded again shortly",
  "Ek karantinada; indirilemez": "The attachment is quarantined; it cannot be downloaded",
  "Ek yükleyen tarafından geri çekildi": "The attachment was withdrawn by the uploader",
  "Ek zaten geri çekilmiş ya da karantinada": "The attachment is already withdrawn or quarantined",
  "Ek zaten imha edildi": "The attachment has already been destroyed",
  "Eki yalnızca yükleyen geri çekebilir": "Only the uploader can withdraw the attachment",
  "Geri çekme süresi (24 saat) doldu": "The withdrawal period (24 hours) has passed",
  "Bu ek için zaten bir imha emri var": "A destruction order already exists for this attachment",
  "Kalıcı silme yalnızca İK onayıyla yapılır": "Permanent deletion requires HR approval",
  "Bu tür ek şu an yüklenemiyor (sunucu ayarı eksik); sistem yöneticisine bildirilmeli":
    "This kind of attachment cannot be uploaded right now (a server setting is missing); tell your system administrator",
  "Bu izin talebi bir rapor değil": "This leave request is not a sick note",
  "Sağlık raporu eki RAPOR türüyle yüklenir": "A sick note is uploaded with the RAPOR type",

  // Yönetim (/manage)
  "Bu kişi yetkinin kapsamında değil": "This person is outside the scope of your permission",
  "Personel numarası bu kişiyle uyuşmuyor": "The personnel number does not match this person",
  "Kendi şifreni Hesabım'dan değiştirirsin": "Change your own password under My account",
  "Ayrılmış personele şifre verilmez": "A former employee cannot be given a password",
  "Genel müdürün şifresi sıfırlanamaz": "The general manager's password cannot be reset",
  "Yöneticinin şifresini sıfırlayamazsın": "You cannot reset your manager's password",
  "Bu kişinin sende olmayan yetkisi var: {yetkiler}. Şifresini bu yetkileri kapsayan biri sıfırlar":
    "This person has permissions you do not hold: {yetkiler}. Someone who holds them must reset the password",
  "Kendi kaydında bu işlemi yapamazsın": "You cannot do this on your own record",
  "Genel müdürün kaydını yalnızca kendisi değiştirir": "Only the general manager can change their own record",
  "Mesai başlangıcı ve bitişi birlikte verilmeli": "Working hours start and end must be given together",
  "Kendi yetkilerini değiştiremezsin": "You cannot change your own permissions",
  "Ekibin sahibi zaten her yetkiye sahip": "The owner of the team already has every permission",
  "Pazarlamacı yönetici yapılamaz": "A marketer cannot be an administrator",
  "İlk şirket askıya alınamaz ve devredilemez": "The first company cannot be suspended or handed over",
  "Ekibin sahibi, etkin ve tam zamanlı bir üye olmalı": "The owner of the team must be an active, full-time member",
  "Bu ekip EKYP yönetimi tarafından askıya alındı": "This team has been suspended by the EKYP management",
  "Yöneticinin kaydını yalnızca ekibin sahibi ve diğer yöneticiler değiştirir": "Only the owner of the team and the other administrators change an administrator's record",
  "Yönetici her yetkiye sahiptir; önce yöneticiliğini kaldır": "An administrator has every permission; remove the administrator role first",
  "Yöneticileri yalnızca ekibin sahibi ve yöneticileri belirler": "Only the owner and the administrators of the team choose administrators",
  "Kendi yöneticiliğini değiştiremezsin": "You cannot change your own administrator role",
  "Kişisel alanda yönetici olmaz": "A personal space has no administrators",
  "Genel müdürün yetkileri değiştirilemez": "The general manager's permissions cannot be changed",
  "{yetki} yalnızca şirket genelinde verilir": "{yetki} can only be granted company-wide",
  "{yetki} yetkisini bu kapsamda veremezsin: yalnızca kendi sahip olduğun yetkiyi kendi kapsamında verebilirsin":
    "You cannot grant {yetki} in this scope: you can only grant permissions you hold, within your own scope",
  "Personel listesini görme yetkin yok": "You are not allowed to see the personnel list",
  "Denetim kaydını yalnızca genel müdür ve İK görür": "Only the general manager and HR can see the audit log",
  "Hafta Pazartesi günüyle verilmeli": "The week must be given by its Monday",
  "Bu hafta için fazla çalışma yok": "There is no overtime for this week",
  "Hafta bitmeden karar verilemez": "A decision cannot be made before the week ends",
  "Bu haftaya karar verme yetkin yok": "You are not allowed to decide on this week",
  "Onaylanan süre hesaplanan fazla çalışmadan çok olamaz": "The approved time cannot exceed the calculated overtime",
  "Kısmi onay için gerekçe yazılmalı": "A reason is required for partial approval",
  "Vardiyanın başlangıcı ve bitişi aynı olamaz": "A shift cannot start and end at the same time",
  "Vardiya 05:00'ten önce başlayamaz (iş günü 05:00'te başlar)": "A shift cannot start before 05:00 (the business day starts at 05:00)",
  "Gece yarısını geçen vardiya en geç 05:00'te bitmeli": "A shift past midnight must end by 05:00",
  "Vardiyaları görme yetkin yok": "You are not allowed to see shifts",
  "Vardiya şablonlarını yalnızca mesai düzenleme yetkisi olan yönetir": "Only users who can edit working hours manage shift templates",
  "Bu adla bir vardiya şablonu var": "A shift template with this name already exists",
  "Vardiya şablonu bulunamadı": "Shift template not found",
  "Bu şablon yetki kapsamın dışındaki birimlerde de kullanılıyor; saatlerini şirket genelinde mesai düzenleme yetkisi olan değiştirir":
    "This template is also used in units outside your scope; only users who can edit working hours company-wide can change its hours",
  "{kisi}: vardiyasını değiştirme yetkin yok": "{kisi}: you are not allowed to change this person's shifts",
  "Pasif vardiya şablonu atanamaz": "An inactive shift template cannot be assigned",
  "Birim bulunamadı": "Unit not found",
  "Çalışan doğrudan şirkete bağlanamaz; bir departman ya da ekip seçilmeli": "An employee cannot belong directly to the company; choose a department or team",
  "Bu birime personel ekleme yetkin yok": "You are not allowed to add personnel to this unit",
  "Bu e-posta adresiyle kayıtlı bir personel var": "An employee with this email address already exists",
  "Ayrılmış personelin kartı değiştirilemez": "A former employee's card cannot be changed",
  "Çalışan doğrudan şirkete bağlanamaz": "An employee cannot belong directly to the company",
  "Yeni birim yetkinin kapsamında değil": "The new unit is outside the scope of your permission",
  "Bu e-posta adresiyle kayıtlı başka bir personel var": "Another employee with this email address already exists",
  // Serbest uzman (SynergyHub, 0047_calisma_turu.sql)
  "Bu hesap masaüstü uygulamasını kullanmaz": "This account does not use the desktop app",
  "Serbest uzmanlar SyncHUB masaüstü uygulamasını kullanmaz; çalışmalarını web panelinden bildirir":
    "Freelance specialists do not use the SyncHUB desktop app; they report their work in the web panel",
  "Serbest uzmanlar izin talebi girmez; çalışmadığın günleri Pod Liderine bildirmen yeterli":
    "Freelance specialists do not request leave; just tell your Pod Lead which days you will not work",
  "Serbest uzmanın mesaisi olmaz: çalışma saati zorunluluğu gizli işçilik sayılır":
    "A freelance specialist has no working hours: mandatory hours would make them a disguised employee",
  "Serbest uzmana mola hakkı tanımlanmaz": "A freelance specialist has no break allowance",
  "Serbest uzmanın mesaisi olmaz": "A freelance specialist has no working hours",
  "Bu kişinin kayıtlı {n} cihazı var: serbest uzman ve pazarlamacı masaüstü uygulamasını kullanmaz. Önce Sistem → Cihazlar'dan cihazı silin.":
    "This person has {n} registered devices: freelance specialists and marketers do not use the desktop app. First delete the device under System → Devices.",
  "Serbest uzmana ve pazarlamacıya vardiya atanmaz: {kisiler}": "Shifts cannot be assigned to freelance specialists or marketers: {kisiler}",
  // Takdir kupaları (0048_takdir.sql)
  "Kendine kupa veremezsin": "You cannot give yourself a cup",
  "Ayrılmış bir çalışana kupa verilmez": "Cups cannot be given to a former employee",
  "Bu haftaki {n} jetonunu harcadın; pazartesi yenilenir": "You have used this week's {n} tokens; they renew on Monday",
  "Bir kişiye haftada en fazla {n} kupa verilir": "You can give one person at most {n} cups a week",
  "Kupayı yalnızca İK gizler": "Only HR can hide a cup",
  "Bu kupa zaten gizlendi": "This cup is already hidden",
  "Kupa bulunamadı": "Cup not found",
  "Soru bulunamadı": "Question not found",
  "Yanıt bulunamadı": "Answer not found",
  "Bu soru gizlendi; yanıtlanamaz": "This question was hidden and can't be answered",
  "Merak sorusunda yanıt seçilmez": "No answer is chosen on a Curiosity Question",
  "Yanıtı yalnızca soruyu soran seçer": "Only the person who asked can choose an answer",
  "Bu soruda yanıt zaten seçildi": "An answer has already been chosen for this question",
  "Kendi yanıtını seçemezsin": "You can't choose your own answer",
  "Merak sorusunu yalnızca İK yayımlar": "Only HR can publish the Curiosity Question",
  "Hafta bir pazartesi olmalı": "The week must start on a Monday",
  "Geçmiş bir haftaya Merak sorusu yayımlanmaz": "A Curiosity Question can't be published for a past week",
  "O haftanın Merak sorusu zaten var": "That week already has a Curiosity Question",
  "Soruyu ve yanıtı yalnızca İK gizler": "Only HR can hide questions and answers",
  "Bu soru zaten gizlendi": "This question is already hidden",
  "Bu yanıt zaten gizlendi": "This answer is already hidden",
  // Story point, iş beyanı ve Açık Görev Pazarı (0050_is_beyani.sql)
  "Kartın story point'ini atanan kişi belirlemez": "The assignee cannot set the card's story points",
  "Kartın sabit ücretini atanan kişi belirlemez": "The assignee cannot set the card's fixed price",
  // Dış pazarlamacı (0056_pazarlama.sql)
  "Pazarlamacı hesabı yalnızca kendi satış alanına, hakedişine ve hesabına girer":
    "A marketer account can only open its own sales area, earnings and account",
  "Pazarlamacılar SyncHUB masaüstü uygulamasını kullanmaz; satışlarını web panelinden bildirir":
    "Marketers do not use the SyncHUB desktop app; they report their sales in the web panel",
  "Pazarlamacının mesaisi olmaz: şirket dışından, kendi saatinde çalışır": "A marketer has no working hours: they work externally, on their own time",
  "Pazarlamacıya mola hakkı tanımlanmaz": "A marketer has no break allowance",
  "Pazarlamacıya görev kartı atanmaz: önce kişinin açık kartlarını kapat ya da başkasına ata":
    "Task cards cannot be assigned to a marketer: first close the person's open cards or assign them to someone else",
  "Kişinin taslakta ya da onay bekleyen iş beyanı var: önce sonuçlansın": "The person has draft or pending work declarations: settle them first",
  "Pazarlamacıya görev kartı atanmaz": "Task cards cannot be assigned to a marketer",
  "Pazarlamacıya kupa verilmez": "Cups cannot be given to a marketer",
  "Pazarlamayı yalnızca PAZARLAMA yetkisi olan yönetir": "Only people with the MARKETING permission manage marketing",
  "Bu alan pazarlamacılar içindir": "This area is for marketers",
  "Katalogda bu adla bir iş var": "The catalog already has a job with this name",
  "İş bulunamadı": "Job not found",
  "Pazarlamacı bulunamadı": "Marketer not found",
  "Pasif bir iş pazarlamacıya eşlenmez": "An inactive job cannot be assigned to a marketer",
  "Pazarlamacının saatlik ücreti olmaz; komisyon alır": "A marketer has no hourly rate; they earn commission",
  "Müşteri bulunamadı": "Customer not found",
  "Satış bulunamadı": "Sale not found",
  "Bu müşteriyi zaten kaydettin": "You have already registered this customer",
  "Bu müşteri başka bir pazarlamacının 90 günlük korumasında": "This customer is under another marketer's 90-day protection",
  "Bu müşterinin koruması sona erdi ve başka bir pazarlamacıya geçti": "This customer's protection expired and passed to another marketer",
  "Bu işi satmak için eşlenmemişsin": "You are not assigned to sell this offering",
  "Pasif bir işe satış bildirilmez": "A sale cannot be reported for an inactive offering",
  "Satış zaten sonuçlandı": "The sale has already been decided",
  "Yalnızca onaylanmış satış iptal edilir": "Only an approved sale can be cancelled",
  "Ünvan harf ya da rakam içermeli": "The company name must contain letters or digits",
  "Vergi numarası 5–20 harf ve rakamdan oluşmalı": "The tax number must be 5–20 letters and digits",
  "Alan adı anlaşılmadı (ör. ornek.com.tr)": "Domain not understood (e.g. example.com)",
  "Satışları PAZARLAMA yetkisi olan ve satışın bağlandığı birimde görev atayan görür": "Sales are visible to holders of MARKETING permission and to task assigners in the unit the sale is assigned to",
  "Satış kararını yalnızca PAZARLAMA yetkisi olan verir": "Only a holder of MARKETING permission decides on sales",
  "Satışa zaten bir görev kartı bağlı": "A task card is already linked to this sale",
  "Yalnızca onaylanmış satışa görev kartı bağlanır": "A task card can only be linked to an approved sale",
  "Bu satışa görev kartı bağlama yetkin yok": "You are not allowed to link a task card to this sale",
  "Tahsilatı yalnızca muhasebe girer": "Only accounting records collections",
  "Yalnızca onaylanmış satışa tahsilat girilir": "Collections can only be recorded for an approved sale",
  "Tahsilatlar toplamı satış bedelini aşamaz": "Total collections cannot exceed the sale amount",
  "Tahsil tarihi ileri bir gün olamaz": "The collection date cannot be in the future",
  "Tahsilat bulunamadı": "Collection not found",
  "Hakedişte ödenen tahsilat silinmez": "A collection paid in an earnings run cannot be deleted",
  "Tahsilatı olan satış iptal edilmez": "A sale with collections cannot be cancelled",
  "İlan bulunamadı": "Listing not found",
  "Pasif bir işe ilan açılmaz": "A listing cannot be opened for an inactive offering",
  "Son tarih geçmiş olamaz": "The deadline cannot be in the past",
  "İlan başka bir pazarlamacıda ya da kapalı": "The listing is claimed by another marketer or closed",
  "İlanın son tarihi geçti": "The listing's deadline has passed",
  "Pasif bir işin ilanı üstlenilmez": "A listing for an inactive offering cannot be claimed",
  "Bu ilan sende değil": "You have not claimed this listing",
  "İlana bağlı onay bekleyen satış var": "A sale linked to this listing is awaiting approval",
  "Satılan ilan kapatılmaz": "A sold listing cannot be closed",
  "İlan zaten kapalı": "The listing is already closed",
  "İlan başka bir iş için": "The listing is for another offering",
  "İlan başka bir müşteri için": "The listing is for another customer",
  "Sabit ücret yalnızca serbest uzmanın kartına konur": "A fixed price can only be set on a freelancer's card",
  "Sabit ücret yalnızca serbest uzmanın kartına konur; başkasına atamadan önce ücreti kaldır":
    "A fixed price can only be set on a freelancer's card; remove the price before assigning it to someone else",
  "Kartta onay bekleyen ya da onaylanan beyan var: sabit ücret iş başlamadan anlaşılır, artık değişmez":
    "The card has a pending or approved declaration: the fixed price is agreed before work starts and can no longer change",
  "Açık Görev kartının ücreti ilandaki ödüldür; karta sabit ücret konmaz": "An Open Task card is paid by the listing's reward; it cannot have a fixed price",
  "Açık Görev kartı başkasına atanmaz; üstlenen vazgeçince ilan yeniden açılır":
    "An open task card cannot be reassigned; the listing reopens when the claimant releases it",
  "Açık Görev kartının story point'i ilandan gelir; değişmez": "An open task card's story points come from the listing and cannot change",
  "Teslimi onaylanan kartın story point'i değişmez": "Story points cannot change once the card's delivery is approved",
  "Serbest uzmanın ve Açık Görevin kartı, teslimi onaylanınca tamamlanır":
    "A freelancer's card and an Open Task card are completed when their delivery is approved",
  "Bu Açık Görev artık senin değil; teslim edilemez": "This open task is no longer yours; it cannot be delivered",
  "Serbest uzman teslimi İş beyanım ekranından, fikri mülkiyet devri onayıyla bildirir":
    "Freelancers report delivery from the work declaration screen, with the IP transfer confirmation",
  "Bu işin teslimi onaylandı": "This task's delivery has been approved",
  "Teslimi onaylanan iş geri alınamaz": "A task whose delivery was approved cannot be undone",
  "Yalnızca işi üstlenen teslim eder": "Only the person who claimed the task can deliver it",
  "İş beyanı serbest uzmanlar içindir; tam zamanlı çalışmanın süresi ajandan gelir":
    "Work declarations are for freelance specialists; full-time work time comes from the desktop app",
  "Beyan bu haftaya ya da önceki dört haftaya yazılır": "Declarations can be written for this week or the previous four weeks",
  "Beyan yalnızca sana atanmış bir karta yazılır": "You can only declare work on a card assigned to you",
  "İptal edilen karta beyan yazılmaz": "Work cannot be declared on a cancelled card",
  "Bu kartın teslimi onaylandı; yeni beyan yazılmaz": "This card's delivery is approved; no new declarations can be written",
  "Teslim için fikri mülkiyet devrini onaylamalısın": "You must accept the intellectual property assignment to deliver",
  "Bu kartın bu haftaki beyanı onaylandı; değişmez": "This card's declaration for this week is approved and cannot change",
  "Beyan bulunamadı": "Declaration not found",
  "Başarı ödüllerinin listesini yalnızca İK ve muhasebe görür": "Only HR and accounting can see the list of achievement awards",
  "Hakedişi ve ödeme profillerini yalnızca muhasebe yönetir": "Only accounting manages earnings and payment profiles",
  "Hakedişleri yalnızca muhasebe ve İK görür": "Only accounting and HR can see earnings",
  "Kendi ödeme profilini düzenleyemezsin": "You cannot edit your own payment profile",
  "Saatlik ücret ve belge türü serbest uzman içindir; tam zamanlının ödemesi bordrodan":
    "Hourly rate and document type are for freelancers; full-time pay goes through payroll",
  "Belge türü ülkeye uygun değil": "The document type does not match the country",
  "Ay bitmeden hakediş kesinleşmez": "Earnings cannot be finalized before the month ends",
  "Bu ay ya da sonraki bir ay kesinleşti; hakediş aylar sırasıyla kesinleşir":
    "This month or a later one is already finalized; earnings are finalized month by month",
  "Bu işin onay bekleyen saat beyanı var: önce yayımlayan karar vermeli ya da üstlenen beyanı geri çekmeli":
    "This task has an hours declaration awaiting approval: the publisher must decide first, or the person who took it must withdraw it",
  "Kendi yayımladığın işi üstlenemezsin": "You cannot claim a task you published",
  "Hakediş aylar sırasıyla kesinleşir; önce aradaki ayı kesinleştir": "Earnings are finalized month by month; finalize the month in between first",
  "Başarı Puanı ayı henüz kesinleşmedi; ayın son günü herkes için kapanınca kesinleşir":
    "The achievement points month is not final yet; it is finalized once the last day has closed for everyone",
  "Bu ayın hakedişi kesinleşmedi": "Earnings for this month are not finalized",
  "Eşleşme bulunamadı": "Match not found",
  "Bu eşleşmenin süresi geçti; görüşme eşleşme haftası ve sonraki hafta içinde işaretlenir":
    "This match has expired; a chat can be marked during the match week and the following week",
  "Kahve Ruleti istatistiklerini yalnızca İK görür": "Only HR can see Coffee Roulette statistics",
  "Demo Day sahnesini ve bağlantılarını yalnızca İK yönetir": "Only HR manages the Demo Day stage and links",
  "Demo Day oturumu başladı; aday gösterme kapandı": "The Demo Day session has started; nominations are closed",
  "Demo Day oturumu başladı; sahne kilitlendi": "The Demo Day session has started; the stage is locked",
  "Bu hafta en fazla 3 iş aday gösterebilirsin": "You can nominate at most 3 works this week",
  "Aday bulunamadı": "Nomination not found",
  "Adayı yalnızca gösteren, işin sahibi ya da İK geri çeker": "Only the nominator, the work's owner or HR can withdraw a nomination",
  "Oylama açık değil; Demo Day oturumu başlayınca açılır, hafta sonunda kapanır":
    "Voting is not open; it opens when the Demo Day session starts and closes at the end of the week",
  "Sahnedeki iş bulunamadı": "No work on stage with that id",
  "Kendi işine oy veremezsin": "You cannot vote for your own work",
  "https:// ile başlayan bir bağlantı": "A link starting with https://",
  "Teşekkür notunu geçen haftanın en iyisi yazar": "The thank-you note is written by last week's MVP",
  "Onaylanan beyan silinmez": "An approved declaration cannot be deleted",
  "Gelecek hafta gönderilmez": "A future week cannot be submitted",
  "Gönderilecek taslak beyan yok": "There are no draft declarations to submit",
  "Beyanını onaylayacak Pod Liderin yok; İK'dan seni bir pod'a (birime) bağlamasını iste":
    "You have no Pod Lead to approve your declaration; ask HR to add you to a pod (unit)",
  "Bu kartın teslimi zaten onay bekliyor ya da onaylandı": "This card's delivery is already awaiting approval or approved",
  "Kendi beyanına karar veremezsin": "You cannot decide on your own declaration",
  "Bu beyana Pod Lideri karar verir: Açık Görev kartında ilanı yayımlayan, diğerlerinde yönetici zinciri":
    "The Pod Lead decides on this declaration: the publisher for an open task card, otherwise the management chain",
  "Beyan onay beklemiyor": "This declaration is not awaiting approval",
  "Açık görevi yalnızca Pod Liderleri yayımlar": "Only Pod Leads can publish open tasks",
  "Son tarih geçmiş bir gün olamaz": "The deadline cannot be in the past",
  "Bu ilan kimliği başka bir kayıtta kullanılmış": "This listing ID is used by another record",
  "Açık görevi şirket çalışanları ve serbest uzmanlar üstlenir": "Open tasks can be claimed by employees and freelance specialists",
  "İlan iptal edildi": "The listing was cancelled",
  "Bu işi zaten üstlendin": "You have already claimed this task",
  "Bu işi başka biri üstlendi": "Someone else has claimed this task",
  "Yalnızca işi üstlenen vazgeçebilir": "Only the claimant can release the task",
  "Teslimi beyan edilen işten vazgeçilmez": "A task whose delivery has been declared cannot be released",
  "İlanı yalnızca yayımlayan iptal eder": "Only the publisher can cancel the listing",
  "İlan zaten iptal edildi": "The listing is already cancelled",
  "Teslimi beyan edilen ilan iptal edilmez; önce beyana karar ver": "A listing with a declared delivery cannot be cancelled; decide on the declaration first",
  "Bu kişi zaten ayrılmış": "This person has already left",
  "Ayrılış tarihi en fazla bir yıl sonrası olabilir": "The leaving date can be at most one year ahead",
  "Planlanmış bir ayrılış yok": "There is no planned leaving date",
  "Ayrılışı planlanmış kişi yönetici yapılamaz": "A person with a planned leaving date cannot be made a manager",
  "Kendini birim yöneticisi yapamazsın; bunu genel müdür yapar": "You cannot make yourself a unit manager; the general manager does this",
  "Ayrılış tarihi işe giriş tarihinden önce olamaz": "The leaving date cannot be before the start date",
  "Önce yöneticisi olduğu birimlere yeni yönetici atanmalı: {birimler}": "First assign a new manager to the units this person manages: {birimler}",
  "Organizasyonu görme yetkin yok": "You are not allowed to see the organization",
  "Yönetici aktif bir çalışan olmalı": "The manager must be an active employee",
  "Üst birim bulunamadı": "Parent unit not found",
  "Bu birimin altına birim açma yetkin yok": "You are not allowed to create units under this unit",
  "Bu birimi değiştirme yetkin yok": "You are not allowed to change this unit",
  "Şirket birimi başka bir birimin altına taşınamaz": "The company unit cannot be moved under another unit",
  "Birimi bu üst birime taşıma yetkin yok": "You are not allowed to move the unit under this parent",
  "Şirketin yöneticisini yalnızca genel müdür devreder": "Only the general manager can hand over the company",
  "Bu birimin yöneticisini değiştirme yetkin yok": "You are not allowed to change this unit's manager",
  "Bu birimin mola kurallarını değiştirme yetkin yok": "You are not allowed to change this unit's break rules",
  "Birim kendi alt biriminin altına taşınamaz": "A unit cannot be moved under its own subunit",
  "Öğle arasını şirket genelinde MOLA_DUZENLE yetkisi olan değiştirir": "Changing the lunch break requires company-wide MOLA_DUZENLE",
  "Ofis bulunamadı": "Office not found",
  "Yetki yönetimi için YETKI_VER gerekir": "Managing permissions requires YETKI_VER",
  "Aktif çalışan bulunamadı": "Active employee not found",
  "Şablon bulunamadı": "Template not found",
  "Atama bulunamadı": "Assignment not found",
  "Şablonları şirket genelinde YETKI_VER yetkisi olan yönetir": "Templates are managed by holders of company-wide YETKI_VER",
  "{yetki} yetkisine şirket genelinde sahip değilsin": "You do not hold {yetki} company-wide",
  "Bu adla bir şablon var": "A template with this name already exists",
};

type Kalip = { re: RegExp; adlar: string[]; en: string };
const YER = /\{(\w+)\}/g;
const kaliplar: Kalip[] = Object.entries(EN)
  .filter(([tr]) => /\{\w+\}/.test(tr))
  .map(([tr, en]) => {
    const adlar = [...tr.matchAll(YER)].map((m) => m[1]!);
    const govde = tr.split(/\{\w+\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(.+?)");
    return { re: new RegExp(`^${govde}$`, "s"), adlar, en };
  });

/** Türkçe hata metnini seçili dile çevirir; sözlükte yoksa olduğu gibi döner. */
export function cevirHata(metin: string, dil: Preferences["dil"]): string {
  if (dil !== "en") return metin;
  const tam = EN[metin];
  if (tam !== undefined) return tam;
  for (const k of kaliplar) {
    const m = k.re.exec(metin);
    if (!m) continue;
    const deger = Object.fromEntries(k.adlar.map((ad, i) => [ad, m[i + 1]!]));
    return k.en.replace(YER, (_, ad: string) => deger[ad] ?? `{${ad}}`);
  }
  return metin;
}

/** Accept-Language'tan dil: başlık yoksa ya da Türkçeyse Türkçe, başka bir dilse İngilizce
 *  (ülke varsayılanlarındaki gibi: Türkçe dışındaki diller için İngilizce). */
export function dilBasligi(baslik: string | undefined): Preferences["dil"] {
  const ilk = baslik?.split(",")[0]?.trim().toLowerCase() ?? "";
  return ilk === "" || ilk === "*" || ilk.startsWith("tr") ? "tr" : "en";
}
