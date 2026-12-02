// GTTS uygulama penceresi: Bugün · Geçmiş · Toplantılar · İzinler. Tepsi simgesine tıklayınca açılır.
import { api, pencereVerisi, saatMetni, sure, tarihMetni, gunMetni, sonuc, el, yerelAn, bugunYerel } from "./ortak.js";
const { invoke } = window.__TAURI__.core;
const $ = (id) => document.getElementById(id);

// Pencere verisi (tepsi verir): { toplanti: true } toplantı açıksa; { sekme } açılacak sekme.
const veri = (await pencereVerisi()) ?? {};
if (veri.toplanti) $("toplanti-dugme").textContent = "Toplantı bitti";

// Kısayollar tepsiye "ne açılsın" diye döner; pencereyi tepsi açar, bu pencere kapanır.
for (const b of document.querySelectorAll("[data-ac]")) b.addEventListener("click", () => sonuc({ ac: b.dataset.ac }));
addEventListener("keydown", (e) => e.key === "Escape" && invoke("kapat"));

const GUN = {
  RAPORLU: "Raporlu", TATIL: "Resmi tatil", IZIN: "İzinli", YARIM_GUN_TATIL: "Yarım gün tatil",
  YARIM_GUN_IZIN: "Yarım gün izin", SAATLIK_IZIN: "Saatlik izin", SAHA: "Saha günü", HAFTA_TATILI: "Hafta tatili",
};
const KISA = { RAPORLU: "Rapor", TATIL: "Tatil", IZIN: "İzin", YARIM_GUN_TATIL: "½ tatil", YARIM_GUN_IZIN: "½ izin", SAHA: "Saha" };
const IZIN_GIBI = new Set(["RAPORLU", "TATIL", "IZIN", "YARIM_GUN_TATIL", "YARIM_GUN_IZIN"]);
const bugun = bugunYerel();

function hata(r, varsayilan) {
  if (r.durum === 0) return "Sunucuya ulaşılamadı; değerler güncel değil.";
  return r.govde?.hata ?? r.govde?.message ?? varsayilan;
}

// ───────────── Sekmeler ─────────────

const yukleyiciler = { bugun: yenileBugun, gecmis: yukleGecmis, toplantilar: yukleToplantilar, izinler: yukleIzinler };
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
  if (!s) return ($("kayit-metni").textContent = "Ajan servisi çalışmıyor");
  if (!s.toplaniyor) return ($("kayit-metni").textContent = "Kayıt yapılmıyor");
  if (!s.sunucuya_bagli) {
    k.classList.add("cevrimdisi");
    return ($("kayit-metni").textContent = "Çevrimdışı — kayıtlar cihazda bekliyor");
  }
  k.classList.add("acik");
  $("kayit-metni").textContent = "Kayıt yapılıyor";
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
    $("tarih").textContent = tarihMetni(o.tarih) + (GUN[o.gun_durumu] ? ` · ${GUN[o.gun_durumu]}` : "");
    $("net").textContent = sure(o.net_calisma_sn);
    $("beklenen").textContent = o.beklenen_sn ? `net çalışma · beklenen ${sure(o.beklenen_sn)}` : "net çalışma";
    const oran = o.beklenen_sn ? o.net_calisma_sn / o.beklenen_sn : 0;
    $("cubuk").firstElementChild.style.width = `${Math.min(100, oran * 100)}%`;
    $("cubuk").classList.toggle("asim", o.gunluk_sinir_asildi || oran > 1);
    $("gelis").textContent = o.gelis ? saatMetni(o.gelis) : "henüz yok";
    $("cikis").textContent = o.devam_ediyor ? "gün devam ediyor" : o.cikis ? saatMetni(o.cikis) + (o.tahmini_cikis ? " (tahmini)" : "") : "—";
    $("toplanti").textContent = sure(o.toplanti_sn);
    $("mola").textContent = sure(o.mola_sn);
    $("aciklanmamis").textContent = sure(o.aciklanmamis_sn);
    $("plan-uyari").hidden = !(!r.govde.plan_girildi && !r.govde.gun_kapandi && o.gun_durumu === "NORMAL" && o.gelis);
  }

  // Bugünkü toplantılar (iptal edilmemiş, reddedilmemiş).
  const t = await toplantilariAl();
  const bugunkuler = (t ?? []).filter((m) => !m.iptal && m.yanitim !== "KATILMIYOR" && yerelGun(m.baslangic) === bugun);
  $("bugun-toplantilar").replaceChildren(
    ...(bugunkuler.length
      ? bugunkuler.map((m) =>
          el("div", { class: "satir" },
            el("span", { class: "sure" }, `${saatMetni(m.baslangic)}–${saatMetni(m.bitis)}`),
            el("span", { class: "baslik" }, m.baslik ?? "Toplantı"),
            m.yanitim === "BEKLIYOR" ? el("span", { class: "etiket uyari" }, "yanıt bekliyor") : null))
      : [el("div", { class: "bos" }, "Bugün planlı toplantı yok.")]),
  );

  // Son okunmamış bildirimler (en fazla 2).
  const b = await api("GET", "/agent/notifications?sonra=0");
  const liste = b.durum === 200 ? b.govde.bildirimler.slice(-2).reverse() : [];
  $("bildirimler").hidden = liste.length === 0;
  $("bildirim-listesi").replaceChildren(
    ...liste.map((n) => el("div", { class: "bildirim", title: n.govde ? `${n.baslik}\n${n.govde}` : n.baslik }, el("div", {}, n.baslik), n.govde ? el("p", {}, n.govde) : null)),
  );
  $("guncelleme").textContent = `Son güncelleme ${saatMetni(new Date().toISOString())}`;
}

// ───────────── Geçmiş ─────────────

let ay = bugun.slice(0, 7);
let seciliGun = null;
const ayAdi = (a) => new Intl.DateTimeFormat("tr-TR", { month: "long", year: "numeric" }).format(new Date(`${a}-15T12:00:00`));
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
  const { gunler, toplam: t } = r.govde;
  $("kpiler").replaceChildren(
    kpi(`${t.gelinen_gun} / ${t.is_gunu}`, t.izinli_gun ? `gelinen iş günü · ${t.izinli_gun} gün izin` : "gelinen iş günü"),
    kpi(t.gec_gun ? `${t.gec_gun} gün` : "Yok", t.gec_gun ? `geç gelme · ${sure(t.toplam_gec_dk * 60)}` : "geç gelme", t.gec_gun ? "sari" : ""),
    kpi(t.erken_gun ? `${t.erken_gun} gün` : "Yok", "erken çıkış", t.erken_gun ? "sari" : ""),
    kpi(t.devamsiz_gun ? `${t.devamsiz_gun} gün` : "Yok", "devamsızlık", t.devamsiz_gun ? "kirmizi" : ""),
    kpi(`${Math.round(t.net_calisma_sn / 3600)} sa`, `net çalışma · beklenen ${Math.round(t.beklenen_sn / 3600)} sa`),
  );

  const harita = new Map(gunler.map((g) => [g.tarih, g]));
  const [y, m] = ay.split("-").map(Number);
  const aydakiGun = new Date(y, m, 0).getDate();
  const bosluk = (new Date(y, m - 1, 1).getDay() + 6) % 7; // Pazartesi başlar
  const hucreler = ["Pzt", "Sal", "Çar", "Per", "Cum", "Cmt", "Paz"].map((g) => el("div", { class: "gb" }, g));
  for (let i = 0; i < bosluk; i++) hucreler.push(el("div"));
  for (let d = 1; d <= aydakiGun; d++) {
    const tarih = `${ay}-${String(d).padStart(2, "0")}`;
    const g = harita.get(tarih);
    const [sinif, ozet] = gunOzeti(g);
    const dz = g?.duzeltme?.durum;
    const dzSinif = dz === "BEKLIYOR" ? " dz-bekliyor" : dz === "ONAYLANDI" ? " dz-onay" : "";
    const ipucu = g ? gunMetni(`${tarih}T12:00:00`) + (dz === "BEKLIYOR" ? " · düzeltme onay bekliyor" : dz === "ONAYLANDI" ? " · saatler düzeltildi" : "") : null;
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
  $("gun-detay").replaceChildren(el("div", { class: "bos" }, "Ayrıntı için bir güne tıklayın. Geliş ya da çıkış yanlışsa oradan düzeltme isteyebilirsiniz."));
  const secilecek = hucreler.find((h) => h.dataset?.tarih === seciliGun && !h.disabled);
  if (secilecek) secilecek.click();
}

/** Takvim hücresi: [sınıf, kısa metin]. */
function gunOzeti(g) {
  if (!g) return ["gelecek", ""];
  if (IZIN_GIBI.has(g.gun_durumu) && !g.gelis) return ["izin", KISA[g.gun_durumu]];
  if (g.devamsiz) return ["yok", "Gelmedi"];
  if (!g.gelis) return [g.beklenen_baslangic ? "" : "dinlenme", g.beklenen_baslangic && g.tarih === bugun ? "Henüz yok" : ""];
  const s = el("span", {}, saatMetni(g.gelis));
  if (g.gec_dk) s.append(" ", el("b", {}, `+${g.gec_dk}`));
  if (!g.beklenen_baslangic) return ["dinlenme", s];
  return [g.gec_dk ? "gec" : "zamaninda", s];
}

function gunDetayi(g) {
  const alan = (etiket, deger) => el("div", {}, el("span", {}, etiket), deger);
  const notlar = [];
  if (g.gec_dk) notlar.push(`${g.gec_dk} dk geç geldiniz`);
  if (g.erken_dk) notlar.push(`${g.erken_dk} dk erken çıktınız`);
  if (g.devamsiz) notlar.push("Gelinmedi (izin ya da rapor girilmemiş)");
  if (GUN[g.gun_durumu]) notlar.push(GUN[g.gun_durumu]);
  const dz = g.duzeltme;
  const bekliyor = dz?.durum === "BEKLIYOR";
  const duzelt = el("button", { class: "kucuk" }, "Saatleri düzelt");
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
      alan("Beklenen başlangıç", g.beklenen_baslangic ? saatMetni(g.beklenen_baslangic) : "—"),
      alan("Geliş", g.gelis ? saatMetni(g.gelis) : "—"),
      alan("Çıkış", g.devam_ediyor ? "devam ediyor" : g.cikis ? saatMetni(g.cikis) + (g.tahmini_cikis ? " (tahmini)" : "") : "—"),
      alan("Net çalışma", `${sure(g.net_calisma_sn)}${g.beklenen_sn ? ` / ${sure(g.beklenen_sn)}` : ""}`),
      alt),
  );
}

/** Son düzeltme talebinin durumu: "Düzeltme talebi (onay bekliyor): geliş 09:00 · çıkış 18:00". */
function duzeltmeDurumu(dz) {
  const [metin, sinif] = { BEKLIYOR: ["onay bekliyor", "uyari"], ONAYLANDI: ["onaylandı", "onay"], REDDEDILDI: ["reddedildi", "ret"] }[dz.durum];
  const saatler = [dz.gelis ? `geliş ${saatMetni(dz.gelis)}` : null, dz.cikis ? `çıkış ${saatMetni(dz.cikis)}` : null].filter(Boolean).join(" · ");
  return el("div", { class: "dz-satir", title: `Gerekçe: ${dz.gerekce}` },
    el("span", { class: `etiket ${sinif}` }, `Düzeltme ${metin}`),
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
  const gerekce = el("input", { type: "text", maxlength: "1000", placeholder: "ör. Kart okuyucu arızalıydı, 09:00'da ofisteydim" });
  const hataAlani = el("div", { class: "hata" });
  const gonder = el("button", { class: "ana", type: "submit" }, "Yöneticime gönder");
  const vazgec = el("button", { type: "button" }, "Vazgeç");
  vazgec.addEventListener("click", () => gunDetayi(g));
  const form = el("form", { class: "dz-form" },
    el("label", {}, "Geliş", gelis),
    el("label", {}, "Çıkış", cikis),
    el("label", { class: "genis" }, "Gerekçe", gerekce),
    hataAlani,
    el("div", { class: "dugmeler genis" }, vazgec, gonder),
    el("p", { class: "sure genis" }, "Talep yöneticinize gider; onaylanınca bu günün gecikme ve devamsızlık bilgisi yeni saatlere göre hesaplanır. Ajanın kaydı silinmez."));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    hataAlani.textContent = "";
    const yeniGelis = gelis.value && gelis.value !== eskiGelis ? isGunuAni(g.tarih, gelis.value) : null;
    const yeniCikis = cikis.value && cikis.value !== eskiCikis ? isGunuAni(g.tarih, cikis.value) : null;
    if (!yeniGelis && !yeniCikis) return (hataAlani.textContent = "Değiştirmek istediğiniz geliş ya da çıkış saatini girin.");
    const sonGelis = yeniGelis ?? (g.gelis ? new Date(g.gelis) : null);
    const sonCikis = yeniCikis ?? (eskiCikis ? new Date(g.cikis) : null);
    if (sonGelis && sonCikis && sonCikis <= sonGelis) return (hataAlani.textContent = "Çıkış gelişten sonra olmalı.");
    if (!gerekce.value.trim()) return (hataAlani.textContent = "Gerekçe yazın; yöneticiniz buna göre karar verir.");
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
    $("toplanti-listesi").replaceChildren(el("div", { class: "bos" }, "Toplantılar alınamadı."));
  } else {
    const gosterilen = liste.filter((m) => new Date(m.bitis) > new Date());
    const ogeler = [];
    let son = null;
    for (const m of gosterilen) {
      const g = yerelGun(m.baslangic);
      if (g !== son) ogeler.push(el("div", { class: "gun-baslik" }, g === bugun ? `Bugün · ${gunMetni(m.baslangic)}` : gunMetni(m.baslangic)));
      son = g;
      ogeler.push(toplantiKarti(m));
    }
    $("toplanti-listesi").replaceChildren(...(ogeler.length ? ogeler : [el("div", { class: "bos" }, "Yaklaşan toplantı yok. Sağdan yeni bir toplantı planlayabilirsiniz.")]));
  }
  formuHazirla();
}

function toplantiKarti(m) {
  const basladi = new Date(m.baslangic) <= new Date();
  const katilan = m.katilimcilar.filter((k) => k.yanit === "KATILIYOR").length;
  const kisiler = m.katilimcilar.map((k) => `${k.ad_soyad ?? "?"} (${YANIT[k.yanit]})`).join("\n");
  const kim = m.ben_duzenleyen
    ? `Siz düzenliyorsunuz · ${m.katilimcilar.length} davetli, ${katilan} katılıyor`
    : `Düzenleyen: ${m.duzenleyen.ad_soyad ?? "?"} · ${m.katilimcilar.length + 1} kişi`;
  const dugmeler = el("div", { class: "dugmeler" });
  const durum = el("span", { class: "hata" });
  if (!m.iptal && !basladi) {
    if (m.ben_duzenleyen) {
      const iptal = el("button", {}, "İptal et");
      iptal.addEventListener("click", async () => {
        // İki adımlı onay (tarayıcı iletişim kutusu yok).
        if (!iptal.dataset.emin) {
          iptal.dataset.emin = "1";
          iptal.textContent = "Emin misiniz? İptal et";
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
        const b = el("button", { class: m.yanitim === yanit ? "ana" : "" }, metin);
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
      el("strong", {}, m.baslik ?? "Toplantı"),
      el("span", { class: "saat" }, `${saatMetni(m.baslangic)}–${saatMetni(m.bitis)}`)),
    el("p", { class: "kim", title: kisiler }, m.iptal ? "İptal edildi" : kim),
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
      const t = yerelGun(d.toISOString());
      $("t-gun").append(el("option", { value: t }, i === 0 ? `Bugün · ${gunMetni(d)}` : i === 1 ? `Yarın · ${gunMetni(d)}` : gunMetni(d)));
    }
    for (let dk = 7 * 60; dk <= 20 * 60; dk += 15) {
      const s = `${String(Math.floor(dk / 60)).padStart(2, "0")}:${String(dk % 60).padStart(2, "0")}`;
      $("t-saat").append(el("option", { value: s }, s));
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
            $("t-secili").textContent = secili.size ? `${secili.size} kişi seçildi` : "";
          });
          return el("label", {}, kutu, k.ad_soyad ?? k.eposta ?? "?", k.eposta ? el("small", {}, k.eposta) : null);
        })
      : [el("div", { class: "bos" }, kisiler === null ? "Kişi listesi alınamadı." : "Eşleşen kişi yok.")]),
  );
}
$("t-ara").addEventListener("input", kisileriCiz);

$("yeni-toplanti").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("t-hata").textContent = "";
  $("t-tamam").textContent = "";
  if (secili.size === 0) return ($("t-hata").textContent = "En az bir katılımcı seçin.");
  const baslangic = new Date(yerelAn($("t-gun").value, $("t-saat").value));
  if (baslangic < new Date(Date.now() - 5 * 60_000)) return ($("t-hata").textContent = "Geçmiş bir saate toplantı planlanamaz.");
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
  $("t-tamam").textContent = `Planlandı; ${r.govde.katilimcilar.length} kişiye davet gönderildi.`;
  yukleToplantilar();
});

// ───────────── İzinler ─────────────

const DURUM = { BEKLIYOR: ["onay bekliyor", "uyari"], ONAYLANDI: ["onaylandı", "onay"], REDDEDILDI: ["reddedildi", "ret"], IPTAL: ["iptal", "gri"] };
const gunSayisi = (n) => n.toLocaleString("tr-TR", { maximumFractionDigits: 1 });
const kisaTarih = new Intl.DateTimeFormat("tr-TR", { day: "numeric", month: "short" });
/** İzin aralığı; iş günü 05:00'te başlar, bitiş 05:00 ise son gün bir önceki gündür. */
function aralik(bas, bit) {
  const b = new Date(bas), s = new Date(new Date(bit).getTime() - 5 * 3600_000 - 1);
  if (yerelGun(b.toISOString()) === yerelGun(s.toISOString())) {
    const tumGun = b.getHours() === 5 && new Date(bit).getHours() === 5;
    return tumGun ? gunMetni(b) : `${gunMetni(b)} ${saatMetni(bas)}–${saatMetni(bit)}`;
  }
  return `${kisaTarih.format(b)} – ${kisaTarih.format(s)}`;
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
    kpi(`${gunSayisi(bakiye_gun)} gün`, "kalan yıllık izin"),
    kpi(`${gunSayisi(bakiye_sonrasi_gun)} gün`, "bekleyen talepler onaylanırsa"),
    kpi(String(bekleyen), "onay bekleyen talep", bekleyen ? "sari" : ""),
  );
  const sirali = [...izinler].sort((a, b) => b.baslangic.localeCompare(a.baslangic));
  $("izin-listesi").replaceChildren(
    ...(sirali.length
      ? sirali.map((i) => {
          const [metin, sinif] = DURUM[i.durum] ?? ["", "gri"];
          return el("div", { class: "satir", title: [i.not_metni, i.karar_gerekcesi].filter(Boolean).join("\n") || null },
            el("span", { class: "baslik" }, el("strong", {}, i.tur ?? "İzin"), " · ", aralik(i.baslangic, i.bitis)),
            i.dusulen_gun ? el("span", { class: "sure" }, `${gunSayisi(i.dusulen_gun)} gün`) : null,
            el("span", { class: `etiket ${sinif}` }, metin));
        })
      : [el("div", { class: "bos" }, "Henüz izin talebiniz yok.")]),
  );
}

// ───────────── Başlangıç ─────────────

sekmeAc(yukleyiciler[veri.sekme] ? veri.sekme : "bugun");
if (etkin !== "bugun") yenileBugun();
setInterval(() => (etkin === "bugun" ? yenileBugun() : etkin === "toplantilar" ? toplantilariAl() : null), 30_000);
