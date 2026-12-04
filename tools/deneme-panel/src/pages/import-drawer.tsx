import type { EmployeeImportResponse, ManagedOffice, ManagedUnit } from "@gtts/api";
import { CheckCircle2, Download, FileUp, UserPlus } from "lucide-react";
import { useState } from "react";
import { ApiError, send } from "../api";
import { Feedback, useAction } from "../components/action";
import { Badge, Button, Notice, Table, Td } from "../components/ui";
import { parseTable, sablonCsv, toRows, type ImportRow } from "../import";

type Sonuc = EmployeeImportResponse["satirlar"][number];

/** Excel/CSV'den toplu işe alma: dosya ya da yapıştırma → satır satır doğrulama → hepsini birden ekleme. */
export function ImportPanel({ units, offices, onDone }: { units: ManagedUnit[]; offices: ManagedOffice[]; onDone: () => void }) {
  const [metin, setMetin] = useState("");
  const [satirlar, setSatirlar] = useState<ImportRow[]>([]);
  const [eksik, setEksik] = useState<string[]>([]);
  /** Sunucu doğrulaması: satır numarası → sonuç. */
  const [sunucu, setSunucu] = useState<Map<number, Sonuc>>(new Map());
  const [eklendi, setEklendi] = useState(false);
  const a = useAction();

  const gecerli = satirlar.filter((r) => r.kisi);
  const istek = (uygula: boolean) => send<EmployeeImportResponse>("POST", "manage/employees/import", { kisiler: gecerli.map((r) => r.kisi), uygula });
  const eslestir = (r: EmployeeImportResponse) => new Map(r.satirlar.map((s) => [gecerli[s.sira]!.satir, s]));

  const oku = async (t: string) => {
    setMetin(t);
    setEklendi(false);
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

  const ekle = async () => {
    const ok = await a.run(async () => {
      const r = await istek(true);
      setSunucu(eslestir(r));
      if (!r.uygulandi) throw new ApiError(409, "Bazı satırlar artık geçerli değil; tabloya bakın");
    }, `${gecerli.length} kişi eklendi; ortak deneme şifresiyle giriş yapabilirler`);
    if (ok) {
      setEklendi(true);
      onDone();
    }
  };

  const sablonIndir = () => {
    const birim = units.find((u) => u.tur !== "SIRKET")?.ad ?? "Yazılım";
    const blob = new Blob([sablonCsv(birim, offices[0]?.kod ?? "")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const el = document.createElement("a");
    el.href = url;
    el.download = "personel-sablonu.csv";
    el.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  return (
    <div className="space-y-5">
      <div className="space-y-2 text-sm text-ink-2">
        <p>
          Excel'deki tabloyu seçip kopyalayın ve aşağıya yapıştırın, ya da CSV dosyası seçin. İlk satır başlık olmalı: <b className="text-ink">Ad Soyad, E-posta, Birim</b>{" "}
          zorunlu; Ofis, Mesai başlangıç, Mesai bitiş, Çalışma günleri (ör. Pzt-Cum), İşe giriş (ör. 01.12.2026), Günlük mola (dk) isteğe bağlı.
        </p>
        <p>Boş bırakılan alanlar varsayılanı alır: 09:00–18:00, Pazartesi–Cuma, işe giriş bugün. Bir satır bile hatalıysa kimse eklenmez.</p>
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
            <Table head={["Satır", "Ad soyad", "E-posta", "Birim", "Durum"]}>
              {satirlar.map((r) => {
                const s = sunucu.get(r.satir);
                const hata = r.hata ?? (s?.durum === "HATA" ? s.hata : null);
                return (
                  <tr key={r.satir}>
                    <Td className="tabular text-ink-2">{r.satir}</Td>
                    <Td className="whitespace-nowrap">{r.ham.ad_soyad || "—"}</Td>
                    <Td className="text-ink-2">{r.ham.eposta || "—"}</Td>
                    <Td>{r.ham.birim || "—"}</Td>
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
      {!eklendi && (
        <Button variant="primary" disabled={!hazir || a.busy} onClick={() => void ekle()}>
          <UserPlus size={15} /> {satirlar.length ? `${satirlar.length} kişiyi işe al` : "İşe al"}
        </Button>
      )}
    </div>
  );
}
