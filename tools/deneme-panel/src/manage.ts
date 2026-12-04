import type { ManageMeResponse, Permission, PermissionScope } from "@gtts/api";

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
} satisfies Record<Permission, { ad: string; aciklama: string }>;

export const YETKILER = Object.keys(YETKI) as Permission[];
export const YALNIZ_SIRKET: Permission[] = ["IK", "MUHASEBE", "SISTEM_YONETIMI"];

export const KAYNAK: Record<PermissionScope["kaynaklar"][number], string> = {
  GENEL_MUDUR: "Genel müdür",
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
