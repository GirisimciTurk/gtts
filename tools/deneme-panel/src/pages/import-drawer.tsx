import type { EmployeeImportResponse, ManagedOffice, ManagedUnit } from "@gtts/api";
import { CheckCircle2, Copy, Download, FileUp, KeyRound, UserPlus } from "lucide-react";
import { useState } from "react";
import { ApiError, csvBlob, ekypGirisi, randomPassword, saveBlob, send } from "../api";
import { Feedback, useAction } from "../components/action";
import { Badge, Button, Notice, Table, Td } from "../components/ui";
import { parseTable, sablonCsv, toRows, type ImportRow } from "../import";
import { gunlerKisa } from "../manage";

type Sonuc = EmployeeImportResponse["satirlar"][number];

/** Eklenen kişinin girişi: geçici şifre yalnızca bu ekranda, bir kez gösterilir. */
interface Giris {
  ad: string;
  eposta: string;
  personelNo: string | null;
  sifre: string;
}

/** Önizlemede mesai: dosyada verilen ya da varsayılan (09:00–18:00, Pzt–Cum). */
function mesaiOzeti(kisi: Record<string, unknown> | null): string {
  if (!kisi) return "—";
  const bas = typeof kisi.mesai_baslangic === "string" ? kisi.mesai_baslangic : "09:00";
  const bit = typeof kisi.mesai_bitis === "string" ? kisi.mesai_bitis : "18:00";
  const gunler = Array.isArray(kisi.calisma_gunleri) ? (kisi.calisma_gunleri as number[]) : [1, 2, 3, 4, 5];
  return `${bas}–${bit} · ${gunlerKisa(gunler)}`;
}

/** Excel/CSV'den toplu işe alma: dosya ya da yapıştırma → satır satır doğrulama → hepsini birden ekleme. */
export function ImportPanel({ units, offices, onDone }: { units: ManagedUnit[]; offices: ManagedOffice[]; onDone: () => void }) {
  const [metin, setMetin] = useState("");
  const [satirlar, setSatirlar] = useState<ImportRow[]>([]);
  const [eksik, setEksik] = useState<string[]>([]);
  /** Sunucu doğrulaması: satır numarası → sonuç. */
  const [sunucu, setSunucu] = useState<Map<number, Sonuc>>(new Map());
  const [eklendi, setEklendi] = useState(false);
  const [girisler, setGirisler] = useState<Giris[]>([]);
  const [kopyalandi, setKopyalandi] = useState(false);
  const a = useAction();

  const gecerli = satirlar.filter((r) => r.kisi);
  // Uygularken her kişiye ayrı geçici şifre: deneme CRM'i saklar, Zaman Servisine iletmez.
  const istek = (uygula: boolean, sifreler: string[] = []) =>
    send<EmployeeImportResponse>("POST", "manage/employees/import", {
      kisiler: gecerli.map((r, i) => (uygula ? { ...r.kisi, sifre: sifreler[i] } : r.kisi)),
      uygula,
    });
  const eslestir = (r: EmployeeImportResponse) => new Map(r.satirlar.map((s) => [gecerli[s.sira]!.satir, s]));

  const oku = async (t: string) => {
    setMetin(t);
    setEklendi(false);
    setGirisler([]);
    setSunucu(new Map());
    const { satirlar: s, eksik: e } = toRows(parseTable(t), units, offices);
    setSatirlar(s);
    setEksik(e);
    const iyi = s.filter((r) => r.kisi);
    if (e.length === 0 && iyi.length > 0 && iyi.length <= 500) {
      await a.run(async () => {
        const r = await send<EmployeeImportResponse>("POST", "manage/employees/import", { kisiler: iyi.map((x) => x.kisi), uygula: false });
        setSunucu(new Map(r.satirlar.map((x) => [iyi[x.sira]!.satir, x])));
      });
    }
  };

  const hataSayisi = satirlar.filter((r) => r.hata || sunucu.get(r.satir)?.durum === "HATA").length;
  const hazir = satirlar.length > 0 && eksik.length === 0 && hataSayisi === 0 && sunucu.size === satirlar.length;

  // EKYP sign-in: nobody gets a password; people sign in with the EKYP account of the same email.
  const ekyp = ekypGirisi();
  const ekle = async () => {
    const sifreler = ekyp ? [] : gecerli.map(() => randomPassword(12));
    const ok = await a.run(async () => {
      const r = ekyp
        ? await send<EmployeeImportResponse>("POST", "manage/employees/import", { kisiler: gecerli.map((x) => x.kisi), uygula: true })
        : await istek(true, sifreler);
      setSunucu(eslestir(r));
      if (!r.uygulandi) throw new ApiError(409, "Bazı satırlar artık geçerli değil; tabloya bakın");
      const no = new Map(r.satirlar.map((s) => [s.sira, s.personel_no]));
      if (!ekyp) setGirisler(gecerli.map((x, i) => ({ ad: x.ham.ad_soyad ?? "", eposta: x.ham.eposta ?? "", personelNo: no.get(i) ?? null, sifre: sifreler[i]! })));
    }, ekyp
      ? `${gecerli.length} kişi eklendi. Her biri SyncHUB'a bu e-postaya ait EKYP hesabıyla girer.`
      : `${gecerli.length} kişi eklendi. Geçici şifreleri aşağıdan kopyala ya da indir; bu ekran kapanınca bir daha gösterilmez.`);
    if (ok) {
      setEklendi(true);
      onDone();
    }
  };

  const satirlarCsv = () => [["Ad Soyad", "E-posta", "Personel no", "Geçici şifre"], ...girisler.map((g) => [g.ad, g.eposta, g.personelNo, g.sifre])];
  const kopyala = () =>
    void navigator.clipboard
      .writeText(satirlarCsv().map((s) => s.join("\t")).join("\n"))
      .then(() => setKopyalandi(true))
      .catch(() => setKopyalandi(false));

  const sablonIndir = () => {
    const birim = units.find((u) => u.tur !== "SIRKET")?.ad ?? "Yazılım";
    saveBlob(new Blob([sablonCsv(birim, offices[0]?.kod ?? "")], { type: "text/csv;charset=utf-8" }), "personel-sablonu.csv");
  };

  return (
    <div className="space-y-5">
      <div className="space-y-2 text-sm text-ink-2">
        <p>
          Excel'deki tabloyu seçip kopyalayın ve aşağıya yapıştırın, ya da CSV dosyası seçin. İlk satır başlık olmalı: <b className="text-ink">Ad Soyad, E-posta, Birim</b>{" "}
          zorunlu; Ofis, Mesai başlangıç, Mesai bitiş, Çalışma günleri (ör. Pzt-Cum), İşe giriş (ör. 01.12.2026), Günlük mola (dk) isteğe bağlı.
        </p>
        <p>
          Boş bırakılan alanlar varsayılanı alır: 09:00–18:00, Pazartesi–Cuma, işe giriş bugün. Bir satır bile hatalıysa kimse eklenmez.{" "}
          {ekyp
            ? "Kişiler SyncHUB'a e-postalarına ait EKYP hesabıyla girer; şifre üretilmez."
            : "Her kişiye ayrı bir geçici şifre üretilir; ekleme bitince listesini alırsın, kişi ilk girişte kendi şifresini belirler."}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={sablonIndir}>
          <Download size={15} /> Örnek dosya
        </Button>
        <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg bg-surface px-3 text-sm font-medium ring-1 ring-black/10 hover:bg-ink/5 dark:ring-white/15">
          <FileUp size={15} /> Dosya seç
          <input
            type="file"
            accept=".csv,.tsv,.txt,text/csv"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void f.text().then(oku);
              e.target.value = "";
            }}
          />
        </label>
      </div>
      <textarea
        value={metin}
        onChange={(e) => void oku(e.target.value)}
        placeholder={"Ad Soyad\tE-posta\tBirim\nAyşe Yılmaz\tayse@sirket.com.tr\tYazılım"}
        rows={5}
        className="w-full rounded-lg bg-page px-3 py-2 font-mono text-xs ring-1 ring-black/10 outline-none focus:ring-2 focus:ring-accent dark:ring-white/15"
      />
      {eksik.length > 0 && satirlar.length > 0 && <Notice tone="critical">Başlıkta eksik sütun: {eksik.join(", ")}</Notice>}
      {satirlar.length > 500 && <Notice tone="critical">Tek seferde en fazla 500 kişi aktarılabilir.</Notice>}
      {satirlar.length > 0 && (
        <>
          <div className="flex items-center justify-between text-sm">
            <span>
              {satirlar.length} satır · <span className={hataSayisi ? "font-medium text-critical-ink" : "text-good-ink"}>{hataSayisi ? `${hataSayisi} hatalı` : "hata yok"}</span>
            </span>
          </div>
          <div className="max-h-96 overflow-auto">
            <Table head={["Satır", "Ad soyad", "E-posta", "Birim", "Mesai", "Durum"]}>
              {satirlar.map((r) => {
                const s = sunucu.get(r.satir);
                const hata = r.hata ?? (s?.durum === "HATA" ? s.hata : null);
                return (
                  <tr key={r.satir}>
                    <Td className="tabular text-ink-2">{r.satir}</Td>
                    <Td className="whitespace-nowrap">{r.ham.ad_soyad || "—"}</Td>
                    <Td className="text-ink-2">{r.ham.eposta || "—"}</Td>
                    <Td>{r.ham.birim || "—"}</Td>
                    <Td className="whitespace-nowrap text-ink-2 tabular">{mesaiOzeti(r.kisi)}</Td>
                    <Td>
                      {hata ? (
                        <span className="block min-w-48 text-xs text-critical-ink">{hata}</span>
                      ) : s?.durum === "EKLENDI" ? (
                        <Badge tone="good" icon={<CheckCircle2 size={12} />}>
                          {s.personel_no}
                        </Badge>
                      ) : s ? (
                        <Badge tone="neutral">Hazır</Badge>
                      ) : (
                        <span className="text-xs text-ink-2">…</span>
                      )}
                    </Td>
                  </tr>
                );
              })}
            </Table>
          </div>
        </>
      )}
      <Feedback a={a} />
      {girisler.length > 0 && (
        <div className="space-y-3 rounded-xl bg-warning/10 p-4">
          <div className="flex items-center gap-2 text-sm font-medium">
            <KeyRound size={15} /> Geçici şifreler: yalnızca şimdi gösteriliyor
          </div>
          <div className="max-h-64 overflow-auto">
            <Table head={["Ad soyad", "E-posta", "Geçici şifre"]}>
              {girisler.map((g) => (
                <tr key={g.eposta}>
                  <Td className="whitespace-nowrap">{g.ad}</Td>
                  <Td className="text-ink-2">{g.eposta}</Td>
                  <Td>
                    <code className="rounded bg-ink/5 px-1 font-mono select-all">{g.sifre}</code>
                  </Td>
                </tr>
              ))}
            </Table>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => saveBlob(csvBlob(satirlarCsv()), "gecici-sifreler.csv")}>
              <Download size={15} /> CSV indir
            </Button>
            <Button onClick={kopyala}>
              <Copy size={15} /> {kopyalandi ? "Kopyalandı" : "Kopyala"}
            </Button>
            <span className="text-xs text-ink-2">Şifreleri kişilere ayrı ayrı ilet; dosyayı işin bitince sil.</span>
          </div>
        </div>
      )}
      {!eklendi && (
        <Button variant="primary" disabled={!hazir || a.busy} onClick={() => void ekle()}>
          <UserPlus size={15} /> {satirlar.length ? `${satirlar.length} kişiyi işe al` : "İşe al"}
        </Button>
      )}
    </div>
  );
}
