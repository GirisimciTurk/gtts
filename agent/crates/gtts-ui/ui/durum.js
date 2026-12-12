// SyncHUB uygulama penceresi: Bugün · Geçmiş · Toplantılar · İzinler · Ayarlar. Tepsi simgesine tıklayınca açılır.
// Metinler Türkçe yazılır ve t() ile seçili dile çevrilir (ceviri.js).
import {
  api, pencereVerisi, saatMetni, sure, tarihMetni, gunMetni, sonuc, el, ham, yerelAn, bugunYerel, kapat, escIslemi, isDuzenle,
  hataMetni, ulasilamadi, kayitBekleniyor,
  t, tercih, tercihHazir, tercihKaydet, tercihleriYenile, saatBicimi, paraMetni, sayiMetni, haftaGunleri, ayMetni, kisaTarihMetni,
} from "./ortak.js";
const { invoke } = window.__TAURI__.core;
const $ = (id) => document.getElementById(id);

// Pencere verisi (tepsi verir): { toplanti: true } toplantı açıksa; { sekme } açılacak sekme.
const veri = (await pencereVerisi()) ?? {};
if (veri.kayit_bekliyor) kayitBekleniyor();
// Sunucudaki tercihler ve sabit metinlerin çevirisi ortak.js açılışında yapılır.
const tercihYaniti = tercihHazir;
if (veri.toplanti) {
  $("toplanti-metni").textContent = t("Toplantıdan çıktım");
  $("toplanti-dugme").classList.add("etkin");
}

// Kısayollar tepsiye "ne açılsın" diye döner; pencereyi tepsi açar, bu pencere kapanır.
for (const b of document.querySelectorAll("[data-ac]")) b.addEventListener("click", () => sonuc({ ac: b.dataset.ac }));
// "Web hesabım": sunucuda adres tanımlıysa görünür; tepsi adresi yine sunucudan alıp tarayıcıda açar.
const hesapYaniti = api("GET", "/agent/account");
hesapYaniti.then((r) => {
  if (r.durum === 200 && typeof r.govde?.web_panel === "string") $("web-hesap").hidden = false;
});
// Esc: açıksa önce bildirim ya da durum paneli kapanır, sonra pencere.
escIslemi(() => (!canPaneli.hidden ? canAc(false) : !$("kontrol-paneli").hidden ? kontrolAc(false) : kapat()));

const GUN = {
  RAPORLU: "Raporlu", TATIL: "Resmi tatil", IZIN: "İzinli", YARIM_GUN_TATIL: "Yarım gün tatil",
  YARIM_GUN_IZIN: "Yarım gün izin", SAATLIK_IZIN: "Saatlik izin", SAHA: "Saha günü", HAFTA_TATILI: "Hafta tatili",
};
const KISA = { RAPORLU: "Rapor", TATIL: "Tatil", IZIN: "İzin", YARIM_GUN_TATIL: "½ tatil", YARIM_GUN_IZIN: "½ izin", SAHA: "Saha" };
const IZIN_GIBI = new Set(["RAPORLU", "TATIL", "IZIN", "YARIM_GUN_TATIL", "YARIM_GUN_IZIN"]);
const bugun = bugunYerel();

const hata = hataMetni;

/**
 * Alttaki durum satırı: son hatanın metni ya da boş. Sunucuya ulaşılamayınca eldeki veri ekranda kalır
 * (silinmez, "toplantı yok" gibi yanlış bir şey yazılmaz); satır bunu sarı bir notla söyler.
 */
function durumYaz(r, varsayilan) {
  $("hata").classList.toggle("cevrimdisi", !!r && ulasilamadi(r));
  $("hata").textContent = r ? hata(r, varsayilan) : "";
}

// ───────────── Sekmeler ─────────────

const yukleyiciler = {
  bugun: yenileBugun, gecmis: yukleGecmis, toplantilar: yukleToplantilar, izinler: yukleIzinler,
  onaylar: () => yukleOnaylar(true), ekip: yukleEkip, takdir: yukleTakdir, ayarlar: yukleAyarlar,
};
let etkin = "bugun";
function sekmeAc(ad) {
  etkin = ad;
  for (const b of document.querySelectorAll("[data-sekme]")) b.setAttribute("aria-selected", String(b.dataset.sekme === ad));
  for (const s of document.querySelectorAll(".sekme")) s.hidden = s.id !== ad;
  yukleyiciler[ad]();
}
for (const b of document.querySelectorAll("[data-sekme]")) b.addEventListener("click", () => sekmeAc(b.dataset.sekme));

// ───────────── Bugün ─────────────

/**
 * Üstteki kayıt durumu (ajanın tepsiye verdiği durum). Yeni ajan oturum bitişini (`giris`), sunucunun
 * reddini (`sorun`), bekleyen kayıt sayısını ve saat sapmasını da verir; eski ajanda bu alanlar yoktur.
 */
/** Ajanın `sorun` metninin başlığı (`sorun_turu`; eski ajanda yok → sunucu reddi). */
const sorunBasligi = (s) => ({ OTURUM: "Yeniden giriş gerekiyor", HESAP: "Yanlış hesapla giriş yapıldı" })[s.sorun_turu] ?? "Sunucu kayıtları kabul etmiyor";

function kayitDurumu(s) {
  const k = $("kayit");
  const yaz = (metin, sinif = null, aciklama = "") => {
    k.className = sinif ? `kayit ${sinif}` : "kayit";
    k.title = aciklama;
    $("kayit-metni").textContent = metin;
  };
  // Bilgisayar henüz kaydedilmedi: servis kayıt bitene kadar pencereye bağlanmaz; bu bir arıza değil.
  if (!s && veri.kayit_bekliyor) {
    return yaz(t("Giriş bekleniyor"), "cevrimdisi", t("Bu bilgisayar henüz kaydedilmedi. Tarayıcıda açılan SyncHUB sayfasından şirket e-postan ve şifrenle giriş yap; sayfa açılmadıysa saatin yanındaki SyncHUB simgesine sağ tıklayıp \"Bu bilgisayarı kaydet\"i seç."));
  }
  if (!s) return yaz(t("SyncHUB servisi çalışmıyor"), null, t("SyncHUB servisine ulaşılamadı; bilgisayarı yeniden başlatmayı dene, sürerse sistem yöneticisine haber ver."));
  if (s.hesap_kapali) return yaz(t("Bu hesapta SyncHUB kapalı"), "cevrimdisi", t("Saatin yanındaki SyncHUB simgesine sağ tıklayıp \"Bu hesapta SyncHUB'ı aç\"ı seç."));
  const bekleyen = Number(s.bekleyen) || 0;
  const birikiyor = bekleyen ? t("{n} kayıt bilgisayarında bekliyor.", { n: bekleyen }) : t("Kayıtların bilgisayarında bekliyor.");
  if (s.giris) return yaz(t("Yeniden giriş gerekiyor"), "cevrimdisi", `${t("SyncHUB oturumun sona erdi; saatin yanındaki SyncHUB simgesinden yeniden giriş yap.")} ${birikiyor}`);
  if (s.sorun) return yaz(t(sorunBasligi(s)), "cevrimdisi", `${t(s.sorun)} ${birikiyor}`);
  // Giriş ve sorun önce: kayıt o yüzden durmuş olabilir. Mesai dışında kayıt yapılmaması olağandır.
  if (!s.toplaniyor) {
    return yaz(t("Kayıt yapılmıyor"), null, t("Kayıt yalnızca mesai saatlerinde yapılır; şimdi başlatmak için Güne başla'ya bas."));
  }
  if (!s.sunucuya_bagli) return yaz(t("Çevrimdışı — kayıtlar bilgisayarında bekliyor"), "cevrimdisi", birikiyor);
  if (s.saat_farki_sn) {
    const n = Math.max(1, Math.round(Math.abs(s.saat_farki_sn) / 60));
    return yaz(t("Bilgisayar saati yanlış"), "cevrimdisi", s.saat_farki_sn > 0
      ? t("Bilgisayarının saati sunucudan {n} dk ileride; saat ayarını kontrol et.", { n })
      : t("Bilgisayarının saati sunucudan {n} dk geride; saat ayarını kontrol et.", { n }));
  }
  yaz(t("Kayıt yapılıyor"), "acik");
}

// ───────────── Durum kontrolü ─────────────

/**
 * Kayıt durumuna tıklayınca açılan denetimler: her satır { ad, durum (iyi|uyari|hata|bilgi), metin, oneri?, ac? }.
 * `ac` tepsiye dönen kısayoldur (ör. yeniden giriş). Ajan durumu yoksa yalnızca servis satırı anlamlıdır.
 */
function kontroller(s, kayitBekliyor, surum) {
  const k = [];
  const ekle = (ad, durum, metin, oneri = "", ac = null) => k.push({ ad, durum, metin, oneri, ac });
  if (!s) {
    if (kayitBekliyor) {
      ekle("SyncHUB servisi", "uyari", "Bu bilgisayar henüz kaydedilmedi",
        "Tarayıcıda açılan SyncHUB sayfasından şirket e-postan ve şifrenle giriş yap; sayfa açılmadıysa saatin yanındaki SyncHUB simgesine sağ tıklayıp \"Bu bilgisayarı kaydet\"i seç.");
    } else {
      ekle("SyncHUB servisi", "hata", "SyncHUB servisine ulaşılamadı", "Bilgisayarı yeniden başlat; sürerse sistem yöneticisine haber ver.");
    }
  } else {
    ekle("SyncHUB servisi", "iyi", "Çalışıyor");
    if (s.hesap_kapali) {
      ekle("Giriş", "uyari", "Bu işletim sistemi hesabında SyncHUB kapalı", "Bu hesapta da çalışıyorsan SyncHUB'ı aç.", { ac: "hesap-ac", etiket: "Bu hesapta SyncHUB'ı aç" });
    } else if (s.giris) {
      ekle("Giriş", "hata", "Oturum sona erdi", "Kayıtların bilgisayarında birikiyor; yeniden giriş yapınca gönderilir.", { ac: "giris", etiket: "Yeniden giriş yap" });
    } else {
      ekle("Giriş", "iyi", "Giriş yapılmış");
    }
    if (s.sorun) ekle(s.sorun_turu === "SUNUCU" || !s.sorun_turu ? "Sunucu bağlantısı" : "Giriş", "hata", sorunBasligi(s), s.sorun);
    else if (!s.sunucuya_bagli) ekle("Sunucu bağlantısı", "uyari", "Sunucuya ulaşılamıyor", "İnternet bağlantını kontrol et; sorun sunucudaysa kendiliğinden düzelir. Kayıtların bilgisayarında bekler, bağlantı gelince gönderilir.");
    else ekle("Sunucu bağlantısı", "iyi", "Bağlı");
    if (s.toplaniyor) ekle("Kayıt", "iyi", "Kayıt yapılıyor");
    else ekle("Kayıt", "bilgi", "Kayıt yapılmıyor (mesai dışı)", "Kayıt mesai saatlerinde (mesaiden 1 saat önce – 2 saat sonrasına kadar) ya da \"Güne başla\" dedikten sonra yapılır.", { ac: "basla", etiket: "Güne başla" });
    const n = Number(s.bekleyen) || 0;
    if (!n) ekle("Bekleyen kayıtlar", "iyi", "Hepsi gönderildi");
    else if (s.sunucuya_bagli && !s.sorun && !s.giris) ekle("Bekleyen kayıtlar", "bilgi", t("{n} kayıt gönderiliyor", { n }));
    else ekle("Bekleyen kayıtlar", "uyari", t("{n} kayıt bilgisayarında bekliyor", { n }), "Kayıtlar kaybolmaz; bilgisayarı kapatsan da saklanır, bağlantı gelince gönderilir.");
    if (s.saat_farki_sn) {
      const dk = Math.max(1, Math.round(Math.abs(s.saat_farki_sn) / 60));
      ekle("Bilgisayar saati", "hata", s.saat_farki_sn > 0 ? t("Sunucudan {n} dk ileride", { n: dk }) : t("Sunucudan {n} dk geride", { n: dk }),
        "Tarih ve saat ayarlarında \"Saati otomatik ayarla\"yı aç.");
    } else {
      ekle("Bilgisayar saati", "iyi", "Doğru");
    }
  }
  if (s?.guncelleme) {
    ekle("SyncHUB sürümü", "uyari", t("Yeni sürüm hazır: {v}", { v: s.guncelleme }),
      "Bilgisayarın başında değilken kendiliğinden kurulur. Şimdi kurarsan SyncHUB pencereleri birkaç dakikalığına kapanır.",
      { ac: "guncelle", etiket: "Şimdi güncelle" });
  } else if (surum) {
    ekle("SyncHUB sürümü", "bilgi", surum);
  }
  return k;
}

const kontrolPaneli = $("kontrol-paneli");
let sonAjanDurumu = null;
let surum = null;

function kontrolCiz() {
  $("kontrol-liste").replaceChildren(...kontroller(sonAjanDurumu, veri.kayit_bekliyor, surum).map((k) =>
    el("li", { class: `k-${k.durum}` },
      el("span", { class: "isaret", "aria-hidden": "true" }),
      el("span", { class: "k-baslik" }, el("strong", {}, t(k.ad)), el("span", {}, t(k.metin))),
      k.oneri ? el("span", { class: "k-oneri" }, t(k.oneri)) : null,
      k.ac ? el("button", { type: "button", class: "kucuk", onclick: () => sonuc({ ac: k.ac.ac }) }, t(k.ac.etiket)) : null,
    )));
}
async function kontrolAc(ac) {
  kontrolPaneli.hidden = !ac;
  $("kayit").setAttribute("aria-expanded", String(ac));
  if (!ac) return;
  if (!canPaneli.hidden) canAc(false);
  kontrolCiz();
  surum ??= (await invoke("yerel_bilgiler").catch(() => null))?.surum ?? null;
  sonAjanDurumu = await invoke("ajan_durumu").catch(() => null);
  kayitDurumu(sonAjanDurumu);
  if (!kontrolPaneli.hidden) kontrolCiz();
}
$("kayit").addEventListener("click", (e) => {
  e.stopPropagation();
  kontrolAc(kontrolPaneli.hidden);
});
kontrolPaneli.addEventListener("click", (e) => e.stopPropagation());
document.addEventListener("click", () => !kontrolPaneli.hidden && kontrolAc(false));

async function yenileBugun() {
  const s = await invoke("ajan_durumu").catch(() => null);
  sonAjanDurumu = s;
  kayitDurumu(s);
  if (!kontrolPaneli.hidden) kontrolCiz();
  $("basla").hidden = !(s && !s.hesap_kapali && !s.toplaniyor);

  const toplantiDurumu = toplantiDugmesiniYenile();
  yukleBasari();
  yukleSorular();
  const isler = Promise.all([isleriYukle(), yukleAcikIsler()]);
  const r = await api("GET", "/agent/day/bugun/summary");
  if (r.durum !== 200) {
    // Önceki değerler ekranda kalır; "Son güncelleme" ne zamandan kaldıklarını söyler.
    durumYaz(r, "Gün özeti alınamadı.");
    if (!$("tarih").textContent) $("tarih").textContent = tarihMetni(bugun);
  } else {
    durumYaz(null);
    $("guncelleme").textContent = t("Son güncelleme {s}", { s: saatMetni(new Date().toISOString()) });
    const o = r.govde.ozet;
    $("tarih").textContent = tarihMetni(o.tarih) + (GUN[o.gun_durumu] ? ` · ${t(GUN[o.gun_durumu])}` : "");
    $("sinir-uyari").hidden = !o.gunluk_sinir_asildi;
    saatleriCiz(r.govde);
  }

  // Bugünkü toplantılar (iptal edilmemiş, reddedilmemiş). Alınamazsa son alınan liste kalır; hiç
  // alınamadıysa "toplantı yok" denmez.
  const liste0 = await toplantilariAl();
  const bugunkuler = (liste0 ?? []).filter((m) => !m.iptal && m.yanitim !== "KATILMIYOR" && yerelGun(m.baslangic) === bugun);
  $("bugun-toplantilar").replaceChildren(
    ...(liste0 === null
      ? [el("div", { class: "bos" }, hata(toplantiHatasi, "Toplantılar alınamadı."))]
      : bugunkuler.length
        ? bugunkuler.map((m) =>
            el("div", { class: "satir" },
              el("span", { class: "sure" }, `${saatMetni(m.baslangic)}–${saatMetni(m.bitis)}`),
              el("span", { class: "baslik" }, m.baslik ? ham(m.baslik) : t("Toplantı")),
              m.yanitim === "BEKLIYOR" ? el("span", { class: "etiket uyari" }, t("yanıt bekliyor")) : null))
        : [el("div", { class: "bos" }, t("Bugün planlı toplantı yok."))]),
  );

  await Promise.all([isler, toplantiDurumu]);
}

/**
 * Geçmiş'teki "Saatlerim": bugünün geliş, çıkış ve süreleri. Ana ekranda gösterilmez (11 Aralık 2026 kararı);
 * kişi kendi kaydını görmek ve yanlışsa düzeltme istemek için buradan bakar.
 */
function saatleriCiz({ ozet: o, mola_hakki_sn: hak }) {
  $("net").textContent = sure(o.net_calisma_sn);
  $("beklenen").textContent = o.beklenen_sn ? t("net çalışma · beklenen {s}", { s: sure(o.beklenen_sn) }) : t("net çalışma");
  const oran = o.beklenen_sn ? o.net_calisma_sn / o.beklenen_sn : 0;
  $("cubuk").firstElementChild.style.width = `${Math.min(100, oran * 100)}%`;
  $("cubuk").classList.toggle("asim", o.gunluk_sinir_asildi || oran > 1);
  $("gelis").textContent = o.gelis ? saatMetni(o.gelis) : t("henüz yok");
  $("cikis").textContent = o.devam_ediyor ? t("gün devam ediyor") : o.cikis ? saatMetni(o.cikis) + (o.tahmini_cikis ? ` ${t("(tahmini)")}` : "") : "—";
  $("toplanti").textContent = sure(o.toplanti_sn);
  // Mola hakkı tanımlıysa kalan (ya da aşılan) süre de görünür; tanımlı değilse yalnızca kullanılan.
  const kalan = hak == null ? null : hak - o.mola_sn;
  $("mola").replaceChildren(
    sure(o.mola_sn),
    ...(kalan == null
      ? []
      : [" ", el("span", { class: kalan >= 0 ? "etiket gri" : "etiket uyari" },
          kalan >= 0 ? t("kalan {s}", { s: sure(kalan) }) : t("{s} aşıldı", { s: sure(-kalan) }))]),
  );
  $("aciklanmamis").textContent = sure(o.aciklanmamis_sn);
}
async function yukleSaatlerim() {
  if (!$("saatlerim").open) return;
  yukleHafta();
  const r = await api("GET", "/agent/day/bugun/summary");
  if (r.durum === 200) saatleriCiz(r.govde);
  else durumYaz(r, "Gün özeti alınamadı.");
}
$("saatlerim").addEventListener("toggle", yukleSaatlerim);

/**
 * "Toplantıya giriyorum" / "Toplantıdan çıktım": pencere açıkken de güncel kalsın diye açık toplantı
 * sunucudan okunur (GET /agent/meeting). Okunamazsa tepsinin pencereyi açarken verdiği değer kalır.
 */
async function toplantiDugmesiniYenile() {
  const r = await api("GET", "/agent/meeting");
  if (r.durum !== 200 || !r.govde || !("toplanti" in r.govde)) return;
  const m = r.govde.toplanti;
  const b = $("toplanti-dugme");
  $("toplanti-metni").textContent = m ? t("Toplantıdan çıktım") : t("Toplantıya giriyorum");
  b.classList.toggle("etkin", !!m);
  b.title = m ? t("Toplantı başlangıcı: {s}", { s: saatMetni(m.baslangic) }) : "";
}

// ───────────── Günlük işlerim ─────────────
// Sabah planındaki işler madde madde (yöneticinin atadıkları önce). Yapılan iş tıklanınca hemen
// işaretlenir: sunucu göreve ve akşam raporuna yazar; gün kapanana kadar geri alınabilir.
// Zamanlayıcı da buradan: ▶ "şu an bunun üzerindeyim" (PUT /agent/timer), bilgisayar başında geçen süre
// o işe yazılır; çalışan iş vurgulu ve Durdur düğmeli. Çalışan iş yapıldı işaretlenince ya da gün
// kapanınca sunucu zamanlayıcıyı durdurur (liste yanıttan yeniden çizilir). Yeni iş alttaki alandan
// eklenir (POST …/work); kendi açtığın işin adı değiştirilir ya da iş iptal edilir (⋯).

let isIstekleri = 0; // bir işlem sürerken 30 sn'lik yenileme listeyi eski hâliyle çizmesin
let sonIsler = null; // son alınan liste: sunucuya ulaşılamayınca o gösterilir
let calisanYerel = null; // calisan_gorev_id vermeyen sunucuda son başlatılan iş
// İşlem sürerken ya da bir işin adı düzenlenirken liste yeniden çizilmez (düzenleme kapanınca yenilenir).
const cizilebilir = () => !isIstekleri && !$("isler").querySelector(".duzenleniyor");

async function isleriYukle() {
  const r = await api("GET", "/agent/day/bugun/work");
  if (!cizilebilir()) return;
  if (r.durum === 200) {
    sonIsler = r.govde;
    return isleriCiz(r.govde);
  }
  durumYaz(r, "İşler alınamadı.");
  if (sonIsler) return isleriCiz(sonIsler); // son liste kalsın (düğmeler yeniden etkin)
  for (const id of ["is-ilerleme", "is-ekle-alani", "is-ipucu"]) $(id).hidden = true;
  $("isler").replaceChildren(el("div", { class: "bos" }, hata(r, "İşler alınamadı.")));
}

function isleriCiz(w) {
  const liste = $("isler");
  const acik = w.plan_girildi && !w.gun_kapali;
  $("is-ilerleme").hidden = !w.isler.length;
  $("is-ekle-alani").hidden = !acik;
  acikIsleriCiz();
  if (!w.plan_girildi) {
    $("is-ipucu").hidden = true;
    const b = el("button", { class: "ana" }, "İşlerimi gir");
    b.addEventListener("click", () => sonuc({ ac: "plan" }));
    return liste.replaceChildren(el("div", { class: "bos" }, t("Bugünkü işlerini sabah planında madde madde gir; burada yaptıkça işaretlersin."), el("br"), b));
  }
  const yapilan = w.isler.filter((i) => i.tamamlandi).length;
  const hepsi = w.isler.length > 0 && yapilan === w.isler.length;
  $("is-orani").textContent = `${yapilan}/${w.isler.length}`;
  $("is-durumu").textContent = hepsi ? t("Bugünün işleri tamam, eline sağlık!") : t("iş tamamlandı");
  $("is-cubugu").firstElementChild.style.width = `${w.isler.length ? (yapilan / w.isler.length) * 100 : 0}%`;
  const calisan = w.gun_kapali ? null : "calisan_gorev_id" in w ? w.calisan_gorev_id : calisanYerel;
  const satirlar = w.isler.map((i) => isSatiri(i, w, calisan));
  // Zamanlayıcı bu listede olmayan bir işte çalışıyorsa (ör. plandan çıkarılan iş) yine durdurulabilsin.
  if (calisan && !w.isler.some((i) => i.task_id === calisan && !i.tamamlandi)) {
    satirlar.push(el("div", { class: "satir calisiyor" },
      el("span", { class: "baslik" }, t("Zamanlayıcı bu listede olmayan bir işte çalışıyor.")),
      zamanDugmesi(null)));
  }
  if (!w.isler.length && !w.gun_kapali) satirlar.push(el("div", { class: "bos" }, t("Listede iş kalmadı; aşağıdan yenisini ekleyebilirsin.")));
  if (w.gun_kapali) satirlar.push(el("div", { class: "bos" }, t("Gün kapandı; işaretler değişmez.")));
  liste.replaceChildren(...satirlar);
  $("is-ipucu").hidden = !acik || !!calisan || !w.isler.some((i) => !i.tamamlandi);
  $("is-ipucu").textContent = t("Şu an üzerinde çalıştığın işin ▶ düğmesine bas: bilgisayar başında geçen süre o işe yazılır.");
}

/** Açık Görev kartının teslim durumu: [metin, etiket sınıfı]. */
const TESLIM = {
  BEKLIYOR: ["teslim onay bekliyor", "gri"],
  ONAYLANDI: ["teslim onaylandı", "onay"],
  REDDEDILDI: ["teslim geri döndü", "uyari"],
};

function isSatiri(i, w, calisan) {
  const kutu = el("input", {
    type: "checkbox", checked: i.tamamlandi, disabled: w.gun_kapali || i.teslim === "ONAYLANDI",
    // Açık Görev kartı: işaret teslim eder, kartı ilanı yayımlayanın onayı tamamlar.
    title: i.acik_gorev ? t("İşaretlemek işi teslim eder; ilanı yayımlayan onaylayınca tamamlanır") : null,
  });
  kutu.addEventListener("change", () => isaretle(i, kutu));
  const calisiyor = !i.tamamlandi && i.task_id === calisan;
  const satir = el("div", {
    class: `satir${i.tamamlandi ? " yapildi" : ""}${calisiyor ? " calisiyor" : ""}`,
    title: i.tamamlanma_zamani ? t("{s} yapıldı", { s: saatMetni(i.tamamlanma_zamani) }) : null,
  },
    el("label", { class: "is-kutu" }, kutu,
      el("span", { class: "baslik" }, el("span", { class: "ad" }, ham(i.baslik)),
        i.atandi && !i.acik_gorev ? el("small", {}, t("{ad} atadı", { ad: i.atayan?.ad_soyad ?? t("Yönetici") })) : null,
        i.acik_gorev
          ? el("small", { class: "etiketler" }, el("span", { class: "etiket uyari" }, t("Açık görev")),
            i.teslim ? el("span", { class: `etiket ${TESLIM[i.teslim][1]}` }, t(TESLIM[i.teslim][0])) : null)
          : null,
        calisiyor ? el("small", { class: "zaman-notu" }, t("Şu an bunun üzerindesin")) : null)));
  if (w.gun_kapali || i.tamamlandi) return satir;
  satir.append(zamanDugmesi(calisiyor ? null : i.task_id));
  if (i.kendi) {
    const d = el("button", { type: "button", class: "kucuk simge", title: "Adını değiştir ya da iptal et", "aria-label": "Adını değiştir ya da iptal et" }, "⋯");
    // Düzenleme kapanınca liste yenilenir (açıkken başka satırda yapılan değişiklikler de gelsin).
    d.addEventListener("click", () => isDuzenle(satir, { id: i.task_id, baslik: i.baslik }, () => isleriYukle()));
    satir.append(d);
  }
  return satir;
}

/** ▶ (bu işte başlat ya da bu işe geç) ya da Durdur (taskId null). */
function zamanDugmesi(taskId) {
  const b = taskId
    ? el("button", { type: "button", class: "kucuk simge zaman", title: "Başla: şu an bunun üzerindeyim", "aria-label": "Başla: şu an bunun üzerindeyim" }, "▶")
    : el("button", { type: "button", class: "kucuk zaman", title: "Zamanlayıcıyı durdur" }, "■ ", t("Durdur"));
  b.addEventListener("click", () => zamanlayici(taskId));
  return b;
}

async function zamanlayici(taskId) {
  const dugmeler = [...$("isler").querySelectorAll("button.zaman")];
  for (const b of dugmeler) b.disabled = true;
  isIstekleri++;
  const r = await api("PUT", "/agent/timer", { event_uuid: crypto.randomUUID(), task_id: taskId, cihaz_zamani: new Date().toISOString() });
  isIstekleri--;
  // Liste yeniden çizilemezse (başka işlem ya da düzenleme sürüyor) düğmeler kilitli kalmasın.
  for (const b of dugmeler) b.disabled = false;
  if (r.durum === 200) {
    calisanYerel = taskId;
    durumYaz(null);
  } else durumYaz(r, "Zamanlayıcı değiştirilemedi.");
  // Çalışan iş sunucudan okunur (yanıt yalnızca "alındı" der); okunamazsa son liste yeniden çizilir.
  await isleriYukle();
}

async function isaretle(is, kutu) {
  const satir = kutu.closest(".satir");
  satir.classList.toggle("yapildi", kutu.checked); // hemen görünsün; sunucu yanıtıyla yeniden çizilir
  kutu.disabled = true;
  isIstekleri++;
  const r = await api("PUT", `/agent/day/bugun/work/${is.task_id}`, { tamamlandi: kutu.checked });
  isIstekleri--;
  if (r.durum === 200) {
    durumYaz(null);
    sonIsler = r.govde;
    if (cizilebilir()) isleriCiz(r.govde);
    yukleBasari(true); // biten kart puan getirebilir
    return;
  }
  kutu.checked = !kutu.checked;
  satir.classList.toggle("yapildi", kutu.checked);
  kutu.disabled = false;
  durumYaz(r, "İş işaretlenemedi.");
}

// Hızlı ekleme: Enter ya da Ekle. Alan hemen boşalır ve istek bitene kadar kilitlenir (çift Enter iki iş
// açmasın); eklenemezse yazılan geri gelir.
async function isEkle() {
  const giris = $("yeni-is");
  const baslik = giris.value.trim();
  if (!baslik || giris.disabled) return;
  giris.value = "";
  giris.disabled = $("yeni-is-ekle").disabled = true;
  isIstekleri++;
  const r = await api("POST", "/agent/day/bugun/work", { baslik });
  isIstekleri--;
  giris.disabled = $("yeni-is-ekle").disabled = false;
  if (r.durum === 200 || r.durum === 201) {
    durumYaz(null);
    sonIsler = r.govde;
    if (cizilebilir()) isleriCiz(r.govde);
  } else {
    if (!giris.value) giris.value = baslik;
    durumYaz(r, "İş eklenemedi.");
  }
  giris.focus();
}
$("yeni-is").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.isComposing) return;
  e.preventDefault();
  isEkle();
});
$("yeni-is-ekle").addEventListener("click", isEkle);

// ───────────── Açık işler ─────────────
// Kişiye atanmış, tamamlanmamış ama bugünün listesinde olmayan görevler: "Bugüne al" plana ekler. Altında Açık
// Görev Pazarı'ndaki ilanlar (yalnızca serbest uzman üstlenir; burada bilgi içindir).

const YAN_ARALIK = 5 * 60_000; // puan, soru ve ilanlar 5 dakikada bir yenilenir
const ACIK_IS_SINIRI = 4;
let acikGorevler = null;
let acikHepsi = false; // "Hepsini göster" açık
let ilanZamani = 0;

async function yukleAcikIsler() {
  yukleIlanlar();
  const r = await api("GET", "/agent/tasks");
  if (r.durum !== 200) return; // son liste kalır
  acikGorevler = r.govde.gorevler;
  acikIsleriCiz();
}

function acikIsleriCiz() {
  if (!acikGorevler || !sonIsler) return;
  const bugunku = new Set(sonIsler.isler.map((i) => i.task_id));
  const bekleyen = acikGorevler.filter((g) => !bugunku.has(g.id));
  const alinir = sonIsler.plan_girildi && !sonIsler.gun_kapali;
  const gorunen = acikHepsi ? bekleyen : bekleyen.slice(0, ACIK_IS_SINIRI);
  const satirlar = gorunen.map((g) => {
    const al = alinir ? el("button", { type: "button", class: "kucuk", title: "Bugünün işlerine ekle" }, "Bugüne al") : null;
    al?.addEventListener("click", () => bugunAl(g.id, al));
    return el("div", { class: "satir" },
      el("span", { class: "baslik" }, ham(g.baslik), g.atandi ? el("small", {}, t("{ad} atadı", { ad: g.atayan?.ad_soyad ?? t("Yönetici") })) : null), al);
  });
  if (bekleyen.length > ACIK_IS_SINIRI) {
    satirlar.push(el("button", { type: "button", class: "kucuk", onclick: () => { acikHepsi = !acikHepsi; acikIsleriCiz(); } },
      acikHepsi ? t("Daha az göster") : t("Hepsini göster ({n})", { n: bekleyen.length })));
  }
  $("acik-isler-blok").hidden = false;
  $("acik-isler").replaceChildren(...(satirlar.length ? satirlar : [el("div", { class: "bos" }, t("Bekleyen başka işin yok."))]));
}

async function bugunAl(taskId, dugme) {
  dugme.disabled = true;
  isIstekleri++;
  const r = await api("POST", `/agent/day/bugun/work/${taskId}`);
  isIstekleri--;
  if (r.durum !== 200) {
    dugme.disabled = false;
    return durumYaz(r, "İş eklenemedi.");
  }
  durumYaz(null);
  sonIsler = r.govde;
  if (cizilebilir()) isleriCiz(r.govde);
  else acikIsleriCiz();
}

async function yukleIlanlar() {
  if (Date.now() - ilanZamani < YAN_ARALIK) return;
  const r = await api("GET", "/agent/web/bounties?liste=ACIK&limit=3");
  if (r.durum !== 200) return; // eski sunucu ya da ajan: bölüm görünmez
  ilanZamani = Date.now();
  const { ilanlar } = r.govde;
  $("pazar-blok").hidden = !ilanlar.length;
  $("pazar-ilanlari").replaceChildren(...ilanlar.map((b) => {
    const al = b.ustlenebilir ? el("button", { type: "button", class: "kucuk", title: "Üstlen: iş senin olur, açık işlerine düşer" }, "Üstlen") : null;
    al?.addEventListener("click", () => ilanUstlen(b.id, al));
    return el("div", { class: "satir" },
      el("span", { class: "baslik" }, ham(b.baslik),
        el("small", {}, ham([b.yayimlayan.ad_soyad, b.son_tarih && t("son tarih {t}", { t: kisaTarihMetni(`${b.son_tarih}T12:00:00`) })].filter(Boolean).join(" · ")))),
      b.odul > 0 ? el("span", { class: "etiket onay" }, ham(paraMetni(b.odul, { bolge: tercih.bolge, para_birimi: b.para_birimi }))) : null,
      el("span", { class: "etiket gri" }, ham(`${b.story_point} SP`)),
      al);
  }));
}

/** İlanı üstlenir (tam zamanlı da üstlenir, 12 Aralık 2026): kart açık işlere düşer, oradan bugüne alınır. */
async function ilanUstlen(id, dugme) {
  dugme.disabled = true;
  const r = await api("POST", `/agent/web/bounties/${id}/claim`);
  if (r.durum !== 200) {
    dugme.disabled = false;
    return durumYaz(r, "İlan üstlenilemedi.");
  }
  durumYaz(null);
  ilanZamani = 0;
  await yukleAcikIsler();
}

// ───────────── Başarı Puanı ve kupalar (ana ekran) ─────────────

let basariZamani = 0;
$("takdire-git").addEventListener("click", () => sekmeAc("takdir"));
$("yildiz").addEventListener("click", () => sekmeAc("takdir"));

async function yukleBasari(zorla = false) {
  if (!zorla && Date.now() - basariZamani < YAN_ARALIK) return;
  const benim = (await hesapYaniti).govde?.employee_id;
  const [bp, ben, son, onur] = await Promise.all([
    api("GET", "/agent/web/me/achievements"),
    api("GET", "/agent/web/recognitions/me"),
    benim ? api("GET", `/agent/web/recognitions?kisi=${benim}&limit=20`) : null,
    api("GET", "/agent/web/achievements/hall"),
  ]);
  if (bp.durum !== 200 || ben.durum !== 200) return; // eski sunucu ya da geçici hata: eldeki kalır
  basariZamani = Date.now();
  const a = bp.govde;
  $("basari-karti").hidden = false;
  $("bp-toplam").textContent = sayiMetni(a.toplam_bp);
  $("bp-kademe").textContent = a.kademe ? t("bu ay · {k}", { k: t(KADEME[a.kademe]) }) : t("bu ay");
  const bugunku = a.gunler.find((g) => g.gun === bugun)?.bp ?? 0;
  $("bp-bugun").hidden = !(bugunku > 0);
  $("bp-bugun").textContent = t("bugün +{n}", { n: sayiMetni(bugunku) });
  $("bp-cubugu").firstElementChild.style.width = `${a.sonraki ? Math.min(100, (a.toplam_bp / a.sonraki.esik) * 100) : 100}%`;
  $("bp-sonraki").textContent = a.sonraki
    ? t("{k} kademesine {n} puan kaldı.", { k: t(KADEME[a.sonraki.kademe]), n: sayiMetni(a.sonraki.kalan) })
    : t("En yüksek kademedesin.");

  const raf = Object.entries(ben.govde.aldiklarim.kupa_basina ?? {}).filter(([, n]) => n > 0).sort((x, y) => y[1] - x[1]);
  $("kupa-rafi").replaceChildren(...(raf.length
    ? raf.map(([k, n]) => el("span", { class: "kupa" }, el("span", { "aria-hidden": "true" }, "🏆"), el("b", {}, ham(String(n))), t(KUPA[k]?.[0] ?? k)))
    : [el("span", { class: "bos" }, t("Henüz kupan yok; iş arkadaşların sana kupa verince burada görünür."))]));
  const k = son?.durum === 200 ? son.govde.kupalar.find((x) => x.alan.employee_id === benim && !x.gizlendi) : null;
  $("son-kupa").hidden = !k;
  if (k) {
    $("son-kupa").replaceChildren(ham(k.mesaj),
      el("footer", {}, ham([k.veren?.ad_soyad, t(KUPA[k.kupa]?.[0] ?? k.kupa), zamanMetni(k.zaman)].filter(Boolean).join(" · "))));
  }

  const rozet = onur.durum === 200 ? onur.govde.rozet : null;
  const gunT = (d) => kisaTarihMetni(`${d}T12:00:00`);
  const ovgu = rozet && [rozet.yildiz && t("{t} gününün yıldızı sensin", { t: gunT(rozet.yildiz) }), rozet.mvp && t("{t} haftasının en iyisi sensin", { t: gunT(rozet.mvp) })].filter(Boolean);
  $("yildiz").hidden = !ovgu?.length;
  if (ovgu?.length) $("yildiz").replaceChildren(el("span", { "aria-hidden": "true" }, "⭐"), el("b", {}, t("Tebrikler!")), ham(` ${ovgu.join("; ")}.`));
}

// ───────────── Sorular (ana ekran) ─────────────
// Web'deki Soru Sor: Haftanın Merak Sorusu ve yanıt bekleyen son sorular. Satıra tıklayınca yanıtlar ve yanıt
// kutusu altında açılır. Buradan yalnızca adla sorulur: anonim soru cihaz kimliğiyle gönderilemez (web'den sorulur).

let soruZamani = 0;
let merak = null;
let soruListesi = null;
let acikSoru = null; // açık sorunun kimliği
let acikDetay = null; // { soru, yanitlar }
/** Yazılmakta olan bir yanıt varken yenileme listeyi yeniden çizmez. */
const yanitYaziliyor = () => !!$("sorular").querySelector("textarea")?.value.trim();

async function yukleSorular(zorla = false) {
  if (!zorla && Date.now() - soruZamani < YAN_ARALIK) return;
  const [m, y] = await Promise.all([api("GET", "/agent/web/questions/merak"), api("GET", "/agent/web/questions?durum=yanitsiz&limit=3")]);
  if (m.durum !== 200 || y.durum !== 200) return; // eski sunucu ya da ajan: bölüm görünmez; geçici hatada eldeki kalır
  let liste = y.govde.sorular;
  if (!liste.length) {
    // Yanıt bekleyen yoksa son sorular: yanıtlarından herkes yararlansın.
    const h = await api("GET", "/agent/web/questions?limit=3");
    if (h.durum === 200) liste = h.govde.sorular;
  }
  soruZamani = Date.now();
  merak = m.govde.soru ? m.govde : null;
  soruListesi = liste;
  if (!yanitYaziliyor()) sorulariCiz();
}

function sorulariCiz() {
  if (!soruListesi) return;
  $("sorular-blok").hidden = false;
  const liste = merak ? [merak.soru, ...soruListesi] : [...soruListesi];
  // Bildirimden açılan soru listede yoksa en üste gelir.
  if (acikDetay && !liste.some((s) => s.id === acikDetay.soru.id)) liste.unshift(acikDetay.soru);
  $("sorular").replaceChildren(...(liste.length
    ? liste.map((s) => soruSatiri(s))
    : [el("div", { class: "bos" }, t("Henüz soru yok; ilkini sen sor."))]));
}

function soruSatiri(satirdaki) {
  const acik = satirdaki.id === acikSoru;
  const s = acik && acikDetay ? acikDetay.soru : satirdaki; // yanıt sayısı güncel kalsın
  const merakMi = s.tur === "MERAK";
  const etiket = merakMi && merak?.soru?.id === s.id
    ? el("span", { class: `etiket${merak.katildin ? " onay" : ""}` }, merak.katildin ? t("katıldın") : t("yanıtla +{n}", { n: merak.puan }))
    : el("span", { class: `etiket${s.yanit_sayisi ? " gri" : " uyari"}` }, s.yanit_sayisi ? t("{n} yanıt", { n: s.yanit_sayisi }) : t("yanıt bekliyor"));
  const bas = el("button", { type: "button", class: "soru-bas", "aria-expanded": String(acik), onclick: () => soruAc(acik ? null : s.id) },
    el("span", { class: "baslik" }, ham(s.baslik),
      el("small", {}, ham(merakMi ? t("Haftanın Merak Sorusu") : s.benim ? t("Senin sorun") : s.soran?.ad_soyad ?? t("Anonim")))),
    etiket);
  return el("div", { class: `soru${acik ? " acik" : ""}` }, bas, acik ? soruDetayi() : null);
}

async function soruAc(id) {
  acikSoru = id;
  acikDetay = null;
  sorulariCiz();
  if (!id) return;
  const r = await api("GET", `/agent/web/questions/${id}`);
  if (acikSoru !== id) return;
  if (r.durum !== 200) {
    acikSoru = null;
    durumYaz(r, "Soru alınamadı.");
    return sorulariCiz();
  }
  durumYaz(null);
  acikDetay = r.govde;
  sorulariCiz();
}

function soruDetayi() {
  if (!acikDetay) return el("div", { class: "soru-detay bos" }, t("Yükleniyor…"));
  const { soru, yanitlar } = acikDetay;
  const hataEl = el("div", { class: "hata", role: "alert" });
  const metin = el("textarea", { rows: "2", maxlength: "4000", placeholder: "Yanıtın", "aria-label": "Yanıtın" });
  const gonder = el("button", { type: "button", class: "kucuk ana", disabled: true }, "Yanıtla");
  metin.addEventListener("input", () => (gonder.disabled = metin.value.trim().length < 2));
  metin.addEventListener("keydown", (e) => e.key === "Enter" && (e.ctrlKey || e.metaKey) && !gonder.disabled && gonder.click());
  const calistir = async (yol, govde, varsayilan) => {
    gonder.disabled = metin.disabled = true;
    hataEl.textContent = "";
    const r = await api("POST", yol, govde);
    if (r.durum === 200 || r.durum === 201) return true;
    metin.disabled = false;
    gonder.disabled = metin.value.trim().length < 2;
    hataEl.textContent = hata(r, varsayilan);
    return false;
  };
  gonder.addEventListener("click", async () => {
    if (!(await calistir(`/agent/web/questions/${soru.id}/answers`, { metin: metin.value.trim() }, "Yanıt gönderilemedi."))) return;
    metin.value = "";
    await soruAc(soru.id);
    yukleSorular(true);
    yukleBasari(true); // Merak sorusuna ilk yanıt kupa getirir
  });
  const sec = async (yanitId) => {
    if (!(await calistir(`/agent/web/questions/${soru.id}/accept`, { yanit_id: yanitId }, "Yanıt seçilemedi."))) return;
    await soruAc(soru.id);
  };
  // Adıyla soran, başkasının yanıtını bir kez seçer: yanıtlayana Bilgelik Kupası gider.
  const secilir = soru.benim && !soru.cozuldu && soru.tur === "SORU";
  return el("div", { class: "soru-detay" },
    soru.metin ? el("p", {}, ham(soru.metin)) : null,
    ...yanitlar.map((y) => el("div", { class: `yanit${y.secildi ? " secildi" : ""}` },
      el("small", {}, ham(y.yazan.ad_soyad ?? "—"), y.secildi ? el("span", { class: "etiket onay" }, "en iyi yanıt") : null),
      el("p", {}, ham(y.metin)),
      secilir && !y.benim ? el("button", { type: "button", class: "kucuk", title: "Yanıtlayana Bilgelik Kupası gider", onclick: () => sec(y.id) }, "En iyi yanıt bu") : null)),
    soru.gizlendi ? null : metin,
    hataEl,
    soru.gizlendi ? null : el("div", { class: "dugmeler" }, gonder));
}

async function soruSor() {
  const giris = $("yeni-soru");
  const baslik = giris.value.trim();
  if (giris.disabled || !baslik) return;
  if (baslik.length < 5) return durumYaz({ durum: 400, govde: { hata: t("Soru en az 5 karakter olmalı.") } });
  giris.disabled = $("yeni-soru-sor").disabled = true;
  const r = await api("POST", "/agent/web/questions", { baslik, metin: "", anonim: false });
  giris.disabled = $("yeni-soru-sor").disabled = false;
  if (r.durum !== 201) return durumYaz(r, "Soru gönderilemedi.");
  durumYaz(null);
  giris.value = "";
  yukleSorular(true);
}
$("yeni-soru").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.isComposing) return;
  e.preventDefault();
  soruSor();
});
$("yeni-soru-sor").addEventListener("click", soruSor);

// ───────────── Bildirim çanı ─────────────
// Son 30 günün bildirimleri; okunmamışlar mavi noktalı. Tıklanan bildirim okundu sayılır (tepside de bir
// daha gösterilmez); bağlantısı bu pencerede bir sekmeye karşılık geliyorsa o sekme açılır. Rozet
// okunmamış sayısıdır; pencere açıkken 30 sn'de bir yenilenir.

const can = $("can");
const canPaneli = $("can-paneli");
let canVerisi = null;

function zamanMetni(iso) {
  const d = new Date(iso);
  const dk = Math.round((Date.now() - d) / 60000);
  if (dk < 1) return t("az önce");
  if (dk < 60) return t("{n} dk önce", { n: dk });
  return yerelGun(iso) === bugun ? saatMetni(iso) : `${kisaTarihMetni(iso)} ${saatMetni(iso)}`;
}

function rozetGuncelle(n) {
  $("can-sayisi").hidden = !n;
  $("can-sayisi").textContent = n > 99 ? "99+" : String(n);
  can.classList.toggle("var", n > 0);
  can.title = n ? t("{n} okunmamış bildirim", { n }) : t("Bildirimler");
  $("can-hepsi").hidden = !n;
}

/**
 * Bildirimin bu pencerede açacağı yer (`baglanti.ekran`, sunucunun yazdığı): toplantı → Toplantılar,
 * izin → İzinler, geçmiş ya da düzeltme → Geçmiş (tarih varsa o gün), görev → Bugün, soru → Bugün'de o soru,
 * açık görev → Bugün, kupa ve Başarı Puanı → Takdir, onay kuyruğu → Onaylar. Yöneticiye ve
 * İK'ya giden istisna ve tatil takvimi bildirimlerinin ekranı paneldedir: yalnızca okundu sayılır.
 */
function bildirimHedefi(b) {
  const ekran = typeof b?.ekran === "string" ? b.ekran : "";
  if (ekran.startsWith("toplanti")) return { sekme: "toplantilar", toplanti: typeof b.toplanti_id === "string" ? b.toplanti_id : null };
  if (ekran.startsWith("izin")) return { sekme: "izinler" };
  if (ekran.startsWith("gecmis") || ekran.startsWith("duzeltme")) {
    return {
      sekme: "gecmis",
      tarih: /^\d{4}-\d{2}-\d{2}$/.test(String(b.tarih ?? "")) ? b.tarih : null,
      ay: /^\d{4}-\d{2}$/.test(String(b.ay ?? "")) ? b.ay : null,
    };
  }
  if (ekran === "soru-sor") return { sekme: "bugun", soru: typeof b.soru_id === "string" ? b.soru_id : null };
  if (ekran === "takdir" || ekran === "basari") return { sekme: "takdir" };
  if (ekran === "onaylar") return { sekme: "onaylar" };
  if (ekran.startsWith("gorev") || ekran === "bugun" || ekran === "pazar") return { sekme: "bugun" };
  return null;
}

function bildirimeGit(h) {
  canAc(false);
  if (h.tarih && h.tarih <= bugun) {
    ay = h.tarih.slice(0, 7);
    seciliGun = h.tarih;
  } else if (h.ay && h.ay <= bugun.slice(0, 7)) {
    ay = h.ay;
  }
  vurgulanacakToplanti = h.toplanti ?? null;
  sekmeAc(h.sekme);
  if (h.soru) soruAc(h.soru).then(() => $("sorular").querySelector(".acik")?.scrollIntoView({ block: "nearest" }));
}

function canCiz() {
  const liste = $("can-liste");
  if (!canVerisi) return;
  if (!canVerisi.bildirimler.length) {
    liste.replaceChildren(el("p", { class: "bos" }, t("Son 30 günde hiç bildirim gelmedi.")));
    return;
  }
  liste.replaceChildren(...canVerisi.bildirimler.map((n) => {
    const hedef = bildirimHedefi(n.baglanti);
    const oge = el("div", {
      class: `can-oge${n.okundu ? "" : " okunmadi"}${hedef ? " baglantili" : ""}`,
      title: hedef ? t("Açmak için tıkla") : n.okundu ? null : t("Okundu saymak için tıkla"),
    },
      el("span", { class: "isaret" }),
      el("strong", {}, ham(n.baslik)),
      el("time", { datetime: n.olusturma, title: `${tarihMetni(yerelGun(n.olusturma))} ${saatMetni(n.olusturma)}` }, zamanMetni(n.olusturma)),
      n.govde ? el("p", {}, ham(n.govde)) : null);
    if (hedef || !n.okundu) {
      oge.tabIndex = 0;
      oge.setAttribute("role", "button");
      oge.addEventListener("click", () => {
        if (!n.okundu) okunduSay({ idler: [n.id] });
        if (hedef) bildirimeGit(hedef);
      });
      oge.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        oge.click();
      });
    }
    return oge;
  }));
}

async function canYukle() {
  const r = await api("GET", "/agent/notifications/inbox");
  if (r.durum !== 200) {
    // Alınamadı: eldeki liste kalır; hiç yoksa panelde hata görünür.
    if (!canPaneli.hidden && !canVerisi) $("can-liste").replaceChildren(el("p", { class: "hata" }, hata(r, "Bildirimler yüklenemedi.")));
    return;
  }
  canVerisi = r.govde;
  rozetGuncelle(canVerisi.okunmamis_sayisi);
  canCiz();
}

async function okunduSay(govde) {
  const r = await api("POST", "/agent/notifications/read", govde);
  if (r.durum !== 200) return;
  const simdi = new Date().toISOString();
  for (const n of canVerisi?.bildirimler ?? []) if (!n.okundu && (govde.hepsi || govde.idler.includes(n.id))) n.okundu = simdi;
  rozetGuncelle(r.govde.okunmamis_sayisi);
  canCiz();
}

function canAc(ac) {
  if (ac && !kontrolPaneli.hidden) kontrolAc(false);
  canPaneli.hidden = !ac;
  can.setAttribute("aria-expanded", String(ac));
  if (ac) {
    canCiz();
    canYukle();
  }
}
can.addEventListener("click", (e) => {
  e.stopPropagation();
  canAc(canPaneli.hidden);
});
$("can-hepsi").addEventListener("click", () => okunduSay({ hepsi: true }));
canPaneli.addEventListener("click", (e) => e.stopPropagation());
document.addEventListener("click", () => !canPaneli.hidden && canAc(false));

// ───────────── Geçmiş ─────────────

let ay = bugun.slice(0, 7);
let seciliGun = null;
const ayAdi = ayMetni;
function ayKaydir(a, n) {
  const [y, m] = a.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
$("ay-geri").addEventListener("click", () => ((ay = ayKaydir(ay, -1)), yukleGecmis()));
$("ay-ileri").addEventListener("click", () => ((ay = ayKaydir(ay, 1)), yukleGecmis()));

const kpi = (deger, etiket, sinif = "") => el("div", { class: `kpi ${sinif}` }, el("b", {}, deger), el("span", {}, etiket));
let gosterilenAy = null; // takvimde çizili ay

async function yukleGecmis() {
  const istenen = ay;
  yukleSaatlerim();
  $("ay-adi").textContent = ayAdi(istenen);
  $("ay-ileri").disabled = istenen >= bugun.slice(0, 7);
  const [r] = await Promise.all([api("GET", `/agent/history?ay=${istenen}`), yuklePuantaj(istenen)]);
  if (istenen !== ay) return; // bu arada başka bir aya geçildi
  if (r.durum !== 200) {
    durumYaz(r, "Geçmiş alınamadı.");
    // Aynı ay yenilenemediyse eldeki kalır; başka bir ayın takvimi bu ayın adıyla görünmesin.
    if (gosterilenAy !== istenen) {
      $("kpiler").replaceChildren();
      $("takvim").replaceChildren();
      $("gun-detay").replaceChildren(el("div", { class: "bos" }, hata(r, "Geçmiş alınamadı.")));
    }
    return;
  }
  durumYaz(null);
  gosterilenAy = istenen;
  const { gunler, toplam: top } = r.govde;
  $("kpiler").replaceChildren(
    kpi(`${top.gelinen_gun} / ${top.is_gunu}`, top.izinli_gun ? t("gelinen iş günü · {n} gün izin", { n: top.izinli_gun }) : t("gelinen iş günü")),
    kpi(top.gec_gun ? gunN(top.gec_gun) : t("Yok"), top.gec_gun ? t("geç gelme · {s}", { s: sure(top.toplam_gec_dk * 60) }) : t("geç gelme"), top.gec_gun ? "sari" : ""),
    kpi(top.erken_gun ? gunN(top.erken_gun) : t("Yok"), t("erken çıkış"), top.erken_gun ? "sari" : ""),
    kpi(top.devamsiz_gun ? gunN(top.devamsiz_gun) : t("Yok"), t("devamsızlık"), top.devamsiz_gun ? "kirmizi" : ""),
    kpi(saatN(top.net_calisma_sn), t("net çalışma · beklenen {s}", { s: saatN(top.beklenen_sn) })),
  );

  const harita = new Map(gunler.map((g) => [g.tarih, g]));
  const [y, m] = ay.split("-").map(Number);
  const aydakiGun = new Date(y, m, 0).getDate();
  const bosluk = (new Date(y, m - 1, 1).getDay() - tercih.hafta_baslangici + 7) % 7; // haftanın ilk günü Ayarlar'dan
  const hucreler = haftaGunleri().map((g) => el("div", { class: "gb" }, g));
  for (let i = 0; i < bosluk; i++) hucreler.push(el("div"));
  for (let d = 1; d <= aydakiGun; d++) {
    const tarih = `${ay}-${String(d).padStart(2, "0")}`;
    const g = harita.get(tarih);
    const [sinif, ozet] = gunOzeti(g);
    const dz = g?.duzeltme?.durum;
    const dzSinif = dz === "BEKLIYOR" ? " dz-bekliyor" : dz === "ONAYLANDI" ? " dz-onay" : "";
    const ipucu = g ? gunMetni(`${tarih}T12:00:00`) + (dz === "BEKLIYOR" ? ` · ${t("düzeltme onay bekliyor")}` : dz === "ONAYLANDI" ? ` · ${t("saatler düzeltildi")}` : "") : null;
    const h = el("button", { class: `gun ${sinif}${dzSinif}${tarih === bugun ? " bugun" : ""}`, disabled: !g, title: ipucu, "data-tarih": tarih },
      el("span", { class: "no" }, String(d)), el("span", { class: "s" }, ozet));
    if (g) h.addEventListener("click", () => {
      for (const x of document.querySelectorAll(".gun.secili")) x.classList.remove("secili");
      h.classList.add("secili");
      seciliGun = tarih;
      gunDetayi(g);
    });
    hucreler.push(h);
  }
  $("takvim").replaceChildren(...hucreler);
  $("gun-detay").replaceChildren(el("div", { class: "bos" }, t("Ayrıntı için bir güne tıkla. Geliş ya da çıkış yanlışsa oradan düzeltme isteyebilirsin.")));
  const secilecek = hucreler.find((h) => h.dataset?.tarih === seciliGun && !h.disabled);
  if (secilecek) secilecek.click();
}

/**
 * Aylık puantaj onayı: ay bitince çalışan günleri ve toplamı onaylar ya da gerekçeyle itiraz eder. Karar,
 * sunucunun verdiği özete (gösterilen puantaj) bağlanır; puantaj sonradan değişirse yeniden sorulur.
 * Eski sunucuda uç yoktur: şerit gizli kalır.
 */
async function yuklePuantaj(istenen) {
  const kutu = $("puantaj");
  const r = await api("GET", `/agent/timesheet?ay=${istenen}`);
  if (istenen !== ay) return;
  if (r.durum === 200 && r.govde.durum === "HAZIR_DEGIL") {
    // Süren ay: geçen ayın puantajı karar bekliyorsa oraya götüren şerit (bildirim bu sekmeyi açar).
    const once = ayKaydir(istenen, -1);
    const o = await api("GET", `/agent/timesheet?ay=${once}`);
    if (istenen !== ay) return;
    if (o.durum === 200 && ["BEKLIYOR", "DEGISTI"].includes(o.govde.durum)) {
      kutu.hidden = false;
      kutu.className = "puantaj bekliyor";
      return kutu.replaceChildren(
        el("div", { class: "metin" }, el("b", {}, t("{ay} puantajın onayını bekliyor", { ay: ayAdi(once) }))),
        el("div", { class: "dugmeler" }, el("button", { class: "ana kucuk", onclick: () => ((ay = once), yukleGecmis()) }, t("Geçen aya git"))),
      );
    }
  }
  if (r.durum !== 200 || ["HAZIR_DEGIL", "BOS"].includes(r.govde.durum)) {
    kutu.hidden = true;
    return kutu.replaceChildren();
  }
  kutu.hidden = false;
  puantajCiz(r.govde);
}

function puantajCiz(p) {
  const kutu = $("puantaj");
  const k = p.son_karar;
  const zaman = k ? `${gunMetni(k.zaman)} ${saatMetni(k.zaman)}` : "";
  const hataAlani = el("div", { class: "hata" });
  const gonder = async (karar, itiraz) => {
    hataAlani.textContent = "";
    for (const b of kutu.querySelectorAll("button")) b.disabled = true;
    const r = await api("POST", "/agent/timesheet", { ay: p.ay, ozet: p.ozet, karar, ...(itiraz ? { itiraz } : {}) });
    if (r.durum === 200) return puantajCiz(r.govde);
    for (const b of kutu.querySelectorAll("button")) b.disabled = false;
    // Puantaj bu arada değiştiyse yeniden bakılsın: ay yeniden yüklenir.
    if (r.durum === 409) return yukleGecmis();
    hataAlani.textContent = hata(r, "Karar gönderilemedi.");
  };
  const onayla = el("button", { class: "ana kucuk", onclick: () => gonder("ONAY") }, t("Onaylıyorum"));
  const itirazEt = el("button", { class: "kucuk", onclick: () => kutu.replaceChildren(itirazFormu(p, gonder, hataAlani)) }, t("İtiraz et"));

  let baslik, aciklama, dugmeler;
  if (p.durum === "DUZELTME_BEKLIYOR") {
    baslik = el("b", {}, t("Puantaj onayı"));
    aciklama = t("Bu ayda sonuçlanmamış düzeltme talebin var. Yöneticin karar verince puantajı onaylayabilirsin.");
    dugmeler = [];
  } else if (p.durum === "ONAYLANDI") {
    baslik = el("span", { class: "etiket onay" }, t("Puantajı onayladın"));
    aciklama = t("{z} tarihinde onayladın. Puantaj değişirse yeniden sorulur.", { z: zaman });
    dugmeler = [itirazEt];
  } else if (p.durum === "ITIRAZ") {
    baslik = el("span", { class: "etiket ret" }, t("Puantaja itiraz ettin"));
    aciklama = t("{z} · Gerekçe: {g}", { z: zaman, g: k.itiraz });
    dugmeler = [onayla];
  } else {
    baslik = el("b", {}, p.durum === "DEGISTI" ? t("Puantaj değişti, yeniden bak") : t("Bu ayın puantajı onayını bekliyor"));
    aciklama =
      p.durum === "DEGISTI"
        ? t("Son kararından sonra puantaj değişti (onaylanan düzeltme ya da geç gelen kayıt). Günlere yeniden bak; doğruysa onayla, değilse itiraz et.")
        : t("Günlere ve toplamlara bak. Doğruysa onayla; yanlış bir gün varsa o güne tıklayıp düzeltme iste ya da itiraz et.");
    dugmeler = [itirazEt, onayla];
  }
  kutu.className = `puantaj ${p.durum.toLowerCase()}`;
  kutu.replaceChildren(
    el("div", { class: "metin" }, baslik, el("p", {}, aciklama)),
    el("div", { class: "dugmeler" }, ...dugmeler),
    hataAlani,
  );
}

function itirazFormu(p, gonder, hataAlani) {
  const gerekce = el("textarea", { rows: "2", maxlength: "1000", placeholder: t("ör. 12 Kasım'da müşterideydim, devamsız görünüyor") });
  const vazgec = el("button", { type: "button", class: "kucuk", onclick: () => puantajCiz(p) }, t("Vazgeç"));
  const yolla = el("button", { type: "submit", class: "ana kucuk" }, t("İtirazı gönder"));
  const form = el("form", { class: "itiraz" },
    el("label", {}, t("İtiraz gerekçesi"), gerekce),
    hataAlani,
    el("div", { class: "dugmeler" }, vazgec, yolla),
    el("p", {}, t("İtirazın İK'ya ve yöneticine görünür. Yanlış bir günün saatini düzeltmek için o güne tıklayıp düzeltme iste.")));
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const g = gerekce.value.trim();
    if (g.length < 5) return (hataAlani.textContent = t("Gerekçe yaz (en az 5 karakter)."));
    gonder("ITIRAZ", g);
  });
  setTimeout(() => gerekce.focus(), 0);
  return form;
}

/** Takvim hücresi: [sınıf, kısa metin]. */
function gunOzeti(g) {
  if (!g) return ["gelecek", ""];
  if (IZIN_GIBI.has(g.gun_durumu) && !g.gelis) return ["izin", t(KISA[g.gun_durumu])];
  if (g.devamsiz) return ["yok", t("Gelmedi")];
  if (!g.gelis) return [g.beklenen_baslangic ? "" : "dinlenme", g.beklenen_baslangic && g.tarih === bugun ? t("Henüz yok") : ""];
  const s = el("span", {}, saatMetni(g.gelis));
  if (g.gec_dk) s.append(" ", el("b", {}, `+${g.gec_dk}`));
  if (!g.beklenen_baslangic) return ["dinlenme", s];
  return [g.gec_dk ? "gec" : "zamaninda", s];
}

function gunDetayi(g) {
  const alan = (etiket, deger) => el("div", {}, el("span", {}, etiket), deger);
  const notlar = [];
  if (g.gec_dk) notlar.push(t("{n} dk geç geldin", { n: g.gec_dk }));
  if (g.erken_dk) notlar.push(t("{n} dk erken çıktın", { n: g.erken_dk }));
  if (g.devamsiz) notlar.push(t("Gelinmedi (izin ya da rapor girilmemiş)"));
  if (GUN[g.gun_durumu]) notlar.push(t(GUN[g.gun_durumu]));
  const dz = g.duzeltme;
  const bekliyor = dz?.durum === "BEKLIYOR";
  const duzelt = el("button", { class: "kucuk" }, t("Saatleri düzelt"));
  const alt = el("div", { class: "duzeltme" });
  if (dz) alt.append(duzeltmeDurumu(dz));
  if (!bekliyor) alt.append(duzelt);
  duzelt.addEventListener("click", () => {
    duzelt.remove();
    alt.append(duzeltmeFormu(g));
  });
  $("gun-detay").replaceChildren(
    el("div", { class: "kart" },
      el("strong", {}, gunMetni(`${g.tarih}T12:00:00`) + (notlar.length ? ` — ${notlar.join(" · ")}` : "")),
      alan(t("Beklenen başlangıç"), g.beklenen_baslangic ? saatMetni(g.beklenen_baslangic) : "—"),
      alan(t("Geliş"), g.gelis ? saatMetni(g.gelis) : "—"),
      alan(t("Çıkış"), g.devam_ediyor ? t("devam ediyor") : g.cikis ? saatMetni(g.cikis) + (g.tahmini_cikis ? ` ${t("(tahmini)")}` : "") : "—"),
      alan(t("Net çalışma"), `${sure(g.net_calisma_sn)}${g.beklenen_sn ? ` / ${sure(g.beklenen_sn)}` : ""}`),
      alt),
  );
}

/** Son düzeltme talebinin durumu: "Düzeltme talebi (onay bekliyor): geliş 09:00 · çıkış 18:00". */
function duzeltmeDurumu(dz) {
  const [metin, sinif] = { BEKLIYOR: ["Düzeltme onay bekliyor", "uyari"], ONAYLANDI: ["Düzeltme onaylandı", "onay"], REDDEDILDI: ["Düzeltme reddedildi", "ret"] }[dz.durum];
  const saatler = [dz.gelis ? t("geliş {s}", { s: saatMetni(dz.gelis) }) : null, dz.cikis ? t("çıkış {s}", { s: saatMetni(dz.cikis) }) : null].filter(Boolean).join(" · ");
  return el("div", { class: "dz-satir", title: t("Gerekçe: {s}", { s: dz.gerekce }) },
    el("span", { class: `etiket ${sinif}` }, t(metin)),
    el("span", {}, saatler),
    dz.durum === "REDDEDILDI" && dz.karar_gerekcesi ? el("span", { class: "sure" }, `— ${dz.karar_gerekcesi}`) : null);
}

const ssdd = (iso) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
function gunEkle(tarih, n) {
  const d = new Date(`${tarih}T12:00:00`);
  d.setDate(d.getDate() + n);
  return yerelGun(d.toISOString());
}
/** İş günü 05:00–05:00: 05:00'ten önceki saat ertesi takvim gününe düşer. */
const isGunuAni = (tarih, saat) => new Date(yerelAn(saat < "05:00" ? gunEkle(tarih, 1) : tarih, saat));

/** Geliş/çıkış düzeltme formu; yalnızca değişen saat gönderilir. Talep yöneticiye gider. */
function duzeltmeFormu(g) {
  const eskiGelis = g.gelis ? ssdd(g.gelis) : "";
  const eskiCikis = g.cikis && !g.devam_ediyor ? ssdd(g.cikis) : "";
  const gelis = el("input", { type: "time", value: eskiGelis });
  const cikis = el("input", { type: "time", value: eskiCikis });
  const gerekce = el("input", { type: "text", maxlength: "1000", placeholder: t("ör. Kart okuyucu arızalıydı, 09:00'da ofisteydim") });
  const hataAlani = el("div", { class: "hata" });
  const gonder = el("button", { class: "ana", type: "submit" }, t("Yöneticime gönder"));
  const vazgec = el("button", { type: "button" }, t("Vazgeç"));
  vazgec.addEventListener("click", () => gunDetayi(g));
  const form = el("form", { class: "dz-form" },
    el("label", {}, t("Geliş"), gelis),
    el("label", {}, t("Çıkış"), cikis),
    el("label", { class: "genis" }, t("Gerekçe"), gerekce),
    hataAlani,
    el("div", { class: "dugmeler genis" }, vazgec, gonder),
    el("p", { class: "sure genis" }, t("Talep yöneticine gider; onaylanınca bu günün gecikme ve devamsızlık bilgisi yeni saatlere göre hesaplanır. Bilgisayarın tuttuğu ilk kayıt silinmez.")));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    hataAlani.textContent = "";
    const yeniGelis = gelis.value && gelis.value !== eskiGelis ? isGunuAni(g.tarih, gelis.value) : null;
    const yeniCikis = cikis.value && cikis.value !== eskiCikis ? isGunuAni(g.tarih, cikis.value) : null;
    if (!yeniGelis && !yeniCikis) return (hataAlani.textContent = t("Değiştirmek istediğin geliş ya da çıkış saatini gir."));
    const sonGelis = yeniGelis ?? (g.gelis ? new Date(g.gelis) : null);
    const sonCikis = yeniCikis ?? (eskiCikis ? new Date(g.cikis) : null);
    if (sonGelis && sonCikis && sonCikis <= sonGelis) return (hataAlani.textContent = t("Çıkış gelişten sonra olmalı."));
    if (!gerekce.value.trim()) return (hataAlani.textContent = t("Gerekçe yaz; yöneticin buna göre karar verir."));
    gonder.disabled = true;
    const r = await api("POST", "/agent/corrections", {
      tarih: g.tarih,
      gelis: yeniGelis?.toISOString() ?? null,
      cikis: yeniCikis?.toISOString() ?? null,
      gerekce: gerekce.value.trim(),
    });
    gonder.disabled = false;
    if (r.durum !== 201) return (hataAlani.textContent = hata(r, "Talep gönderilemedi."));
    yukleGecmis();
  });
  setTimeout(() => (eskiGelis ? gerekce : gelis).focus(), 0);
  return form;
}

// ───────────── Toplantılar ─────────────

const yerelGun = (iso) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const YANIT = { KATILIYOR: "katılıyor", KATILMIYOR: "katılmıyor", BEKLIYOR: "yanıt bekleniyor" };
/** Planlı toplantıya en fazla davetli (sunucu sınırı). */
const EN_FAZLA_DAVETLI = 50;

let toplantilar = null;
let toplantiHatasi = null; // son başarısız yanıt: liste hiç alınamadıysa nedeni gösterilir
let vurgulanacakToplanti = null; // bildirimden gelindiyse o toplantının kartı vurgulanır
async function toplantilariAl() {
  const r = await api("GET", "/agent/meetings");
  if (r.durum !== 200) {
    toplantiHatasi = r;
    return toplantilar;
  }
  toplantilar = r.govde.toplantilar;
  const davet = toplantilar.filter((m) => !m.iptal && m.yanitim === "BEKLIYOR" && new Date(m.baslangic) > new Date()).length;
  $("davet-sayisi").hidden = davet === 0;
  $("davet-sayisi").textContent = String(davet);
  return toplantilar;
}

async function yukleToplantilar() {
  const liste = await toplantilariAl();
  if (liste === null) {
    $("toplanti-listesi").replaceChildren(el("div", { class: "bos" }, hata(toplantiHatasi, "Toplantılar alınamadı.")));
  } else {
    const gosterilen = liste.filter((m) => new Date(m.bitis) > new Date());
    const ogeler = [];
    let son = null;
    for (const m of gosterilen) {
      const g = yerelGun(m.baslangic);
      if (g !== son) ogeler.push(el("div", { class: "gun-baslik" }, g === bugun ? `${t("Bugün")} · ${gunMetni(m.baslangic)}` : gunMetni(m.baslangic)));
      son = g;
      ogeler.push(toplantiKarti(m));
    }
    $("toplanti-listesi").replaceChildren(...(ogeler.length ? ogeler : [el("div", { class: "bos" }, t("Yaklaşan toplantı yok. Sağdan yeni bir toplantı planlayabilirsin."))]));
    const kart = [...$("toplanti-listesi").querySelectorAll(".toplanti")].find((k) => k.dataset.id === vurgulanacakToplanti);
    if (kart) {
      kart.classList.add("vurgu");
      kart.scrollIntoView({ block: "center" });
    }
  }
  vurgulanacakToplanti = null;
  formuHazirla();
  yukleEkyp();
}

// EKYP'den gelen toplantılar (son 7 gün ve sonraki 30 gün): proje etiketi. EKYP'den hiç toplantı
// gelmediyse bölüm gizli kalır.
async function yukleEkyp() {
  const r = await api("GET", "/agent/meetings/ekyp");
  if (r.durum !== 200) return;
  const { toplantilar: liste, projeler } = r.govde;
  $("ekyp-blok").hidden = liste.length === 0;
  const ogeler = [];
  let son = null;
  for (const m of liste) {
    const g = yerelGun(m.baslangic);
    if (g !== son) ogeler.push(el("div", { class: "gun-baslik" }, g === bugun ? `${t("Bugün")} · ${gunMetni(m.baslangic)}` : gunMetni(m.baslangic)));
    son = g;
    ogeler.push(ekypKarti(m, projeler));
  }
  $("ekyp-listesi").replaceChildren(...ogeler);
}

function ekypKarti(m, projeler) {
  const secim = el("select", { "aria-label": t("Proje") }, el("option", { value: "" }, t("Proje yok")));
  const secenekler = [...projeler];
  // Etiketteki proje artık listede değilse (pasif, ekip değişti) yine de gösterilir.
  if (m.proje && !secenekler.some((p) => p.id === m.proje.id)) secenekler.push(m.proje);
  for (const p of secenekler) {
    const o = el("option", { value: p.id });
    o.textContent = p.ad;
    if (m.proje?.id === p.id) o.selected = true;
    secim.append(o);
  }
  const durum = el("span", { class: "hata" });
  const tamam = el("span", { class: "tamam" });
  secim.addEventListener("change", async () => {
    durum.textContent = "";
    tamam.textContent = "";
    secim.disabled = true;
    const r = await api("PUT", `/agent/meetings/ekyp/${m.id}/label`, { proje_id: secim.value || null, crm_musteri_id: m.crm_musteri_id });
    secim.disabled = false;
    if (r.durum !== 200) return (durum.textContent = hata(r, "Etiket kaydedilemedi."));
    tamam.textContent = r.govde.guncellenen > 1 ? t("Kaydedildi; serinin {n} toplantısına uygulandı.", { n: r.govde.guncellenen }) : t("Kaydedildi.");
    if (r.govde.guncellenen > 1) yukleEkyp();
  });
  const bilgi = [
    m.katilimci_sayisi ? t("{n} kişi", { n: m.katilimci_sayisi }) : null,
    m.cevrimici ? t("Çevrimiçi") : null,
    m.seri ? t("Tekrarlayan") : null,
  ].filter(Boolean).join(" · ");
  return el("div", { class: "toplanti" },
    el("div", { class: "ust-satir" },
      el("strong", {}, t("EKYP toplantısı")),
      el("span", { class: "saat" }, `${saatMetni(m.baslangic)}–${saatMetni(m.bitis)}`)),
    bilgi ? el("p", { class: "kim" }, bilgi) : null,
    el("div", { class: "dugmeler" }, secim),
    durum,
    tamam);
}

function toplantiKarti(m) {
  const basladi = new Date(m.baslangic) <= new Date();
  const katilan = m.katilimcilar.filter((k) => k.yanit === "KATILIYOR").length;
  const kisiler = m.katilimcilar.map((k) => `${k.ad_soyad ?? "?"} (${t(YANIT[k.yanit])})`).join("\n");
  const kim = m.ben_duzenleyen
    ? t("Sen düzenliyorsun · {n} davetli, {k} katılıyor", { n: m.katilimcilar.length, k: katilan })
    : t("Düzenleyen: {ad} · {n} kişi", { ad: m.duzenleyen.ad_soyad ?? "?", n: m.katilimcilar.length + 1 });
  const dugmeler = el("div", { class: "dugmeler" });
  const durum = el("span", { class: "hata" });
  if (!m.iptal && !basladi) {
    if (m.ben_duzenleyen) {
      const iptal = el("button", {}, t("İptal et"));
      iptal.addEventListener("click", async () => {
        // İki adımlı onay (tarayıcı iletişim kutusu yok).
        if (!iptal.dataset.emin) {
          iptal.dataset.emin = "1";
          iptal.textContent = t("Emin misin? İptal et");
          return;
        }
        iptal.disabled = true;
        const r = await api("POST", `/agent/meetings/${m.id}/cancel`);
        if (r.durum === 200) yukleToplantilar();
        else (durum.textContent = hata(r, "İptal edilemedi.")), (iptal.disabled = false);
      });
      dugmeler.append(iptal);
    } else {
      for (const [yanit, metin] of [["KATILIYOR", "Katılıyorum"], ["KATILMIYOR", "Katılmıyorum"]]) {
        const b = el("button", { class: m.yanitim === yanit ? "ana" : "" }, t(metin));
        b.addEventListener("click", async () => {
          b.disabled = true;
          const r = await api("POST", `/agent/meetings/${m.id}/answer`, { yanit });
          if (r.durum === 200) yukleToplantilar();
          else (durum.textContent = hata(r, "Yanıt gönderilemedi.")), (b.disabled = false);
        });
        dugmeler.append(b);
      }
    }
  }
  const sinif = m.iptal ? "iptal" : !m.ben_duzenleyen && m.yanitim === "BEKLIYOR" ? "davet" : "";
  return el("div", { class: `toplanti ${sinif}`, "data-id": m.id },
    el("div", { class: "ust-satir" },
      el("strong", {}, m.baslik ? ham(m.baslik) : t("Toplantı")),
      el("span", { class: "saat" }, `${saatMetni(m.baslangic)}–${saatMetni(m.bitis)}`)),
    el("p", { class: "kim", title: kisiler }, m.iptal ? t("İptal edildi") : kim),
    dugmeler.childElementCount ? dugmeler : null,
    durum);
}

// Yeni toplantı formu
let kisiler = null;
let kisiHatasi = null;
const secili = new Set();
const saatDegeri = (dk) => `${String(Math.floor(dk / 60)).padStart(2, "0")}:${String(dk % 60).padStart(2, "0")}`;
async function formuHazirla() {
  if (!$("t-gun").options.length) {
    // 30 gün; saatler 07:00–20:00 (15 dk). Varsayılan: en az 15 dk sonraki ilk yarım saat, listenin
    // içinde kalacak biçimde (sabah 07:00'den önce 07:00); 17:00'den sonra yarın 10:00.
    for (let i = 0; i < 30; i++) {
      const d = new Date();
      d.setDate(d.getDate() + i);
      const gun = yerelGun(d.toISOString());
      $("t-gun").append(el("option", { value: gun }, i === 0 ? `${t("Bugün")} · ${gunMetni(d)}` : i === 1 ? `${t("Yarın")} · ${gunMetni(d)}` : gunMetni(d)));
    }
    for (let dk = 7 * 60; dk <= 20 * 60; dk += 15) {
      const s = saatDegeri(dk);
      $("t-saat").append(el("option", { value: s }, saatMetni(new Date(`2026-01-05T${s}:00`))));
    }
    const simdi = new Date();
    const sonraki = Math.max(7 * 60, Math.ceil((simdi.getHours() * 60 + simdi.getMinutes() + 15) / 30) * 30);
    if (sonraki > 17 * 60) {
      $("t-gun").selectedIndex = 1;
      $("t-saat").value = "10:00";
    } else {
      $("t-saat").value = saatDegeri(sonraki);
    }
  }
  if (kisiler === null) {
    // Alınamazsa liste boş kalır ve form bir sonraki açılışta yeniden dener.
    const r = await api("GET", "/agent/people");
    if (r.durum === 200) kisiler = r.govde.kisiler;
    else kisiHatasi = r;
  }
  kisileriCiz();
}

/** Seçili sayısı ve sınır: sınıra gelince seçilmemiş kutular kilitlenir. */
function seciliGuncelle() {
  $("t-secili").textContent = secili.size ? t("{n}/{max} kişi seçildi", { n: secili.size, max: EN_FAZLA_DAVETLI }) : "";
  for (const k of $("t-kisiler").querySelectorAll("input[type=checkbox]")) k.disabled = !k.checked && secili.size >= EN_FAZLA_DAVETLI;
}

function kisileriCiz() {
  const ara = $("t-ara").value.trim().toLocaleLowerCase("tr");
  const uyan = (kisiler ?? []).filter((k) => secili.has(k.employee_id) || !ara || `${k.ad_soyad ?? ""} ${k.eposta ?? ""}`.toLocaleLowerCase("tr").includes(ara));
  uyan.sort((a, b) => Number(secili.has(b.employee_id)) - Number(secili.has(a.employee_id)));
  $("t-kisiler").replaceChildren(
    ...(uyan.length
      ? uyan.slice(0, 60).map((k) => {
          const kutu = el("input", { type: "checkbox", checked: secili.has(k.employee_id) });
          kutu.addEventListener("change", () => {
            kutu.checked ? secili.add(k.employee_id) : secili.delete(k.employee_id);
            seciliGuncelle();
          });
          return el("label", {}, kutu, ham(k.ad_soyad ?? k.eposta ?? "?"), k.eposta ? el("small", {}, ham(k.eposta)) : null);
        })
      : [el("div", { class: "bos" }, kisiler === null ? hata(kisiHatasi, "Kişi listesi alınamadı.") : t("Eşleşen kişi yok."))]),
  );
  seciliGuncelle();
}
$("t-ara").addEventListener("input", kisileriCiz);

$("yeni-toplanti").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("t-hata").textContent = "";
  $("t-tamam").textContent = "";
  if (secili.size === 0) return ($("t-hata").textContent = t("En az bir katılımcı seç."));
  const baslangic = new Date(yerelAn($("t-gun").value, $("t-saat").value));
  if (!$("t-gun").value || !$("t-saat").value || Number.isNaN(baslangic.getTime())) return ($("t-hata").textContent = t("Gün ve saat seç."));
  if (baslangic < new Date(Date.now() - 5 * 60_000)) return ($("t-hata").textContent = t("Geçmiş bir saate toplantı planlanamaz."));
  const bitis = new Date(baslangic.getTime() + Number($("t-sure").value) * 60_000);
  // Düğme ne olursa olsun yeniden açılır (önceden bir hata düğmeyi kilitli bırakabiliyordu).
  $("t-planla").disabled = true;
  let r;
  try {
    r = await api("POST", "/agent/meetings", {
      baslik: $("t-baslik").value.trim() || null,
      baslangic: baslangic.toISOString(),
      bitis: bitis.toISOString(),
      katilimcilar: [...secili],
    });
  } finally {
    $("t-planla").disabled = false;
  }
  if (r.durum !== 201) return ($("t-hata").textContent = hata(r, "Toplantı planlanamadı."));
  secili.clear();
  $("t-baslik").value = "";
  $("t-ara").value = "";
  kisileriCiz();
  $("t-tamam").textContent = t("Planlandı; {n} kişiye davet gönderildi.", { n: r.govde.katilimcilar.length });
  yukleToplantilar();
});

// ───────────── İzinler ─────────────

const DURUM = { BEKLIYOR: ["onay bekliyor", "uyari"], ONAYLANDI: ["onaylandı", "onay"], REDDEDILDI: ["reddedildi", "ret"], IPTAL: ["iptal", "gri"] };
const gunSayisi = (n) => sayiMetni(n);
const gunN = (n) => t("{n} gün", { n: gunSayisi(n) });
const saatN = (sn) => t("{n} sa", { n: Math.round(sn / 3600) });
/** İzin aralığı; iş günü 05:00'te başlar, bitiş 05:00 ise son gün bir önceki gündür. */
function aralik(bas, bit) {
  const b = new Date(bas), s = new Date(new Date(bit).getTime() - 5 * 3600_000 - 1);
  if (yerelGun(b.toISOString()) === yerelGun(s.toISOString())) {
    const tumGun = b.getHours() === 5 && new Date(bit).getHours() === 5;
    return tumGun ? gunMetni(b) : `${gunMetni(b)} ${saatMetni(bas)}–${saatMetni(bit)}`;
  }
  return `${kisaTarihMetni(b)} – ${kisaTarihMetni(s)}`;
}

async function yukleIzinler() {
  const r = await api("GET", "/agent/leave");
  if (r.durum !== 200) {
    // Eldeki liste kalır; hiç alınamadıysa "talebin yok" denmez.
    durumYaz(r, "İzinler alınamadı.");
    if (!$("izin-listesi").childElementCount) $("izin-listesi").replaceChildren(el("div", { class: "bos" }, hata(r, "İzinler alınamadı.")));
    return;
  }
  durumYaz(null);
  const { izinler, bakiye_gun, bakiye_sonrasi_gun } = r.govde;
  const bekleyen = izinler.filter((i) => i.durum === "BEKLIYOR").length;
  $("izin-kpi").replaceChildren(
    kpi(gunN(bakiye_gun), t("kalan yıllık izin")),
    kpi(gunN(bakiye_sonrasi_gun), t("bekleyen talepler onaylanırsa")),
    kpi(String(bekleyen), t("onay bekleyen talep"), bekleyen ? "sari" : ""),
  );
  const sirali = [...izinler].sort((a, b) => b.baslangic.localeCompare(a.baslangic));
  $("izin-listesi").replaceChildren(
    ...(sirali.length
      ? sirali.map((i) => {
          const [metin, sinif] = DURUM[i.durum] ?? ["", "gri"];
          return el("div", { class: "satir", title: [i.not_metni, i.karar_gerekcesi].filter(Boolean).join("\n") || null },
            el("span", { class: "baslik" }, el("strong", {}, i.tur ?? t("İzin")), " · ", aralik(i.baslangic, i.bitis)),
            i.dusulen_gun ? el("span", { class: "sure" }, gunN(i.dusulen_gun)) : null,
            el("span", { class: `etiket ${sinif}` }, t(metin)));
        })
      : [el("div", { class: "bos" }, t("Henüz izin talebin yok."))]),
  );
}

// ───────────── Bu hafta (Bugün sekmesinde) ─────────────
// Web'deki "Haftam": haftanın net çalışması, beklenen süre ve günler. Gün özeti 30 sn'de bir yenilenir;
// hafta 5 dakikada bir yeter.

let haftaZamani = 0;
async function yukleHafta() {
  if (Date.now() - haftaZamani < 5 * 60_000) return;
  const r = await api("GET", "/agent/web/me/week");
  // Eski sunucuda ya da eski ajanda bu yol yok: bölüm görünmez, hata da yazılmaz.
  if (r.durum !== 200) return;
  haftaZamani = Date.now();
  const { gunler, toplam } = r.govde;
  $("hafta").hidden = false;
  $("hafta-net").textContent = sure(toplam.net_calisma_sn);
  $("hafta-beklenen").textContent = toplam.beklenen_sn ? t("net çalışma · beklenen {s}", { s: sure(toplam.beklenen_sn) }) : t("net çalışma");
  const oran = toplam.beklenen_sn ? toplam.net_calisma_sn / toplam.beklenen_sn : 0;
  $("hafta-cubuk").firstElementChild.style.width = `${Math.min(100, oran * 100)}%`;
  const gunAdi = new Intl.DateTimeFormat(tercih.bolge, { weekday: "short" });
  $("hafta-gunler").replaceChildren(...gunler.map((g) => {
    const izin = KISA[g.gun_durumu];
    const deger = g.net_calisma_sn ? sure(g.net_calisma_sn) : izin ? t(izin) : "—";
    return el("div", {
      class: `hafta-gun${g.tarih === bugun ? " bugun" : ""}${izin && !g.net_calisma_sn ? " izin" : ""}`,
      title: `${tarihMetni(g.tarih)}${GUN[g.gun_durumu] ? ` · ${t(GUN[g.gun_durumu])}` : ""}`,
    }, el("span", {}, ham(gunAdi.format(new Date(`${g.tarih}T12:00:00`)))), el("b", {}, ham(deger)));
  }));
}

// ───────────── Onaylar ─────────────
// Web panelindeki onay kuyruğu: izin, zaman düzeltmesi, fazla çalışma, saha bildirimi ve serbest uzmanların
// iş beyanları. Sunucu web rotalarını cihaz kimliğiyle verir (/agent/web/...); kimin neye karar verebileceği
// web'deki gibi sunucuda belirlenir. Sekme yalnızca karar vermen beklenen talep varken görünür.

const ONAY_KUYRUKLARI = [
  ["izinler", "/agent/web/leave-requests?bekleyen=true"],
  ["duzeltmeler", "/agent/web/corrections?bekleyen=true"],
  ["haftalar", "/agent/web/overtime?bekleyen=true"],
  ["saha_gunleri", "/agent/web/field-days?bekleyen=true"],
  ["beyanlar", "/agent/web/declarations"],
];
const DUZELTME_TURU = { SINIFLANDIRMA: "Sınıflandırma", GOREV: "Göreve yazma", SAHA: "Müşterideydim", MESAI: "Geliş / çıkış saati" };
const KATEGORI_ADI = {
  GOREV: "görev", TOPLANTI: "toplantı", GOREVSIZ: "görevsiz aktif", MOLA: "mola", SAHA: "saha", DIGER: "diğer", ACIKLANMAMIS: "açıklanmamış",
};
const kisiAdi = (p) => p.ad_soyad ?? p.crm_personel_id ?? "—";
const saatAraligi = (a) => `${saatMetni(a.baslangic)}–${saatMetni(a.bitis)}`;

/** Düzeltmede istenen değer. */
function istenen(c) {
  const d = c.yeni_deger;
  if (d.tur === "MESAI") {
    return [d.gelis && t("geliş {s}", { s: saatMetni(d.gelis) }), d.cikis && t("çıkış {s}", { s: saatMetni(d.cikis) })].filter(Boolean).join(", ");
  }
  const a = saatAraligi(d.aralik);
  if (d.tur === "SINIFLANDIRMA") return `${a} → ${t(KATEGORI_ADI[d.kategori] ?? d.kategori)}`;
  if (d.tur === "SAHA") return [`${a} ${t("sahada")}`, d.crm_musteri_id && t("müşteri {m}", { m: d.crm_musteri_id }), d.not_metni].filter(Boolean).join(" · ");
  return a;
}
/** Talep açıldığı andaki kayıt: MESAI'de saatler, aralık türlerinde aralığa düşen süre kategori kategori. */
function simdiki(c) {
  const e = c.eski_deger && typeof c.eski_deger === "object" ? c.eski_deger : {};
  const d = c.yeni_deger;
  if (d.tur === "MESAI") {
    const p = [];
    if (d.gelis) p.push(t("geliş {s}", { s: e.gelis ? saatMetni(e.gelis) : t("yok") }));
    if (d.cikis) p.push(t("çıkış {s}", { s: e.cikis ? `${saatMetni(e.cikis)}${e.tahmini_cikis ? ` (${t("tahmini")})` : ""}` : t("yok") }));
    return p.join(", ") || "—";
  }
  if (!Array.isArray(e.zaman_cizelgesi)) return "—";
  const bas = Date.parse(d.aralik.baslangic), bit = Date.parse(d.aralik.bitis);
  const top = new Map();
  for (const z of e.zaman_cizelgesi) {
    const sn = (Math.min(bit, Date.parse(z.bitis)) - Math.max(bas, Date.parse(z.baslangic))) / 1000;
    if (sn > 0) top.set(z.kategori, (top.get(z.kategori) ?? 0) + sn);
  }
  if (!top.size) return t("kayıt yok");
  return [...top].sort((a, b) => b[1] - a[1]).map(([k, sn]) => `${t(KATEGORI_ADI[k] ?? k)} ${sure(sn)}`).join(", ");
}

/** Açık bir gerekçe kutusu varken 30 sn'lik yenileme listeyi yeniden çizmez (yazılan silinmesin). */
const gerekceAcik = () => !!document.querySelector("#onay-listesi .gerekce");

/**
 * Bir onay satırı: kişi, ne istendiği, ayrıntı ve karar düğmeleri. Ret (ve fazla çalışmada kısmi onay)
 * gerekçe ister; gerekçe satırın içinde yazılır.
 */
function onaySatiri({ kisi, ozet, ayrinti = [], yol, govde = {}, fazlaSn = null }) {
  const hataEl = el("div", { class: "hata", role: "alert" });
  const karar = el("div", { class: "karar" });
  const kutu = el("div", { class: "satir onay-satiri" },
    el("div", { class: "baslik" }, el("strong", {}, ham(kisi)), el("div", {}, ...ozet),
      ...ayrinti.filter(Boolean).map((a) => el("small", {}, typeof a === "string" ? ham(a) : a)), hataEl),
    karar);
  const kilit = (k) => { for (const b of kutu.querySelectorAll("button, input")) b.disabled = k; };
  const gonder = async (ek) => {
    kilit(true);
    hataEl.textContent = "";
    const r = await api("POST", yol, { ...govde, ...ek });
    if (r.durum === 200) return yukleOnaylar(true, true);
    kilit(false);
    hataEl.textContent = hata(r, "Karar kaydedilemedi.");
  };
  const dugmeler = () => karar.replaceChildren(...[
    el("button", { class: "kucuk", onclick: () => gerekceIste("red") }, "Reddet"),
    fazlaSn ? el("button", { class: "kucuk", onclick: () => gerekceIste("kismi") }, "Kısmi") : null,
    el("button", { class: "kucuk ana", onclick: () => gonder({ karar: "ONAYLA" }) }, "Onayla"),
  ].filter(Boolean));
  const gerekceIste = (mod) => {
    const gerekce = el("input", { type: "text", maxlength: "500", placeholder: mod === "red" ? "Ret gerekçesi" : "Kısmi onay gerekçesi" });
    const saat = mod === "kismi"
      ? el("input", { type: "text", inputmode: "decimal", value: (Math.round((fazlaSn / 3600) * 4) / 4).toLocaleString(tercih.bolge, { maximumFractionDigits: 2, useGrouping: false }), "aria-label": "Onaylanan (saat)" })
      : null;
    const kismiSn = () => Math.round(Number(saat.value.replace(",", ".")) * 3600);
    const kismiGecerli = () => { const n = kismiSn(); return Number.isFinite(n) && n >= 0 && n < fazlaSn; };
    const tamam = el("button", {
      class: `kucuk ${mod === "red" ? "tehlike" : "ana"}`,
      disabled: true,
      onclick: () => gonder(mod === "red"
        ? { karar: "REDDET", gerekce: gerekce.value.trim() }
        : { karar: "ONAYLA", onaylanan_sn: kismiSn(), gerekce: gerekce.value.trim() }),
    }, mod === "red" ? "Reddet" : "Onayla");
    const denetle = () => (tamam.disabled = !gerekce.value.trim() || (saat !== null && !kismiGecerli()));
    gerekce.addEventListener("input", denetle);
    saat?.addEventListener("input", denetle);
    gerekce.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !tamam.disabled) tamam.click();
      // Esc pencereyi değil yalnızca gerekçe kutusunu kapatır.
      if (e.key === "Escape") { e.preventDefault(); dugmeler(); }
    });
    karar.replaceChildren(el("div", { class: "gerekce" },
      saat ? el("label", {}, "Onaylanan (saat)", saat) : null,
      gerekce,
      el("div", { class: "dugmeler" }, el("button", { class: "kucuk", onclick: dugmeler }, "Vazgeç"), tamam)));
    (saat ?? gerekce).focus();
  };
  dugmeler();
  return kutu;
}

function onayBolumu(baslik, satirlar) {
  if (!satirlar.length) return null;
  return el("div", { class: "onay-bolum" }, el("h2", {}, ham(`${t(baslik)} (${satirlar.length})`)), el("div", { class: "liste" }, ...satirlar));
}

/** Serbest uzmanın bir haftası: kartlar tek tek ya da "Haftayı onayla" ile birlikte onaylanır. */
function beyanHaftasi(beyanlar) {
  const ilk = beyanlar[0];
  const dakikaTop = beyanlar.reduce((n, b) => n + b.dakika, 0);
  const hataEl = el("span", { class: "hata" });
  const hepsi = el("button", { class: "kucuk ana", onclick: async () => {
    hepsi.disabled = true;
    const r = await api("POST", "/agent/web/declarations/approve", { ids: beyanlar.map((b) => b.id) });
    if (r.durum === 200) return yukleOnaylar(true, true);
    hepsi.disabled = false;
    hataEl.textContent = hata(r, "Karar kaydedilemedi.");
  } }, t("Haftayı onayla ({n} kart, {s})", { n: beyanlar.length, s: sure(dakikaTop * 60) }));
  return el("div", { class: "beyan-haftasi" },
    el("div", { class: "grup-ust" },
      el("span", {}, el("strong", {}, ham(kisiAdi(ilk.calisan))), ham(` · ${t("{t} haftası", { t: kisaTarihMetni(`${ilk.hafta}T12:00:00`) })}`)),
      hataEl, beyanlar.length > 1 ? hepsi : null),
    ...beyanlar.map((b) => onaySatiri({
      kisi: b.gorev.baslik,
      ozet: [b.dakika ? sure(b.dakika * 60) : "", b.teslim ? ` · ${t("Teslim · IP devri {v}", { v: b.ip_devri_surum ?? "—" })}` : ""].filter(Boolean).map(ham),
      ayrinti: [b.not_metni],
      yol: `/agent/web/declarations/${b.id}/decision`,
    })));
}

let onayCizildi = false;
/**
 * Kuyrukları alır, sekme rozetini günceller; `ciz` ya da sekme açıksa listeyi de çizer. Bir karardan sonra
 * (`zorla`) liste gerekçe kutusu açık olsa da yeniden çizilir.
 */
async function yukleOnaylar(ciz = etkin === "onaylar", zorla = false) {
  const yanitlar = await Promise.all(ONAY_KUYRUKLARI.map(([, yol]) => api("GET", yol)));
  const bozuk = yanitlar.find((r) => r.durum !== 200);
  if (bozuk) {
    // Eski sunucu ya da eski ajan (yol yok) ya da geçici hata: sekme açık değilse sessizce gizli kalır.
    if (etkin === "onaylar") {
      durumYaz(bozuk, "Onay bekleyen talepler alınamadı.");
      if (!onayCizildi) $("onay-listesi").replaceChildren(el("div", { class: "bos" }, hata(bozuk, "Onay bekleyen talepler alınamadı.")));
    }
    return;
  }
  const v = Object.fromEntries(ONAY_KUYRUKLARI.map(([ad], i) => [ad, (yanitlar[i].govde[ad] ?? []).filter((x) => x.karar_verebilir)]));
  const sayi = Object.values(v).reduce((n, l) => n + l.length, 0);
  $("onay-sayisi").hidden = sayi === 0;
  $("onay-sayisi").textContent = String(sayi);
  $("onay-sekme").hidden = sayi === 0 && etkin !== "onaylar";
  if (!ciz || (!zorla && gerekceAcik() && etkin === "onaylar")) return;
  if (etkin === "onaylar") durumYaz(null);
  onayCizildi = true;

  const beyanGruplari = new Map();
  for (const b of v.beyanlar) {
    const k = `${b.calisan.employee_id}:${b.hafta}`;
    beyanGruplari.set(k, [...(beyanGruplari.get(k) ?? []), b]);
  }
  const bolumler = [
    onayBolumu("İzin talepleri", v.izinler.map((i) => onaySatiri({
      kisi: kisiAdi(i.calisan),
      ozet: [el("strong", {}, i.tur ? ham(i.tur) : t("İzin")), ham(` · ${aralik(i.baslangic, i.bitis)}`), i.dusulen_gun != null ? ham(` · ${gunN(i.dusulen_gun)}`) : null],
      ayrinti: [i.not_metni],
      yol: `/agent/web/leave-requests/${i.id}/decision`,
    }))),
    onayBolumu("Zaman düzeltmeleri", v.duzeltmeler.map((c) => onaySatiri({
      kisi: kisiAdi(c.calisan),
      ozet: [el("strong", {}, t(DUZELTME_TURU[c.tur] ?? c.tur)), ham(` · ${tarihMetni(c.tarih)}`)],
      ayrinti: [`${t("Şimdi")}: ${simdiki(c)}`, `${t("İstenen")}: ${istenen(c)}`, c.gerekce],
      yol: `/agent/web/corrections/${c.id}/decision`,
    }))),
    onayBolumu("Fazla çalışma", v.haftalar.map((h) => onaySatiri({
      kisi: kisiAdi(h.calisan),
      ozet: [ham(t("{t} haftası", { t: kisaTarihMetni(`${h.hafta}T12:00:00`) })), ham(` · ${t("45 saati aşan {s}", { s: sure(h.fazla_sn) })}`)],
      ayrinti: [
        t("Net çalışma {s}", { s: sure(h.net_calisma_sn) }),
        h.karar && t("Hesap değişti: önceki karar {s} üzerinden", { s: sure(h.karar.hesaplanan_sn) }),
      ],
      yol: "/agent/web/overtime/decision",
      govde: { employee_id: h.calisan.employee_id, hafta: h.hafta },
      fazlaSn: h.fazla_sn,
    }))),
    onayBolumu("Saha bildirimleri", v.saha_gunleri.map((s) => onaySatiri({
      kisi: kisiAdi(s.calisan),
      ozet: [ham(aralik(s.aralik.baslangic, s.aralik.bitis))],
      ayrinti: [s.crm_musteri_id && t("müşteri {m}", { m: s.crm_musteri_id }), s.not_metni],
      yol: `/agent/web/field-days/${s.id}/decision`,
    }))),
    beyanGruplari.size
      ? el("div", { class: "onay-bolum" }, el("h2", {}, ham(`${t("İş beyanları")} (${v.beyanlar.length})`)), ...[...beyanGruplari.values()].map(beyanHaftasi))
      : null,
  ].filter(Boolean);
  $("onay-listesi").replaceChildren(...(bolumler.length
    ? bolumler
    : [el("div", { class: "bos" }, t("Bekleyen talep yok. Ekibinden yeni bir talep geldiğinde burada ve bildirimlerinde görünür."))]));
}

// ───────────── Ekip ─────────────
// Web'deki canlı durum: görebildiğin kişilerin şu anki durumu ve bugünkü geliş saati (süre gösterilmez).

const EKIP_DURUMU = {
  AKTIF: ["Aktif", "onay"], TOPLANTIDA: ["Toplantıda", ""], SAHADA: ["Sahada", ""], UZAKTA: ["Uzakta", "uyari"],
  IZINLI: ["İzinli", "gri"], CEVRIMDISI: ["Çevrimdışı", "gri"],
};
const EKIP_SIRASI = Object.keys(EKIP_DURUMU);
let ekipVerisi = null;
$("ekip-ara").addEventListener("input", () => ekipVerisi && ekipCiz());

async function yukleEkip() {
  const [r, k] = await Promise.all([api("GET", "/agent/web/presence/live"), api("GET", "/agent/people")]);
  if (r.durum !== 200) {
    durumYaz(r, "Ekip durumu alınamadı.");
    if (!ekipVerisi) $("ekip-listesi").replaceChildren(el("div", { class: "bos" }, hata(r, "Ekip durumu alınamadı.")));
    return;
  }
  durumYaz(null);
  // Kişi listesi kendini içermez: listede adı olmayan kişi sensin.
  const adlar = new Map((k.durum === 200 ? k.govde.kisiler : []).map((p) => [p.employee_id, p.ad_soyad ?? p.eposta ?? "—"]));
  ekipVerisi = { zaman: r.govde.zaman, kisiler: r.govde.kisiler.map((p) => ({ ...p, ad: adlar.get(p.employee_id) ?? null })) };
  ekipCiz();
}

function ekipCiz() {
  const { zaman, kisiler } = ekipVerisi;
  const sen = t("Sen");
  const sayi = new Map();
  for (const p of kisiler) sayi.set(p.durum, (sayi.get(p.durum) ?? 0) + 1);
  $("ekip-ozet").replaceChildren(
    ...EKIP_SIRASI.filter((d) => sayi.get(d)).map((d) => el("span", { class: `etiket ${EKIP_DURUMU[d][1]}` }, ham(`${t(EKIP_DURUMU[d][0])} · ${sayi.get(d)}`))),
    el("span", { class: "sure" }, ham(t("Güncellendi {s}", { s: saatMetni(zaman) }))),
  );
  $("ekip-ara").hidden = kisiler.length <= 12;
  const ara = $("ekip-ara").value.trim().toLocaleLowerCase(tercih.bolge);
  const sirali = kisiler
    .filter((p) => !ara || (p.ad ?? sen).toLocaleLowerCase(tercih.bolge).includes(ara))
    .sort((a, b) => (a.ad === null ? -1 : b.ad === null ? 1 : 0)
      || EKIP_SIRASI.indexOf(a.durum) - EKIP_SIRASI.indexOf(b.durum)
      || a.ad.localeCompare(b.ad, tercih.bolge));
  $("ekip-listesi").replaceChildren(...(sirali.length
    ? sirali.map((p) => el("div", { class: "satir" },
        el("span", { class: `durum-nokta ${p.durum}`, "aria-hidden": "true" }),
        el("span", { class: "baslik" }, p.ad === null ? el("strong", {}, sen) : ham(p.ad)),
        el("span", { class: "sure" }, p.gelis ? ham(t("Geliş {s}", { s: saatMetni(p.gelis) })) : t("Bugün gelmedi")),
        el("span", { class: `etiket ${EKIP_DURUMU[p.durum]?.[1] ?? "gri"}` }, t(EKIP_DURUMU[p.durum]?.[0] ?? p.durum))))
    : [el("div", { class: "bos" }, kisiler.length ? t("Aramaya uyan kimse yok.") : t("Görebildiğin kimse yok."))]));
}

// ───────────── Takdir ─────────────
// Web'deki Takdir: haftalık jetonla iş arkadaşına gerekçeli kupa, son kupalar ve bu ayın Başarı Puanı.

const KUPA = {
  SORUN_COZME: ["Sorun Çözme", "Bir sorunu çözdü, birinin işini açtı"],
  INOVASYON: ["İnovasyon", "Yeni bir yol, araç ya da fikir getirdi"],
  KRIZ: ["Kriz Kurtarma", "Acil bir durumda işi kurtardı"],
  BILGELIK: ["Bilgelik", ""], MERAK: ["Merak", ""], SINERJI: ["Sinerji", ""], ACIK_GOREV: ["Açık Görev", ""],
};
const KUPA_PUANI = { SORUN_COZME: 10, INOVASYON: 15, KRIZ: 25 };
const KADEME = { BRONZ: "Bronz", GUMUS: "Gümüş", ALTIN: "Altın", SUPERNOVA: "Süpernova" };
let takdirDurumu = null;

function kupaFormuHazirla() {
  if ($("kupa-turu").childElementCount) return;
  $("kupa-turu").append(...Object.keys(KUPA_PUANI).map((k, i) => el("label", { title: t(KUPA[k][1]) },
    el("input", { type: "radio", name: "kupa", value: k, checked: i === 0 }),
    el("span", {}, el("strong", {}, t(KUPA[k][0])), el("small", {}, ham(` +${KUPA_PUANI[k]}`))))));
  for (const id of ["kupa-kisi", "kupa-mesaj"]) $(id).addEventListener("input", kupaDenetle);
  $("kupa-mesaj").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !$("kupa-ver").disabled) $("kupa-ver").click();
  });
  $("kupa-ver").addEventListener("click", kupaVer);
}
function kupaDenetle() {
  const kalan = takdirDurumu?.kalan_jeton ?? 0;
  $("kupa-ver").disabled = !kalan || !$("kupa-kisi").value || $("kupa-mesaj").value.trim().length < 10;
}
async function kupaVer() {
  $("kupa-ver").disabled = true;
  $("kupa-hata").textContent = "";
  const r = await api("POST", "/agent/web/recognitions", {
    alan_id: $("kupa-kisi").value,
    kupa: document.querySelector("#kupa-turu input:checked").value,
    mesaj: $("kupa-mesaj").value.trim(),
  });
  if (r.durum !== 201 && r.durum !== 200) {
    $("kupa-hata").textContent = hata(r, "Kupa verilemedi.");
    return kupaDenetle();
  }
  $("kupa-mesaj").value = "";
  $("kupa-kisi").value = "";
  yukleTakdir();
}

async function yukleTakdir() {
  kupaFormuHazirla();
  const [ben, kisiler, akis, bp] = await Promise.all([
    api("GET", "/agent/web/recognitions/me"),
    $("kupa-kisi").options.length ? null : api("GET", "/agent/web/recognitions/people"),
    api("GET", "/agent/web/recognitions?limit=20"),
    api("GET", "/agent/web/me/achievements"),
  ]);
  const bozuk = [ben, akis].find((r) => r.durum !== 200);
  if (bozuk) {
    durumYaz(bozuk, "Takdir bilgileri alınamadı.");
    if (!takdirDurumu) $("kupa-akisi").replaceChildren(el("div", { class: "bos" }, hata(bozuk, "Takdir bilgileri alınamadı.")));
    return;
  }
  durumYaz(null);
  takdirDurumu = ben.govde;
  const m = ben.govde;
  const verilen = new Map(m.bu_hafta_verilen.map((v) => [v.employee_id, v.adet]));
  if (kisiler?.durum === 200) {
    $("kupa-kisi").replaceChildren(el("option", { value: "" }, "Kime?"),
      ...kisiler.govde.kisiler.map((p) => el("option", { value: p.employee_id },
        ham([p.ad_soyad ?? "—", p.birim].filter(Boolean).join(" · ")))));
  }
  // Bu hafta kişi başı sınıra ulaşılanlar seçilemez.
  for (const o of $("kupa-kisi").options) if (o.value) o.disabled = (verilen.get(o.value) ?? 0) >= m.kisi_basi_haftalik;
  $("kupa-jeton").textContent = m.kalan_jeton
    ? t("Bu hafta {n} kupa hakkın kaldı.", { n: m.kalan_jeton })
    : t("Bu haftaki kupa hakkın bitti; pazartesi yenilenir.");
  kupaDenetle();

  const a = bp.durum === 200 ? bp.govde : null;
  $("takdir-kpi").replaceChildren(...[
    kpi(`${m.kalan_jeton} / ${m.haftalik_jeton}`, t("bu hafta kalan kupa hakkı")),
    kpi(String(m.aldiklarim.bu_ay.adet), t("bu ay aldığın kupa · {n} puan", { n: m.aldiklarim.bu_ay.puan })),
    a ? kpi(sayiMetni(a.toplam_bp), a.kademe ? t("Başarı Puanı · {k}", { k: t(KADEME[a.kademe]) }) : t("bu ayın Başarı Puanı")) : null,
    a?.sonraki ? kpi(sayiMetni(a.sonraki.kalan), t("{k} kademesine kalan", { k: t(KADEME[a.sonraki.kademe]) })) : null,
  ].filter(Boolean));

  const kupalar = akis.govde.kupalar;
  $("kupa-akisi").replaceChildren(...(kupalar.length
    ? kupalar.map((k) => el("div", { class: "satir kupa-satiri", title: k.gizlendi ? t("Gizlendi: {g}", { g: k.gizlendi.gerekce }) : null },
        el("div", { class: "baslik" },
          el("div", {},
            el("span", { class: "etiket" }, ham(`${t(KUPA[k.kupa]?.[0] ?? k.kupa)} +${k.puan}`)), " ",
            k.veren ? ham(`${k.veren.ad_soyad ?? "—"} → `) : null, el("strong", {}, ham(k.alan.ad_soyad ?? "—")),
            k.gizlendi ? el("span", { class: "etiket gri" }, " ", t("gizlendi")) : null),
          el("small", {}, ham(k.mesaj))),
        el("span", { class: "sure" }, ham(zamanMetni(k.zaman)))))
    : [el("div", { class: "bos" }, t("Henüz kupa verilmedi."))]));
}

// ───────────── Ayarlar ─────────────

const BOLGELER = [
  ["tr-TR", "Türkiye"], ["en-US", "Amerika Birleşik Devletleri"], ["en-GB", "Birleşik Krallık"], ["de-DE", "Almanya"],
  ["fr-FR", "Fransa"], ["nl-NL", "Hollanda"], ["es-ES", "İspanya"],
];
const PARALAR = [["TRY", "Türk lirası"], ["USD", "ABD doları"], ["EUR", "Euro"], ["GBP", "İngiliz sterlini"], ["CHF", "İsviçre frangı"]];
let crmBilgisi = null;

function ayarFormuHazirla() {
  if ($("a-bolge").options.length) return;
  for (const [k, ad] of BOLGELER) $("a-bolge").append(el("option", { value: k }, `${t(ad)} (${k})`));
  for (const [k, ad] of PARALAR) $("a-para").append(el("option", { value: k }, `${k} — ${t(ad)}`));
  for (const id of ["a-dil", "a-bolge", "a-saat", "a-hafta", "a-para"]) $(id).addEventListener("change", ayarOnizleme);
}
const formdaki = () => ({
  dil: $("a-dil").value,
  bolge: $("a-bolge").value,
  saat_sistemi: Number($("a-saat").value),
  para_birimi: $("a-para").value,
  hafta_baslangici: Number($("a-hafta").value),
});
function formaYaz(p) {
  $("a-dil").value = p.dil;
  $("a-bolge").value = p.bolge;
  $("a-saat").value = String(p.saat_sistemi);
  $("a-para").value = p.para_birimi;
  $("a-hafta").value = String(p.hafta_baslangici);
}

/** Seçilen (henüz kaydedilmemiş) değerlerle örnek tarih, saat, sayı ve para. */
function ayarOnizleme() {
  const p = formdaki();
  const ornek = new Date(2026, 11, 3, 14, 30);
  const satir = (etiket, deger) => [el("dt", {}, t(etiket)), el("dd", {}, deger)];
  $("a-onizleme").replaceChildren(
    ...satir("Tarih", new Intl.DateTimeFormat(p.bolge, { dateStyle: "full" }).format(ornek)),
    ...satir("Kısa tarih", new Intl.DateTimeFormat(p.bolge, { dateStyle: "short" }).format(ornek)),
    ...satir("Saat", saatBicimi(p).format(ornek)),
    ...satir("Sayı", (1234.5).toLocaleString(p.bolge)),
    ...satir("Para", paraMetni(1234.56, p)),
    ...satir("Hafta", haftaGunleri(p).join(" ")),
  );
}

function crmBilgisiYaz(crm) {
  if (!crm) return;
  const ulke = (() => {
    try {
      return new Intl.DisplayNames([tercih.dil], { type: "region" }).of(crm.ulke);
    } catch {
      return crm.ulke;
    }
  })();
  const fark = new Intl.DateTimeFormat("en-GB", { timeZone: crm.saat_dilimi, timeZoneName: "longOffset" })
    .formatToParts(new Date()).find((x) => x.type === "timeZoneName")?.value ?? "";
  const satir = (etiket, deger) => [el("dt", {}, t(etiket)), el("dd", {}, deger)];
  // Mesai (personel kartı): saatler tercih edilen saat biçimiyle, çalışma günleri kısa adlarıyla (Pzt–Cum).
  const m = crm.mesai;
  const gunKisa = new Intl.DateTimeFormat(tercih.bolge, { weekday: "short" });
  const gunAdi = (n) => gunKisa.format(new Date(2026, 10, 1 + (n % 7), 12)); // 1 Kasım 2026 Pazar
  const g = [...(m?.gunler ?? [])].sort((a, b) => a - b);
  const ardisik = g.length > 2 && g.every((x, i) => i === 0 || x === g[i - 1] + 1);
  const gunler = !g.length ? "—" : ardisik ? `${gunAdi(g[0])}–${gunAdi(g.at(-1))}` : g.map(gunAdi).join(", ");
  const saatYaz = (ss) => saatMetni(new Date(`${bugunYerel()}T${ss}:00`).toISOString());
  const saatler = m?.esnek ? t("Esnek mesai") : m?.baslangic && m?.bitis ? `${saatYaz(m.baslangic)} – ${saatYaz(m.bitis)}` : "—";
  $("a-crm").replaceChildren(
    ...(m ? [...satir("Mesai saatleri", saatler), ...satir("Çalışma günleri", gunler)] : []),
    ...(m?.mola_dk != null ? satir("Günlük mola hakkı", t("{n} dk", { n: m.mola_dk })) : []),
    ...satir("Ülke", ulke),
    ...satir("Saat dilimi", `${crm.saat_dilimi} (${fark.replace("GMT", "UTC")})`),
    ...satir("Ofis", crm.ofis ?? "—"),
  );
}

async function yukleAyarlar() {
  ayarFormuHazirla();
  formaYaz(tercih);
  ayarOnizleme();
  crmBilgisiYaz(crmBilgisi);
  const y = await tercihleriYenile();
  if (!y) {
    $("a-hata").textContent = t("Ayarlar şu an yenilenemedi; son bilinen ayarlar gösteriliyor.");
    return;
  }
  $("a-hata").textContent = "";
  crmBilgisi = y.govde.crm;
  crmBilgisiYaz(crmBilgisi);
  if (y.degisti) {
    formaYaz(tercih);
    ayarOnizleme();
  }
}

$("ayar-formu").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("a-hata").textContent = "";
  $("a-tamam").textContent = "";
  const yeni = formdaki();
  const dilDegisti = yeni.dil !== tercih.dil;
  $("a-kaydet").disabled = true;
  const r = await api("PUT", "/agent/preferences", yeni);
  $("a-kaydet").disabled = false;
  if (r.durum !== 200) return ($("a-hata").textContent = hata(r, "Ayarlar kaydedilemedi."));
  tercihKaydet(r.govde.tercihler);
  // Bütün metinler ve biçimler yeni ayarlarla çizilsin: pencere Ayarlar sekmesinde yeniden yüklenir.
  sessionStorage.setItem("gtts.sekme", "ayarlar");
  sessionStorage.setItem("gtts.kaydedildi", dilDegisti ? "dil" : "1");
  location.reload();
});

// ───────────── Başlangıç ─────────────

tercihYaniti.then((y) => y && (crmBilgisi = y.govde.crm));
const yenidenYuklendi = sessionStorage.getItem("gtts.sekme");
sessionStorage.removeItem("gtts.sekme");
sekmeAc(yenidenYuklendi ?? (yukleyiciler[veri.sekme] ? veri.sekme : "bugun"));
if (sessionStorage.getItem("gtts.kaydedildi")) {
  sessionStorage.removeItem("gtts.kaydedildi");
  $("a-tamam").textContent = t("Ayarlar kaydedildi; bütün cihazlarında geçerli.");
}
if (etkin !== "bugun") yenileBugun();
canYukle();
if (etkin !== "onaylar") yukleOnaylar();
// Onay kuyruğu: sekme açıkken 30 sn'de, kapalıyken 2 dakikada bir (yalnızca rozet ve sekmenin görünürlüğü).
let tur = 0;
setInterval(() => {
  canYukle();
  tur++;
  if (etkin === "bugun") yenileBugun();
  else if (etkin === "gecmis") yukleSaatlerim();
  else if (etkin === "toplantilar") toplantilariAl();
  else if (etkin === "ekip") yukleEkip();
  if (etkin === "onaylar" || tur % 4 === 0) yukleOnaylar();
}, 30_000);
