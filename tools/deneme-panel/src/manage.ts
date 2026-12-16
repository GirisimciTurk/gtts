import type { ManagedUnit, ManageMeResponse, Permission, PermissionScope } from "@gtts/api";

/**
 * Yetki adları (sunucudaki PERMISSION_INFO ile aynı; değer olarak içe aktarılmaz ki panel paketine
 * zod şemaları girmesin). `satisfies` yeni bir yetki eklendiğinde burayı eksik bırakmaz.
 */
export const YETKI = {
  PERSONEL_GORUNTULE: { ad: "Personeli görüntüle", aciklama: "Kapsamdaki kişilerin kartlarını, mesai ve mola ayarlarını görür" },
  PERSONEL_EKLE: { ad: "İşe al", aciklama: "Kapsamdaki birimlere yeni personel ekler" },
  PERSONEL_DUZENLE: { ad: "Personel kartını düzenle", aciklama: "Ad, e-posta, birim ve ofis değiştirir" },
  PERSONEL_CIKAR: { ad: "İşten çıkar", aciklama: "Ayrılış tarihi girer; kişi sisteme giremez" },
  MESAI_DUZENLE: { ad: "Mesai saatlerini belirle", aciklama: "Giriş-çıkış saatleri, çalışma günleri, saat dilimi" },
  MOLA_DUZENLE: { ad: "Mola kurallarını belirle", aciklama: "Günlük mola hakkı, boşta sayılma eşiği; şirket genelinde öğle arası" },
  BIRIM_YONET: { ad: "Birimleri yönet", aciklama: "Birim açar; adını, üst birimini ve yöneticisini değiştirir" },
  GOREV_ATA: { ad: "Görev ata", aciklama: "Kapsamdaki kişilere görev atar" },
  YETKI_VER: { ad: "Yetki ver", aciklama: "Sahip olduğu yetkileri kendi kapsamında başkalarına verir ve geri alır" },
  IK: { ad: "İnsan kaynakları", aciklama: "İzin, rapor ve yasal sınır ekranları (şirket geneli)" },
  MUHASEBE: { ad: "Muhasebe", aciklama: "Bordro ve muhasebe raporları (şirket geneli)" },
  SISTEM_YONETIMI: { ad: "Sistem yönetimi", aciklama: "Ofisler, cihazlar, sistem sağlığı (şirket geneli)" },
  PAZARLAMA: { ad: "Pazarlama", aciklama: "İş kataloğu, pazarlamacı eşleştirme, satış onayı ve satış ilanları (şirket geneli)" },
} satisfies Record<Permission, { ad: string; aciklama: string }>;

export const YETKILER = Object.keys(YETKI) as Permission[];
export const YALNIZ_SIRKET: Permission[] = ["IK", "MUHASEBE", "SISTEM_YONETIMI", "PAZARLAMA"];

export const KAYNAK: Record<PermissionScope["kaynaklar"][number], string> = {
  GENEL_MUDUR: "Ekibin yönetimi",
  YONETICI: "Birim yöneticisi",
  ROL: "CRM rolü",
  SABLON: "Şablon",
  KISI: "Kişiye özel",
};

export type Yetkim = ManageMeResponse;

/** Yetki verilen birimi (null: şirket genelini) kapsıyor mu. */
export function can(me: Yetkim | null, yetki: Permission, birim: string | null | undefined = null): boolean {
  const s = me?.yetkiler.find((y) => y.yetki === yetki);
  if (!s) return false;
  return s.sirket || (birim != null && s.birimler.includes(birim));
}

export function canAny(me: Yetkim | null, yetki: Permission): boolean {
  const s = me?.yetkiler.find((y) => y.yetki === yetki);
  return Boolean(s && (s.sirket || s.birimler.length > 0));
}

/** Birimleri ağaç sırasında, girintili (em boşluk) seçenekler olarak verir; filtre yalnızca listeyi süzer. */
export function unitOptions<V extends string = string>(units: ManagedUnit[], filter?: (u: ManagedUnit) => boolean, value: (u: ManagedUnit) => V = (u) => u.id as V) {
  const children = new Map<string | null, ManagedUnit[]>();
  for (const u of units) children.set(u.ust_birim_id, [...(children.get(u.ust_birim_id) ?? []), u]);
  const ids = new Set(units.map((u) => u.id));
  const roots = units.filter((u) => u.ust_birim_id === null || !ids.has(u.ust_birim_id));
  const out: { value: V; label: string }[] = [];
  const walk = (u: ManagedUnit, depth: number) => {
    if (!filter || filter(u)) out.push({ value: value(u), label: `${"\u2003".repeat(depth)}${u.ad}` });
    for (const c of (children.get(u.id) ?? []).sort((a, b) => a.ad.localeCompare(b.ad, "tr"))) walk(c, depth + 1);
  };
  for (const r of roots) walk(r, 0);
  return out;
}

/** Ekibi ya da İK görevi olan: onay kuyruğu, istisnalar ve ekip seçici bunlara görünür. */
export function yonetirYaDaIk(y: Yetkim | null): boolean {
  return Boolean(y && (y.genel_mudur || y.yetkiler.some((s) => s.yetki === "IK" || s.kaynaklar.includes("YONETICI"))));
}

export const GUNLER = [
  { value: 1, label: "Pzt" },
  { value: 2, label: "Sal" },
  { value: 3, label: "Çar" },
  { value: 4, label: "Per" },
  { value: 5, label: "Cum" },
  { value: 6, label: "Cmt" },
  { value: 7, label: "Paz" },
];

export function gunlerKisa(g: number[]): string {
  const s = [...g].sort();
  if (s.join() === "1,2,3,4,5") return "Pzt–Cum";
  if (s.join() === "1,2,3,4,5,6") return "Pzt–Cmt";
  if (s.length === 7) return "Her gün";
  return s.map((d) => GUNLER[d - 1]!.label).join(", ");
}

// ───────────── SynergyHub: çalışma türü (şehirler ve saat dilimleri sehirler.ts) ─────────────

export const CALISMA_TURU = { TAM_ZAMANLI: "Tam zamanlı", SERBEST: "Serbest uzman", PAZARLAMACI: "Pazarlamacı" } as const;

/** Oturumdaki kişi serbest uzman mı: iş beyanı ekranı yalnızca ona gösterilir. */
export const serbestMi = (y: Yetkim | null) => y?.calisma_turu === "SERBEST";
/** Oturumdaki kişi tam zamanlı mı: mesai, izin, puantaj ve ekip devam ekranları yalnızca ona gösterilir. */
export const tamZamanliMi = (y: Yetkim | null) => (y?.calisma_turu ?? "TAM_ZAMANLI") === "TAM_ZAMANLI";
/** Dış pazarlamacı: yalnızca kendi satış alanı, Hakedişim, Hesabım ve bildirimler (sunucu da diğerlerini reddeder). */
export const pazarlamaciMi = (y: Yetkim | null) => y?.calisma_turu === "PAZARLAMACI";
