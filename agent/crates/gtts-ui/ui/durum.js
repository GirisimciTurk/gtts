// GTTS uygulama penceresi: Bugün · Geçmiş · Toplantılar · İzinler · Ayarlar. Tepsi simgesine tıklayınca açılır.
// Metinler Türkçe yazılır ve t() ile seçili dile çevrilir (ceviri.js).
import {
  api, pencereVerisi, saatMetni, sure, tarihMetni, gunMetni, sonuc, el, yerelAn, bugunYerel,
  t, tercih, tercihHazir, tercihKaydet, tercihleriYenile, saatBicimi, paraMetni, sayiMetni, haftaGunleri, ayMetni, kisaTarihMetni,
} from "./ortak.js";
const { invoke } = window.__TAURI__.core;
const $ = (id) => document.getElementById(id);

// Pencere verisi (tepsi verir): { toplanti: true } toplantı açıksa; { sekme } açılacak sekme.
const veri = (await pencereVerisi()) ?? {};
// Sunucudaki tercihler ve sabit metinlerin çevirisi ortak.js açılışında yapılır.
const tercihYaniti = tercihHazir;
if (veri.toplanti) $("toplanti-dugme").textContent = t("Toplantı bitti");

// Kısayollar tepsiye "ne açılsın" diye döner; pencereyi tepsi açar, bu pencere kapanır.
for (const b of document.querySelectorAll("[data-ac]")) b.addEventListener("click", () => sonuc({ ac: b.dataset.ac }));
addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("can-paneli").hidden) canAc(false);
  else invoke("kapat");
});

const GUN = {
  RAPORLU: "Raporlu", TATIL: "Resmi tatil", IZIN: "İzinli", YARIM_GUN_TATIL: "Yarım gün tatil",
  YARIM_GUN_IZIN: "Yarım gün izin", SAATLIK_IZIN: "Saatlik izin", SAHA: "Saha günü", HAFTA_TATILI: "Hafta tatili",
};
const KISA = { RAPORLU: "Rapor", TATIL: "Tatil", IZIN: "İzin", YARIM_GUN_TATIL: "½ tatil", YARIM_GUN_IZIN: "½ izin", SAHA: "Saha" };
const IZIN_GIBI = new Set(["RAPORLU", "TATIL", "IZIN", "YARIM_GUN_TATIL", "YARIM_GUN_IZIN"]);
const bugun = bugunYerel();

function hata(r, varsayilan) {
  if (r.durum === 0) return t("Sunucuya ulaşılamadı; değerler güncel değil.");
  return r.govde?.hata ?? r.govde?.message ?? t(varsayilan);
}

// ───────────── Sekmeler ─────────────

const yukleyiciler = { bugun: yenileBugun, gecmis: yukleGecmis, toplantilar: yukleToplantilar, izinler: yukleIzinler, ayarlar: yukleAyarlar };
let etkin = "bugun";
function sekmeAc(ad) {
  etkin = ad;
  for (const b of document.querySelectorAll("[data-sekme]")) b.setAttribute("aria-selected", String(b.dataset.sekme === ad));
  for (const s of document.querySelectorAll(".sekme")) s.hidden = s.id !== ad;
  yukleyiciler[ad]();
}
for (const b of document.querySelectorAll("[data-sekme]")) b.addEventListener("click", () => sekmeAc(b.dataset.sekme));

// ───────────── Bugün ─────────────

function kayitDurumu(s) {
  const k = $("kayit");
  k.className = "kayit";
  if (!s) return ($("kayit-metni").textContent = t("Ajan servisi çalışmıyor"));
  if (!s.toplaniyor) return ($("kayit-metni").textContent = t("Kayıt yapılmıyor"));
  if (!s.sunucuya_bagli) {
    k.classList.add("cevrimdisi");
    return ($("kayit-metni").textContent = t("Çevrimdışı — kayıtlar cihazda bekliyor"));
  }
  k.classList.add("acik");
  $("kayit-metni").textContent = t("Kayıt yapılıyor");
}

async function yenileBugun() {
  const s = await invoke("ajan_durumu").catch(() => null);
  kayitDurumu(s);
  $("basla").hidden = !(s && s.sahiplik === "KISISEL" && !s.toplaniyor);

  const r = await api("GET", "/agent/day/bugun/summary");
  if (r.durum !== 200) {
    $("hata").textContent = hata(r, "Gün özeti alınamadı.");
  } else {
    $("hata").textContent = "";
    const o = r.govde.ozet;
    $("tarih").textContent = tarihMetni(o.tarih) + (GUN[o.gun_durumu] ? ` · ${t(GUN[o.gun_durumu])}` : "");
    $("net").textContent = sure(o.net_calisma_sn);
    $("beklenen").textContent = o.beklenen_sn ? t("net çalışma · beklenen {s}", { s: sure(o.beklenen_sn) }) : t("net çalışma");
    const oran = o.beklenen_sn ? o.net_calisma_sn / o.beklenen_sn : 0;
    $("cubuk").firstElementChild.style.width = `${Math.min(100, oran * 100)}%`;
    $("cubuk").classList.toggle("asim", o.gunluk_sinir_asildi || oran > 1);
    $("gelis").textContent = o.gelis ? saatMetni(o.gelis) : t("henüz yok");
    $("cikis").textContent = o.devam_ediyor ? t("gün devam ediyor") : o.cikis ? saatMetni(o.cikis) + (o.tahmini_cikis ? ` ${t("(tahmini)")}` : "") : "—";
    $("toplanti").textContent = sure(o.toplanti_sn);
    // Mola hakkı tanımlıysa kalan (ya da aşılan) süre de görünür; tanımlı değilse yalnızca kullanılan.
    const hak = r.govde.mola_hakki_sn;
    const kalan = hak == null ? null : hak - o.mola_sn;
    $("mola").replaceChildren(
      sure(o.mola_sn),
      ...(kalan == null
        ? []
        : [" ", el("span", { class: kalan >= 0 ? "etiket gri" : "etiket uyari" },
            kalan >= 0 ? t("kalan {s}", { s: sure(kalan) }) : t("{s} aşıldı", { s: sure(-kalan) }))]),
    );
    $("aciklanmamis").textContent = sure(o.aciklanmamis_sn);
    $("plan-uyari").hidden = !(!r.govde.plan_girildi && !r.govde.gun_kapandi && o.gun_durumu === "NORMAL" && o.gelis);
  }

  // Bugünkü toplantılar (iptal edilmemiş, reddedilmemiş).
  const liste0 = await toplantilariAl();
  const bugunkuler = (liste0 ?? []).filter((m) => !m.iptal && m.yanitim !== "KATILMIYOR" && yerelGun(m.baslangic) === bugun);
  $("bugun-toplantilar").replaceChildren(
    ...(bugunkuler.length
      ? bugunkuler.map((m) =>
          el("div", { class: "satir" },
            el("span", { class: "sure" }, `${saatMetni(m.baslangic)}–${saatMetni(m.bitis)}`),
            el("span", { class: "baslik" }, m.baslik ?? t("Toplantı")),
            m.yanitim === "BEKLIYOR" ? el("span", { class: "etiket uyari" }, t("yanıt bekliyor")) : null))
      : [el("div", { class: "bos" }, t("Bugün planlı toplantı yok."))]),
  );

  await isleriYukle();
  $("guncelleme").textContent = t("Son güncelleme {s}", { s: saatMetni(new Date().toISOString()) });
}

// ───────────── Günlük işlerim ─────────────
// Sabah planındaki işler madde madde (yöneticinin atadıkları önce). Yapılan iş tıklanınca hemen
// işaretlenir: sunucu göreve ve akşam raporuna yazar; gün kapanana kadar geri alınabilir.

let isIstekleri = 0; // işaretleme sürerken 30 sn'lik yenileme listeyi eski hâliyle çizmesin

async function isleriYukle() {
  const r = await api("GET", "/agent/day/bugun/work");
  if (isIstekleri) return;
  if (r.durum === 0 && $("isler").childElementCount) return; // çevrimdışı: son liste kalsın
  isleriCiz(r);
}

function isleriCiz(r) {
  const liste = $("isler");
  const w = r.durum === 200 ? r.govde : null;
  $("is-sayac").hidden = !w?.isler.length;
  $("is-ekle").hidden = !w?.plan_girildi || w.gun_kapali;
  if (!w) return liste.replaceChildren(el("div", { class: "bos" }, hata(r, "İşler alınamadı.")));
  if (!w.plan_girildi) {
    const b = el("button", { class: "ana" }, "İşlerimi gir");
    b.addEventListener("click", () => sonuc({ ac: "plan" }));
    return liste.replaceChildren(el("div", { class: "bos" }, t("Bugünkü işlerini sabah planında madde madde gir; burada yaptıkça işaretlersin."), el("br"), b));
  }
  const yapilan = w.isler.filter((i) => i.tamamlandi).length;
  $("is-sayac").textContent = t("{a}/{b} yapıldı", { a: yapilan, b: w.isler.length });
  liste.replaceChildren(...w.isler.map((i) => {
    const kutu = el("input", { type: "checkbox", checked: i.tamamlandi, disabled: w.gun_kapali });
    kutu.addEventListener("change", () => isaretle(i, kutu));
    return el("label", { class: i.tamamlandi ? "satir yapildi" : "satir", title: i.tamamlanma_zamani ? t("{s} yapıldı", { s: saatMetni(i.tamamlanma_zamani) }) : null },
      kutu,
      el("span", { class: "baslik" }, i.baslik),
      i.atandi ? el("span", { class: "etiket" }, t("{ad} atadı", { ad: i.atayan?.ad_soyad ?? t("Yönetici") })) : null);
  }));
  if (w.gun_kapali) liste.append(el("div", { class: "bos" }, t("Gün kapandı; işaretler değişmez.")));
}

async function isaretle(is, kutu) {
  const satir = kutu.closest(".satir");
  satir.classList.toggle("yapildi", kutu.checked); // hemen görünsün; sunucu yanıtıyla yeniden çizilir
  kutu.disabled = true;
  isIstekleri++;
  const r = await api("PUT", `/agent/day/bugun/work/${is.task_id}`, { tamamlandi: kutu.checked });
  isIstekleri--;
  if (r.durum === 200) {
    $("hata").textContent = "";
    if (!isIstekleri) isleriCiz(r);
    return;
  }
  kutu.checked = !kutu.checked;
  satir.classList.toggle("yapildi", kutu.checked);
  kutu.disabled = false;
  $("hata").textContent = hata(r, "İş işaretlenemedi.");
}

// ───────────── Bildirim çanı ─────────────
// Son 30 günün bildirimleri; okunmamışlar mavi noktalı. Tıklanan bildirim okundu sayılır (tepside de bir
// daha gösterilmez). Rozet okunmamış sayısıdır; pencere açıkken 30 sn'de bir yenilenir.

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

function canCiz() {
  const liste = $("can-liste");
  if (!canVerisi) return;
  if (!canVerisi.bildirimler.length) {
    liste.replaceChildren(el("p", { class: "bos" }, t("Son 30 günde hiç bildirim gelmedi.")));
    return;
  }
  liste.replaceChildren(...canVerisi.bildirimler.map((n) => {
    const oge = el("div", { class: `can-oge${n.okundu ? "" : " okunmadi"}`, title: n.okundu ? "" : t("Okundu saymak için tıkla") },
      el("span", { class: "isaret" }),
      el("strong", {}, n.baslik),
      el("time", { datetime: n.olusturma, title: `${tarihMetni(yerelGun(n.olusturma))} ${saatMetni(n.olusturma)}` }, zamanMetni(n.olusturma)),
      n.govde ? el("p", {}, n.govde) : null);
    if (!n.okundu) oge.addEventListener("click", () => okunduSay({ idler: [n.id] }));
    return oge;
  }));
}

async function canYukle() {
  const r = await api("GET", "/agent/notifications/inbox");
  if (r.durum !== 200) {
    if (!canPaneli.hidden) $("can-liste").replaceChildren(el("p", { class: "hata" }, hata(r, "Bildirimler yüklenemedi.")));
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

async function yukleGecmis() {
  $("ay-adi").textContent = ayAdi(ay);
  $("ay-ileri").disabled = ay >= bugun.slice(0, 7);
  const r = await api("GET", `/agent/history?ay=${ay}`);
  if (r.durum !== 200) {
    $("hata").textContent = hata(r, "Geçmiş alınamadı.");
    return;
  }
  $("hata").textContent = "";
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
  $("gun-detay").replaceChildren(el("div", { class: "bos" }, t("Ayrıntı için bir güne tıklayın. Geliş ya da çıkış yanlışsa oradan düzeltme isteyebilirsiniz.")));
  const secilecek = hucreler.find((h) => h.dataset?.tarih === seciliGun && !h.disabled);
  if (secilecek) secilecek.click();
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
  if (g.gec_dk) notlar.push(t("{n} dk geç geldiniz", { n: g.gec_dk }));
  if (g.erken_dk) notlar.push(t("{n} dk erken çıktınız", { n: g.erken_dk }));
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
    el("p", { class: "sure genis" }, t("Talep yöneticinize gider; onaylanınca bu günün gecikme ve devamsızlık bilgisi yeni saatlere göre hesaplanır. Ajanın kaydı silinmez.")));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    hataAlani.textContent = "";
    const yeniGelis = gelis.value && gelis.value !== eskiGelis ? isGunuAni(g.tarih, gelis.value) : null;
    const yeniCikis = cikis.value && cikis.value !== eskiCikis ? isGunuAni(g.tarih, cikis.value) : null;
    if (!yeniGelis && !yeniCikis) return (hataAlani.textContent = t("Değiştirmek istediğiniz geliş ya da çıkış saatini girin."));
    const sonGelis = yeniGelis ?? (g.gelis ? new Date(g.gelis) : null);
    const sonCikis = yeniCikis ?? (eskiCikis ? new Date(g.cikis) : null);
    if (sonGelis && sonCikis && sonCikis <= sonGelis) return (hataAlani.textContent = t("Çıkış gelişten sonra olmalı."));
    if (!gerekce.value.trim()) return (hataAlani.textContent = t("Gerekçe yazın; yöneticiniz buna göre karar verir."));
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

let toplantilar = null;
async function toplantilariAl() {
  const r = await api("GET", "/agent/meetings");
  if (r.durum !== 200) return toplantilar;
  toplantilar = r.govde.toplantilar;
  const davet = toplantilar.filter((m) => !m.iptal && m.yanitim === "BEKLIYOR" && new Date(m.baslangic) > new Date()).length;
  $("davet-sayisi").hidden = davet === 0;
  $("davet-sayisi").textContent = String(davet);
  return toplantilar;
}

async function yukleToplantilar() {
  const liste = await toplantilariAl();
  if (liste === null) {
    $("toplanti-listesi").replaceChildren(el("div", { class: "bos" }, t("Toplantılar alınamadı.")));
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
    $("toplanti-listesi").replaceChildren(...(ogeler.length ? ogeler : [el("div", { class: "bos" }, t("Yaklaşan toplantı yok. Sağdan yeni bir toplantı planlayabilirsiniz."))]));
  }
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
    ? t("Siz düzenliyorsunuz · {n} davetli, {k} katılıyor", { n: m.katilimcilar.length, k: katilan })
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
          iptal.textContent = t("Emin misiniz? İptal et");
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
  return el("div", { class: `toplanti ${sinif}` },
    el("div", { class: "ust-satir" },
      el("strong", {}, m.baslik ?? t("Toplantı")),
      el("span", { class: "saat" }, `${saatMetni(m.baslangic)}–${saatMetni(m.bitis)}`)),
    el("p", { class: "kim", title: kisiler }, m.iptal ? t("İptal edildi") : kim),
    dugmeler.childElementCount ? dugmeler : null,
    durum);
}

// Yeni toplantı formu
let kisiler = null;
const secili = new Set();
async function formuHazirla() {
  if (!$("t-gun").options.length) {
    // 30 gün; saat 17:00'den sonra varsayılan yarın.
    for (let i = 0; i < 30; i++) {
      const d = new Date();
      d.setDate(d.getDate() + i);
      const gun = yerelGun(d.toISOString());
      $("t-gun").append(el("option", { value: gun }, i === 0 ? `${t("Bugün")} · ${gunMetni(d)}` : i === 1 ? `${t("Yarın")} · ${gunMetni(d)}` : gunMetni(d)));
    }
    for (let dk = 7 * 60; dk <= 20 * 60; dk += 15) {
      const s = `${String(Math.floor(dk / 60)).padStart(2, "0")}:${String(dk % 60).padStart(2, "0")}`;
      $("t-saat").append(el("option", { value: s }, saatMetni(new Date(`2026-01-05T${s}:00`))));
    }
    const simdi = new Date();
    const sonraki = Math.ceil((simdi.getHours() * 60 + simdi.getMinutes() + 15) / 30) * 30;
    if (sonraki > 17 * 60) {
      $("t-gun").selectedIndex = 1;
      $("t-saat").value = "10:00";
    } else {
      $("t-saat").value = `${String(Math.floor(sonraki / 60)).padStart(2, "0")}:${String(sonraki % 60).padStart(2, "0")}`;
    }
  }
  if (kisiler === null) {
    const r = await api("GET", "/agent/people");
    if (r.durum === 200) kisiler = r.govde.kisiler;
  }
  kisileriCiz();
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
            $("t-secili").textContent = secili.size ? t("{n} kişi seçildi", { n: secili.size }) : "";
          });
          return el("label", {}, kutu, k.ad_soyad ?? k.eposta ?? "?", k.eposta ? el("small", {}, k.eposta) : null);
        })
      : [el("div", { class: "bos" }, t(kisiler === null ? "Kişi listesi alınamadı." : "Eşleşen kişi yok."))]),
  );
}
$("t-ara").addEventListener("input", kisileriCiz);

$("yeni-toplanti").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("t-hata").textContent = "";
  $("t-tamam").textContent = "";
  if (secili.size === 0) return ($("t-hata").textContent = t("En az bir katılımcı seçin."));
  const baslangic = new Date(yerelAn($("t-gun").value, $("t-saat").value));
  if (baslangic < new Date(Date.now() - 5 * 60_000)) return ($("t-hata").textContent = t("Geçmiş bir saate toplantı planlanamaz."));
  const bitis = new Date(baslangic.getTime() + Number($("t-sure").value) * 60_000);
  $("t-planla").disabled = true;
  const r = await api("POST", "/agent/meetings", {
    baslik: $("t-baslik").value.trim() || null,
    baslangic: baslangic.toISOString(),
    bitis: bitis.toISOString(),
    katilimcilar: [...secili],
  });
  $("t-planla").disabled = false;
  if (r.durum !== 201) return ($("t-hata").textContent = hata(r, "Toplantı planlanamadı."));
  secili.clear();
  $("t-baslik").value = "";
  $("t-ara").value = "";
  $("t-secili").textContent = "";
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
    $("hata").textContent = hata(r, "İzinler alınamadı.");
    return;
  }
  $("hata").textContent = "";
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
      : [el("div", { class: "bos" }, t("Henüz izin talebiniz yok."))]),
  );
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
    $("a-hata").textContent = t("Sunucuya ulaşılamadı; son bilinen ayarlar gösteriliyor.");
    return;
  }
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
  $("a-tamam").textContent = t("Ayarlar kaydedildi. Bütün cihazlarınızda geçerlidir.");
}
if (etkin !== "bugun") yenileBugun();
canYukle();
setInterval(() => {
  canYukle();
  if (etkin === "bugun") yenileBugun();
  else if (etkin === "toplantilar") toplantilariAl();
}, 30_000);
