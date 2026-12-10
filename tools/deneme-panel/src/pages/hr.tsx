/**
 * Puantaj (aylık bordro çıktısı), izin talepleri ve onay kuyruğu. Sunucu uçları:
 * /crm-reports/payroll, /leave-types, /leave-requests, /leave-balances, /corrections, /field-days.
 */
import type {
  Correction as CorrectionSchema,
  CorrectionsResponse,
  DeclarationsResponse,
  FieldDaysListResponse,
  LeaveBalanceResponse,
  LeaveRequest as LeaveRequestSchema,
  LeaveRequestsResponse,
  LeaveTypesAdminResponse,
  ManagedOfficesResponse,
  OvertimeListResponse,
  PayrollResponse,
} from "@gtts/api";
import type { z } from "zod";
import { Check, Download, FileSpreadsheet, Palmtree, Plus, Undo2, X } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, download, send, useApi } from "../api";
import { Feedback, useAction } from "../components/action";
import { Async, Badge, Bilgi, Button, Card, Drawer, Empty, Field, Input, Notice, PageHeader, RefreshButton, Select, Stat, Table, Td, tiklanirSatir } from "../components/ui";
import { bugun, GUN_DURUMU, KATEGORILER, saat, sure, tarihKisa, yerelAn, yerelSaat, yerelTarih, zamanDamgasi } from "../format";
import { canAny, yonetirYaDaIk, type Yetkim } from "../manage";
import { saatMetni, SpRozeti, UcretRozeti } from "./is";
import { rozetleriYenile } from "../nav";

type Payroll = z.infer<typeof PayrollResponse>;
type PayrollPerson = Payroll["kisiler"][number];
type Offices = z.infer<typeof ManagedOfficesResponse>;
type Overtime = z.infer<typeof OvertimeListResponse>;
type Declarations = z.infer<typeof DeclarationsResponse>;
type OvertimeWeek = Overtime["haftalar"][number];
type LeaveTypes = z.infer<typeof LeaveTypesAdminResponse>;
type LeaveRequests = z.infer<typeof LeaveRequestsResponse>;
type LeaveRequest = z.infer<typeof LeaveRequestSchema>;
type Balance = z.infer<typeof LeaveBalanceResponse>;
type Corrections = z.infer<typeof CorrectionsResponse>;
type Correction = z.infer<typeof CorrectionSchema>;
type FieldDays = z.infer<typeof FieldDaysListResponse>;

const gun = (g: number) => g.toLocaleString("tr-TR", { maximumFractionDigits: 1 });
const kisiAdi = (p: { ad_soyad: string | null; crm_personel_id: string }) => p.ad_soyad ?? p.crm_personel_id;

// ───────────────────────────── Puantaj ─────────────────────────────

export function PayrollPage() {
  const [ay, setAy] = useState(bugun().slice(0, 7));
  const [ofis, setOfis] = useState("");
  const q = `ay=${ay}${ofis ? `&ofis=${encodeURIComponent(ofis)}` : ""}`;
  const state = useApi<Payroll>(`crm-reports/payroll?${q}`);
  const offices = useApi<Offices>("manage/offices");
  const [secili, setSecili] = useState<PayrollPerson | null>(null);
  const a = useAction();
  const indir = (format: "xlsx" | "csv", gorunum: "ozet" | "gunluk" = "ozet") =>
    a.run(() => download(`crm-reports/payroll?${q}&format=${format}&gorunum=${gorunum}`, `bordro-${ay}.${format}`));

  return (
    <>
      <PageHeader
        title="Puantaj"
        description="Aylık çalışma çizelgesi: gün gün geliş-çıkış, net çalışma, haftalık 45 saati aşan süre, izin ve devamsızlık. Muhasebe için Excel ya da CSV olarak indir."
        bilgi={
          <>
            <p>Puantajı yalnızca İK ve muhasebe görür. Ekranın her açılışı ve her indirme denetim kaydına yazılır.</p>
            <p>
              Excel dosyasında kişi başına özet ve gün başına satırlar iki ayrı sayfadadır. Dosya başlıkları Ayarlar'daki diline, CSV'deki sayılar bölge
              biçimine göre yazılır.
            </p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Card className="mb-6">
        <div className="grid items-end gap-3 md:grid-cols-[11rem_14rem_1fr]">
          <Field label="Ay">
            <Input type="month" value={ay} max={bugun().slice(0, 7)} onChange={(e) => e.target.value && setAy(e.target.value)} />
          </Field>
          <Field label="Ofis">
            <Select value={ofis} onChange={setOfis} placeholder="Bütün ofisler" options={(offices.data?.ofisler ?? []).map((o) => ({ value: o.kod, label: o.ad }))} />
          </Field>
          <div className="flex flex-wrap gap-2 md:justify-end">
            <Button variant="primary" onClick={() => void indir("xlsx")} disabled={a.busy}>
              <FileSpreadsheet size={15} /> Excel
            </Button>
            <Button onClick={() => void indir("csv")} disabled={a.busy}>
              <Download size={15} /> CSV (kişi başına)
            </Button>
            <Button onClick={() => void indir("csv", "gunluk")} disabled={a.busy}>
              <Download size={15} /> CSV (gün başına)
            </Button>
          </div>
        </div>
        <div className="mt-3 empty:hidden">
          <Feedback a={a} />
        </div>
      </Card>
      <PuantajDosyalari ofisler={offices.data?.ofisler ?? []} />
      <Async state={state}>
        {(p) => {
          const t = p.kisiler.reduce(
            (s, k) => ({
              net: s.net + k.toplam.net_calisma_sn,
              fazla: s.fazla + (k.toplam.haftalik_fazla_sn ?? 0),
              izin: s.izin + k.toplam.izin_gun,
              devamsiz: s.devamsiz + k.toplam.devamsiz_gun,
            }),
            { net: 0, fazla: 0, izin: 0, devamsiz: 0 },
          );
          return (
            <div className="space-y-6">
              {!p.kesin && <Notice tone="info">Ay henüz kapanmadı ya da bazı günler yeniden hesaplanıyor; değerler değişebilir. Süren gün çizelgede yer almaz.</Notice>}
              <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                <Stat
                  label="Personel"
                  value={p.kisiler.length}
                  bilgi="Etkin tam zamanlı çalışanlar ve ay içinde kaydı olan herkes. Serbest uzmanların puantajı olmaz; hakedişleri ayrı hesaplanır."
                />
                <Stat
                  label="Toplam net çalışma"
                  value={sure(t.net)}
                  bilgi="Kapanmış günlerin net çalışması: molalar düşülür; toplantı, saha ve açıklanmamış süre dahildir."
                />
                <Stat
                  label="Haftalık fazla çalışma"
                  value={sure(t.fazla)}
                  tone={t.fazla > 0 ? "warning" : undefined}
                  hint="45 saati aşan"
                  bilgi={
                    <>
                      <p>Yalnızca Türkiye'deki çalışanlar için hesaplanır; diğerlerinde tabloda “—” görünür.</p>
                      <p>Bu toplam onay bekleyen ve reddedilen haftaları da içerir; bordroya onaylı fazla çalışma esas alınır.</p>
                    </>
                  }
                />
                <Stat
                  label="Devamsız gün"
                  value={t.devamsiz}
                  tone={t.devamsiz > 0 ? "critical" : undefined}
                  hint={`İzin: ${gun(t.izin)} gün`}
                  bilgi="Çalışma beklenen, normal bir günde hiç geliş kaydı yoksa devamsız sayılır. İzin, tatil, rapor ve saha günleri devamsızlık sayılmaz."
                />
              </div>
              <Card>
                {p.kisiler.length === 0 ? (
                  <Empty title="Bu ay için kayıt yok" />
                ) : (
                  <Table
                    head={[
                      "Personel",
                      "Çalışılan gün",
                      "Net çalışma",
                      "Beklenen",
                      "Fark",
                      "Fazla (45 sa)",
                      "Onaylı fazla",
                      <span className="inline-flex items-center gap-1">
                        Tatilde
                        <Bilgi etiket="Tatilde hakkında bilgi">
                          Resmi ya da şirket tatilinde, izinde ya da raporluyken yapılan çalışma (mola hariç). Hafta sonu çalışması buraya girmez.
                        </Bilgi>
                      </span>,
                      <span className="inline-flex items-center gap-1">
                        İzin
                        <Bilgi etiket="İzin hakkında bilgi">
                          İzinli iş günü sayısı: tam gün izin 1, yarım gün izin ve arifeye denk gelen izin 0,5 sayılır. Saatlik izin bu sayıya girmez.
                        </Bilgi>
                      </span>,
                      <span className="inline-flex items-center gap-1">
                        Raporlu
                        <Bilgi etiket="Raporlu hakkında bilgi">
                          Takvim günüyle sayılır: rapordaki hafta tatili ve resmi tatil de raporlu gündür. Onay bekleyen rapor da sayılır.
                        </Bilgi>
                      </span>,
                      "Devamsız",
                      "Açıklanmamış",
                    ]}
                  >
                    {p.kisiler.map((k) => {
                      const fark = k.toplam.net_calisma_sn - k.toplam.beklenen_sn;
                      return (
                        <tr key={k.employee_id} {...tiklanirSatir(() => setSecili(k))}>
                          <Td>
                            <div className="font-medium whitespace-nowrap">{kisiAdi(k)}</div>
                            <div className="text-xs whitespace-nowrap text-ink-2">
                              {k.crm_personel_id}
                              {k.ofis ? ` · ${k.ofis}` : ""}
                            </div>
                          </Td>
                          <Td className="tabular">{k.toplam.calisilan_gun}</Td>
                          <Td className="tabular font-medium whitespace-nowrap">{sure(k.toplam.net_calisma_sn)}</Td>
                          <Td className="tabular whitespace-nowrap text-ink-2">{sure(k.toplam.beklenen_sn)}</Td>
                          <Td className={`tabular whitespace-nowrap ${fark < 0 ? "text-critical-ink" : "text-ink-2"}`}>
                            {fark < 0 ? "−" : "+"}
                            {sure(Math.abs(fark))}
                          </Td>
                          <Td className="tabular whitespace-nowrap">{k.toplam.haftalik_fazla_sn === null ? "—" : sure(k.toplam.haftalik_fazla_sn)}</Td>
                          <Td className="tabular whitespace-nowrap">
                            {k.toplam.onayli_fazla_sn === null ? "—" : sure(k.toplam.onayli_fazla_sn)}
                            {k.toplam.onay_bekleyen_hafta > 0 && (
                              <div className="text-xs text-warning-ink">{k.toplam.onay_bekleyen_hafta} hafta onay bekliyor</div>
                            )}
                          </Td>
                          <Td className="tabular whitespace-nowrap">{sure(k.toplam.tatil_calismasi_sn)}</Td>
                          <Td className="tabular">{gun(k.toplam.izin_gun)}</Td>
                          <Td className="tabular">{k.toplam.raporlu_gun}</Td>
                          <Td className={`tabular ${k.toplam.devamsiz_gun > 0 ? "font-medium text-critical-ink" : ""}`}>{k.toplam.devamsiz_gun}</Td>
                          <Td className="tabular whitespace-nowrap text-ink-2">{sure(k.toplam.aciklanmamis_sn)}</Td>
                        </tr>
                      );
                    })}
                  </Table>
                )}
              </Card>
              <p className="text-xs text-ink-2">
                Açıklanmamış süre net çalışmanın içindedir; ayrıca bilgi olarak gösterilir. Haftalık fazla çalışma Pazartesi–Pazar haftasıyla hesaplanır ve haftanın bittiği aya yazılır; bordroya onaylı fazla çalışma esas alınır (yönetici Onay kuyruğunda karar verir). Her
                çıktı denetim kaydına yazılır.
              </p>
            </div>
          );
        }}
      </Async>
      <Drawer open={secili !== null} onClose={() => setSecili(null)} title={secili ? kisiAdi(secili) : ""} subtitle={`${ay} günlük çizelge`}>
        {secili && (
          <>
            <KisiPuantajDosyasi k={secili} ay={ay} />
            <PayrollDays k={secili} />
          </>
        )}
      </Drawer>
    </>
  );
}

/**
 * Kişi başına geliş-çıkış çizelgesi: seçilen tarih aralığında her çalışan için ayrı bir Excel dosyası, hepsi tek ZIP.
 * Dosyada her gün bir satırdır: tarih, gün, geliş, çıkış ve açıklama (izin, tatil, gelmedi…).
 */
function PuantajDosyalari({ ofisler }: { ofisler: Offices["ofisler"] }) {
  const [from, setFrom] = useState(`${bugun().slice(0, 7)}-01`);
  const [to, setTo] = useState(bugun());
  const [ofis, setOfis] = useState("");
  const a = useAction();
  const gecerli = !!from && !!to && from <= to && to <= bugun();
  const indir = () =>
    a.run(() =>
      download(
        `crm-reports/attendance-sheets?from=${from}&to=${to}${ofis ? `&ofis=${encodeURIComponent(ofis)}` : ""}&format=xlsx`,
        `puantaj-${from}_${to}.zip`,
      ),
    );
  return (
    <Card
      className="mb-6"
      title="Kişi başına geliş-çıkış (Excel)"
      bilgi={
        <>
          <p>
            Seçilen tarihler arasında her çalışan için ayrı bir Excel dosyası üretilir; hepsi tek bir ZIP dosyasında iner. Her gün bir satırdır: tarih, gün, geliş ve
            çıkış saati (çalışanın yerel saatiyle) ve açıklama (izinli, resmi tatil, hafta tatili, gelmedi, çıkış tahmini).
          </p>
          <p>Kaynak puantajla aynıdır: kapanmış günler ve onaylanmış düzeltmeler. Süren gün boş kalır. Aralık en fazla 366 gündür. Her indirme denetim kaydına yazılır.</p>
        </>
      }
    >
      <div className="grid items-end gap-3 md:grid-cols-[11rem_11rem_14rem_1fr]">
        <Field label="Başlangıç">
          <Input type="date" value={from} max={to || bugun()} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="Bitiş">
          <Input type="date" value={to} min={from} max={bugun()} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <Field label="Ofis">
          <Select value={ofis} onChange={setOfis} placeholder="Bütün ofisler" options={ofisler.map((o) => ({ value: o.kod, label: o.ad }))} />
        </Field>
        <div className="flex md:justify-end">
          <Button variant="primary" onClick={() => void indir()} disabled={a.busy || !gecerli}>
            <FileSpreadsheet size={15} /> Kişi başına Excel (ZIP)
          </Button>
        </div>
      </div>
      <div className="mt-3 empty:hidden">
        <Feedback a={a} />
      </div>
    </Card>
  );
}

/** Çekmecedeki kişinin o ayki geliş-çıkış Excel'i (ay sürüyorsa bugüne kadar). */
function KisiPuantajDosyasi({ k, ay }: { k: PayrollPerson; ay: string }) {
  const a = useAction();
  const from = `${ay}-01`;
  const ayinSonu = new Date(Date.UTC(Number(ay.slice(0, 4)), Number(ay.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const to = ayinSonu < bugun() ? ayinSonu : bugun();
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2">
      <Button
        onClick={() =>
          void a.run(() =>
            download(`crm-reports/attendance-sheets?from=${from}&to=${to}&kisi=${k.employee_id}&format=xlsx`, `puantaj-${k.crm_personel_id}-${from}_${to}.xlsx`),
          )
        }
        disabled={a.busy}
      >
        <FileSpreadsheet size={15} /> Geliş-çıkış Excel'i
      </Button>
      <Feedback a={a} />
    </div>
  );
}

function PayrollDays({ k }: { k: PayrollPerson }) {
  return (
    <div className="space-y-5">
      {k.haftalar.some((h) => h.fazla_sn > 0) && (
        <Notice tone="info">
          {k.haftalar
            .filter((h) => h.fazla_sn > 0)
            .map(
              (h) =>
                `${tarihKisa(h.hafta_baslangic)} haftası: ${sure(h.fazla_sn)} fazla, ${h.onay_bekliyor ? "onay bekliyor" : h.onayli_fazla_sn === null ? "karar yok" : `${sure(h.onayli_fazla_sn)} onaylı`}`,
            )
            .join(" · ")}
        </Notice>
      )}
      {k.gunler.length === 0 ? (
        <Empty title="Kapanmış gün yok" />
      ) : (
        <Table head={["Gün", "Durum", "Geliş", "Çıkış", "Net", "Beklenen"]}>
          {k.gunler.map((g) => (
            <tr key={g.tarih}>
              <Td className="whitespace-nowrap">{tarihKisa(g.tarih)}</Td>
              <Td className="whitespace-nowrap">
                {GUN_DURUMU[g.gun_durumu]}
                {g.gunluk_sinir_asildi && (
                  <span className="ml-1.5">
                    <Badge tone="warning">11 sa</Badge>
                  </span>
                )}
              </Td>
              <Td className="tabular">{saat(g.gelis)}</Td>
              <Td className="tabular">
                {saat(g.cikis)}
                {g.tahmini_cikis && <span className="ml-1 text-xs text-ink-2" title="Kapanış olayı yok; son etkinlikten">~</span>}
              </Td>
              <Td className="tabular font-medium whitespace-nowrap">{sure(g.net_calisma_sn)}</Td>
              <Td className="tabular whitespace-nowrap text-ink-2">{sure(g.beklenen_sn)}</Td>
            </tr>
          ))}
        </Table>
      )}
    </div>
  );
}

// ───────────────────────────── İzinlerim ─────────────────────────────

const IZIN_DURUMU: Record<NonNullable<LeaveRequest["durum"]>, { ad: string; tone: "good" | "warning" | "critical" | "neutral" }> = {
  BEKLIYOR: { ad: "Onay bekliyor", tone: "warning" },
  ONAYLANDI: { ad: "Onaylandı", tone: "good" },
  REDDEDILDI: { ad: "Reddedildi", tone: "critical" },
  IPTAL: { ad: "İptal", tone: "neutral" },
};

const HAREKET = { HAK_EDIS: "Hak ediş", KULLANIM: "Kullanım", DUZELTME: "Düzeltme" } as const;

function izinAraligi(i: { baslangic: string; bitis: string }): string {
  const b = Date.parse(i.baslangic);
  const s = Date.parse(i.bitis);
  // Tam gün izin iş günü sınırlarında (05:00–05:00) başlar ve biter.
  const tamGun = yerelSaat(b) === "05:00" && yerelSaat(s) === "05:00";
  const t = (an: number) => new Date(`${yerelTarih(an)}T12:00:00Z`).toLocaleDateString("tr-TR", { day: "numeric", month: "short", timeZone: "UTC" });
  if (tamGun) {
    const son = s - 86_400_000;
    return yerelTarih(b) === yerelTarih(son) ? t(b) : `${t(b)} – ${t(son)}`;
  }
  return `${t(b)} ${saat(i.baslangic)}–${saat(i.bitis)}`;
}

export function LeavePage({ yetki }: { yetki: Yetkim }) {
  const bakiye = useApi<Balance>("me/leave-balance");
  const turler = useApi<LeaveTypes>("leave-types");
  const bas = bugun();
  const talepler = useApi<LeaveRequests>(`leave-requests?from=${bas.slice(0, 4)}-01-01&to=${Number(bas.slice(0, 4)) + 1}-12-31`);
  const benim = (talepler.data?.izinler ?? []).filter((i) => i.calisan.employee_id === yetki.employee_id);
  const [form, setForm] = useState(false);
  const yenile = () => {
    bakiye.reload();
    talepler.reload();
  };

  return (
    <>
      <PageHeader
        title="İzinlerim"
        description="Yıllık izin bakiyen, izin taleplerin ve kararlar. Talep yöneticine gider; sağlık raporu İK'ya gider."
        bilgi={
          <>
            <p>
              Yöneticinin etkin bir vekili varsa talep vekile, yöneticin izindeyse ve vekili yoksa bir üst kademeye gider. Bakiyen yetmese de talep
              gönderebilirsin; onaylanırsa kalacak bakiye gösterilir.
            </p>
            <p>Sağlık raporunun kapsadığı günler, İK onaylamadan da izinli sayılır.</p>
          </>
        }
      >
        <RefreshButton onClick={yenile} loading={talepler.loading} />
        <Button variant="primary" onClick={() => setForm(true)}>
          <Plus size={15} /> İzin iste
        </Button>
      </PageHeader>
      <div className="grid gap-6 lg:grid-cols-[18rem_1fr]">
        <div className="space-y-6">
          <Async state={bakiye}>
            {(b) => (
              <Card>
                <div className="flex items-center gap-1.5 text-xs font-medium text-ink-2">
                  <span>Kalan yıllık izin</span>
                  <Bilgi etiket="Kalan yıllık izin hakkında bilgi">
                    <p>
                      Türkiye'deki çalışanlarda her işe giriş yıl dönümünde o kıdem yılının hakkı eklenir: 1–5 yıl 14 gün, 6–14 yıl 20 gün, 15 yıl ve
                      üstü 26 gün. 18 yaş ve altında ya da 50 yaş ve üstünde en az 20 gündür.
                    </p>
                    <p>Onaylanan izin bakiyeden düşer, iptal edilen geri eklenir. Bakiyeyi yalnızca İK gerekçe yazarak düzeltebilir.</p>
                  </Bilgi>
                </div>
                <div className="mt-2 text-5xl font-semibold tracking-tight">
                  {gun(b.bakiye_gun)}
                  <span className="ml-2 text-lg font-normal text-ink-2">gün</span>
                </div>
                {b.hareketler.length > 0 && (
                  <ul className="mt-5 space-y-2 border-t border-hairline pt-4 text-sm">
                    {b.hareketler.slice(0, 6).map((h, i) => (
                      <li key={i} className="flex justify-between gap-3">
                        <span className="text-ink-2">
                          {HAREKET[h.hareket]}
                          <span className="block text-xs">{zamanDamgasi(h.zaman)}</span>
                        </span>
                        <span className="tabular font-medium">{h.gun > 0 ? `+${gun(h.gun)}` : gun(h.gun)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            )}
          </Async>
        </div>
        <Async state={talepler}>
          {() => (
            <Card
              title="Taleplerim"
              bilgi={
                <>
                  <p>
                    Gün, bakiyeden düşecek iş günüdür: hafta tatili ve resmi tatil sayılmaz, yarım gün tatil 0,5 sayılır. Bakiyeden düşmeyen türlerde “—”
                    görünür.
                  </p>
                  <p>
                    Bekleyen talebi her zaman geri çekebilirsin. Onaylı izni başlamadan iptal edebilirsin; başladıktan sonra yalnızca İK iptal eder. İptal
                    edilen iznin günleri bakiyene geri eklenir.
                  </p>
                </>
              }
            >
              {benim.length === 0 ? (
                <Empty title="Bu yıl izin talebin yok">“İzin iste” ile yıllık izin, mazeret izni ya da rapor girebilirsin.</Empty>
              ) : (
                <Table head={["Tarih", "Tür", "Gün", "Durum", "Not", ""]}>
                  {benim.map((i) => (
                    <LeaveRow key={i.id} i={i} onChange={yenile} />
                  ))}
                </Table>
              )}
            </Card>
          )}
        </Async>
      </div>
      <Drawer open={form} onClose={() => setForm(false)} title="İzin iste" subtitle="Talep onaylanınca planın ve puantajın güncellenir">
        {turler.data && (
          <LeaveForm
            turler={turler.data.turler.filter((t) => t.aktif)}
            onDone={() => {
              setForm(false);
              yenile();
            }}
          />
        )}
      </Drawer>
    </>
  );
}

function LeaveRow({ i, onChange }: { i: LeaveRequest; onChange: () => void }) {
  const a = useAction();
  const d = i.durum ? IZIN_DURUMU[i.durum] : null;
  return (
    <tr>
      <Td className="whitespace-nowrap font-medium">{izinAraligi(i)}</Td>
      <Td>{i.tur ?? "—"}</Td>
      <Td className="tabular">{i.dusulen_gun === null ? "—" : gun(i.dusulen_gun)}</Td>
      <Td>{d && <Badge tone={d.tone}>{d.ad}</Badge>}</Td>
      <Td className="max-w-56 text-ink-2">
        {i.not_metni ?? "—"}
        {i.karar_gerekcesi && <div className="text-xs">Karar: {i.karar_gerekcesi}</div>}
        {a.error && <div className="text-xs text-critical-ink">{a.error}</div>}
      </Td>
      <Td className="text-right">
        {i.iptal_edebilir && (
          <Button disabled={a.busy} onClick={() => void a.run(() => send("POST", `leave-requests/${i.id}/cancel`, {})).then((ok) => ok && onChange())}>
            <Undo2 size={14} /> {i.durum === "BEKLIYOR" ? "Geri çek" : "İptal et"}
          </Button>
        )}
      </Td>
    </tr>
  );
}

function LeaveForm({ turler, onDone }: { turler: LeaveTypes["turler"]; onDone: () => void }) {
  const [turId, setTurId] = useState(String(turler[0]?.id ?? ""));
  const tur = turler.find((t) => String(t.id) === turId);
  const [f, setF] = useState({ ilk: bugun(), son: bugun(), tarih: bugun(), yarim: "SABAH", bas: "09:00", bit: "11:00", not: "" });
  const [sonuc, setSonuc] = useState<number | null>(null);
  const a = useAction();
  const iso = (tarih: string, s: string) => yerelAn(tarih, s);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!tur) return;
    const aralik =
      tur.birim === "GUN"
        ? { kapsam: "GUN", ilk_gun: f.ilk, son_gun: f.son }
        : tur.birim === "YARIM_GUN"
          ? { kapsam: "YARIM_GUN", tarih: f.tarih, yarim: f.yarim }
          : { kapsam: "SAAT", baslangic: iso(f.tarih, f.bas), bitis: iso(f.tarih, f.bit) };
    const ok = await a.run(async () => {
      const r = await send<{ bakiye_sonrasi_gun: number }>("POST", "leave-requests", {
        id: crypto.randomUUID(),
        leave_type_id: tur.id,
        aralik,
        ...(f.not.trim() ? { not_metni: f.not.trim() } : {}),
      });
      setSonuc(r.bakiye_sonrasi_gun);
    });
    if (ok) setTimeout(onDone, 1500);
  };
  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="İzin türü">
        <Select value={turId} onChange={setTurId} options={turler.map((t) => ({ value: String(t.id), label: t.ad }))} />
      </Field>
      {tur?.ozel_nitelikli && <Notice tone="info">Rapor İK'ya gider; yöneticin yalnızca “izinli” olduğunu görür. Nota tanı yazma.</Notice>}
      {tur?.birim === "GUN" && (
        <div className="grid grid-cols-2 gap-3">
          <Field label="İlk gün">
            <Input type="date" required value={f.ilk} onChange={(e) => setF({ ...f, ilk: e.target.value, son: e.target.value > f.son ? e.target.value : f.son })} />
          </Field>
          <Field label="Son gün">
            <Input type="date" required min={f.ilk} value={f.son} onChange={(e) => setF({ ...f, son: e.target.value })} />
          </Field>
        </div>
      )}
      {tur && tur.birim !== "GUN" && (
        <Field label="Tarih">
          <Input type="date" required value={f.tarih} onChange={(e) => setF({ ...f, tarih: e.target.value })} />
        </Field>
      )}
      {tur?.birim === "YARIM_GUN" && (
        <Field label="Hangi yarım">
          <Select
            value={f.yarim}
            onChange={(v) => setF({ ...f, yarim: v })}
            options={[
              { value: "SABAH", label: "Sabah (öğle arasına kadar)" },
              { value: "OGLEDEN_SONRA", label: "Öğleden sonra" },
            ]}
          />
        </Field>
      )}
      {tur?.birim === "SAAT" && (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Başlangıç">
            <Input type="time" required value={f.bas} onChange={(e) => setF({ ...f, bas: e.target.value })} />
          </Field>
          <Field label="Bitiş">
            <Input type="time" required value={f.bit} onChange={(e) => setF({ ...f, bit: e.target.value })} />
          </Field>
        </div>
      )}
      <Field label="Not" hint="Geçmiş ya da başlamış bir gün için gerekçe zorunlu.">
        <Input maxLength={500} value={f.not} onChange={(e) => setF({ ...f, not: e.target.value })} />
      </Field>
      {sonuc !== null && <Notice tone="good">Talep gönderildi. Onaylanırsa kalacak bakiye: {gun(sonuc)} gün.</Notice>}
      <Feedback a={{ ...a, done: null }} />
      <Button type="submit" variant="primary" disabled={a.busy || !tur || sonuc !== null}>
        <Palmtree size={15} /> Talebi gönder
      </Button>
    </form>
  );
}

// ───────────────────────────── Onay kuyruğu ─────────────────────────────

const DUZELTME_TURU: Record<Correction["tur"], string> = {
  SINIFLANDIRMA: "Sınıflandırma",
  GOREV: "Göreve yazma",
  SAHA: "Müşterideydim",
  MESAI: "Geliş / çıkış saati",
};
const KATEGORI = { TOPLANTI: "toplantı", MOLA: "mola", DIGER: "diğer" } as const;

function duzeltmeOzeti(c: Correction): string {
  const d = c.yeni_deger;
  if (d.tur === "MESAI") return [d.gelis && `geliş ${saat(d.gelis)}`, d.cikis && `çıkış ${saat(d.cikis)}`].filter(Boolean).join(", ");
  const aralik = `${saat(d.aralik.baslangic)}–${saat(d.aralik.bitis)}`;
  if (d.tur === "SINIFLANDIRMA") return `${aralik} → ${KATEGORI[d.kategori]}`;
  if (d.tur === "SAHA") return `${aralik} sahada${d.crm_musteri_id ? ` · müşteri ${d.crm_musteri_id}` : ""}${d.not_metni ? ` · ${d.not_metni}` : ""}`;
  return aralik;
}

/** Talep anındaki kayıt (sunucu doldurur): geliş/çıkış ya da aralıktaki zaman çizelgesi. */
type EskiDeger = {
  gelis?: string | null;
  cikis?: string | null;
  tahmini_cikis?: boolean;
  zaman_cizelgesi?: { baslangic: string; bitis: string; kategori: string }[];
};

/** Şimdiki kayıt: MESAI'de değişen saatler, aralık türlerinde aralığa düşen süre kategori kategori. */
function eskiOzeti(c: Correction): string {
  const e = (c.eski_deger && typeof c.eski_deger === "object" ? c.eski_deger : {}) as EskiDeger;
  const d = c.yeni_deger;
  if (d.tur === "MESAI") {
    const p: string[] = [];
    if (d.gelis) p.push(`geliş ${e.gelis ? saat(e.gelis) : "yok"}`);
    if (d.cikis) p.push(`çıkış ${e.cikis ? `${saat(e.cikis)}${e.tahmini_cikis ? " (tahmini)" : ""}` : "yok"}`);
    return p.join(", ") || "—";
  }
  if (!Array.isArray(e.zaman_cizelgesi)) return "—";
  const bas = Date.parse(d.aralik.baslangic);
  const bit = Date.parse(d.aralik.bitis);
  const top = new Map<string, number>();
  for (const z of e.zaman_cizelgesi) {
    const sn = (Math.min(bit, Date.parse(z.bitis)) - Math.max(bas, Date.parse(z.baslangic))) / 1000;
    if (sn > 0) top.set(z.kategori, (top.get(z.kategori) ?? 0) + sn);
  }
  if (top.size === 0) return "kayıt yok";
  return [...top]
    .sort((a, b) => b[1] - a[1])
    .map(([k, sn]) => `${(KATEGORILER.find((x) => x.id === k)?.ad ?? k).toLocaleLowerCase("tr")} ${sure(sn)}`)
    .join(", ");
}

/** Yöneticiler ve İK; Açık Görev ilanı yayımlayabilenler (GOREV_ATA) de teslim beyanlarına karar verir. */
export const showApprovals = (y: Yetkim): boolean => yonetirYaDaIk(y) || canAny(y, "GOREV_ATA");

/** Karar vermen beklenen talep sayısı (menüdeki rozet). */
export async function onayBekleyen(): Promise<number> {
  const [i, d, s, f, b] = await Promise.all([
    api<LeaveRequests>("leave-requests?bekleyen=true"),
    api<Corrections>("corrections?bekleyen=true"),
    api<FieldDays>("field-days?bekleyen=true"),
    api<Overtime>("overtime?bekleyen=true"),
    api<Declarations>("declarations"),
  ]);
  return [i.izinler, d.duzeltmeler, s.saha_gunleri, f.haftalar, b.beyanlar].reduce((n, l) => n + l.filter((x) => x.karar_verebilir).length, 0);
}

export function ApprovalsPage() {
  const izinler = useApi<LeaveRequests>("leave-requests?bekleyen=true");
  const duzeltmeler = useApi<Corrections>("corrections?bekleyen=true");
  const saha = useApi<FieldDays>("field-days?bekleyen=true");
  const fazla = useApi<Overtime>("overtime?bekleyen=true");
  const beyanlar = useApi<Declarations>("declarations");
  const yenile = () => {
    izinler.reload();
    duzeltmeler.reload();
    saha.reload();
    fazla.reload();
    beyanlar.reload();
    rozetleriYenile();
  };
  const toplam =
    (izinler.data?.izinler.length ?? 0) +
    (duzeltmeler.data?.duzeltmeler.length ?? 0) +
    (saha.data?.saha_gunleri.length ?? 0) +
    (fazla.data?.haftalar.length ?? 0) +
    (beyanlar.data?.beyanlar.length ?? 0);
  const yukleniyor = izinler.loading || duzeltmeler.loading || saha.loading || fazla.loading || beyanlar.loading;
  return (
    <>
      <PageHeader
        title="Onay kuyruğu"
        description="Karar vermen beklenen izin talepleri, zaman düzeltmeleri, saha bildirimleri, haftalık fazla çalışma ve serbest uzmanların iş beyanları. Ret için gerekçe yazılır; çalışana bildirim gider."
        bilgi={
          <>
            <p>
              Talep çalışanın doğrudan yöneticisine gider. Yöneticinin etkin bir vekili varsa vekile, yönetici izindeyse ve vekili yoksa bir üst kademeye geçer;
              onaylayanı olmayan talep İK'ya düşer. Burada yalnızca sana düşenler görünür.
            </p>
            <p>Kimse kendi talebine karar veremez. Her karar denetim kaydına yazılır.</p>
          </>
        }
      >
        <RefreshButton onClick={yenile} loading={yukleniyor} />
      </PageHeader>
      {!yukleniyor && toplam === 0 && (
        <Card>
          <Empty title="Bekleyen talep yok">Ekibinden yeni bir talep geldiğinde burada ve bildirimlerinde görünür.</Empty>
        </Card>
      )}
      <div className="space-y-6">
        <Async state={izinler}>
          {(d) =>
            d.izinler.length > 0 && (
              <Card
                title={`İzin talepleri (${d.izinler.length})`}
                bilgi={
                  <>
                    <p>Gün, bakiyeden düşecek iş günüdür: hafta tatili ve resmi tatil sayılmaz. Bakiyeden düşmeyen türlerde “—” görünür.</p>
                    <p>Onaylanan izin bakiyeden düşer ve o günler yeniden hesaplanır. Sağlık raporlarına yalnızca İK karar verir.</p>
                  </>
                }
              >
                <Table stack head={["Çalışan", "Tarih", "Tür", "Gün", "Not", ""]}>
                  {d.izinler.map((i) => (
                    <tr key={i.id}>
                      <Td className="font-medium">{kisiAdi(i.calisan)}</Td>
                      <Td label="Tarih" className="whitespace-nowrap">{izinAraligi(i)}</Td>
                      <Td label="Tür">{i.tur ?? "İzin"}</Td>
                      <Td label="Gün" className="tabular">{i.dusulen_gun === null ? "—" : gun(i.dusulen_gun)}</Td>
                      <Td label="Not" className="max-w-56 text-ink-2 max-sm:max-w-none">{i.not_metni ?? "—"}</Td>
                      <Td className="text-right">{i.karar_verebilir && <Decide path={`leave-requests/${i.id}/decision`} onDone={yenile} />}</Td>
                    </tr>
                  ))}
                </Table>
              </Card>
            )
          }
        </Async>
        <Async state={duzeltmeler}>
          {(d) =>
            d.duzeltmeler.length > 0 && (
              <Card
                title={`Zaman düzeltmeleri (${d.duzeltmeler.length})`}
                bilgi={
                  <>
                    <p>“Şimdi”, talep açıldığı andaki kayıttır; “İstenen”, çalışanın istediği değerdir.</p>
                    <p>Onaylanan düzeltme ayrı bir kayıt olarak eklenir ve gün yeniden hesaplanır; bilgisayardan gelen ham kayıt değişmez.</p>
                  </>
                }
              >
                <Table stack head={["Çalışan", "Gün", "Değişiklik", "Gerekçe", ""]}>
                  {d.duzeltmeler.map((c) => (
                    <tr key={c.id}>
                      <Td className="font-medium">{kisiAdi(c.calisan)}</Td>
                      <Td label="Gün" className="whitespace-nowrap">{tarihKisa(c.tarih)}</Td>
                      <Td>
                        <div className="font-medium">{DUZELTME_TURU[c.tur]}</div>
                        <div className="text-xs text-ink-2">Şimdi: {eskiOzeti(c)}</div>
                        <div className="text-xs">İstenen: {duzeltmeOzeti(c)}</div>
                      </Td>
                      <Td label="Gerekçe" className="max-w-64 text-ink-2 max-sm:max-w-none">{c.gerekce}</Td>
                      <Td className="text-right">{c.karar_verebilir && <Decide path={`corrections/${c.id}/decision`} onDone={yenile} />}</Td>
                    </tr>
                  ))}
                </Table>
              </Card>
            )
          }
        </Async>
        <Async state={fazla}>
          {(d) =>
            d.haftalar.length > 0 && (
              <Card
                title={`Fazla çalışma (${d.haftalar.length})`}
                bilgi={
                  <>
                    <p>Türkiye'deki çalışanlarda haftalık net çalışmanın 45 saati aşan kısmı; hafta bittikten sonra buraya gelir.</p>
                    <p>
                      Bir kısmını onaylamak ya da reddetmek gerekçe ister. Karardan sonra hesap değişirse hafta yeniden onaya düşer. Onaylanan süre puantajda
                      ayrı sütunda görünür.
                    </p>
                  </>
                }
              >
                <Table stack head={["Çalışan", "Hafta", "Net çalışma", "45 saati aşan", ""]}>
                  {d.haftalar.map((h) => (
                    <tr key={`${h.calisan.employee_id}-${h.hafta}`}>
                      <Td className="font-medium">{kisiAdi(h.calisan)}</Td>
                      <Td className="whitespace-nowrap max-sm:whitespace-normal">
                        {tarihKisa(h.hafta)} haftası
                        {h.karar && (
                          <div className="text-xs text-warning-ink">
                            Hesap değişti: önceki karar {sure(h.karar.hesaplanan_sn)} üzerinden ({h.karar.durum === "ONAYLANDI" ? `${sure(h.karar.onaylanan_sn)} onaylı` : "reddedildi"})
                          </div>
                        )}
                      </Td>
                      <Td label="Net çalışma" className="tabular whitespace-nowrap">{sure(h.net_calisma_sn)}</Td>
                      <Td label="45 saati aşan" className="tabular font-medium whitespace-nowrap">{sure(h.fazla_sn)}</Td>
                      <Td className="text-right">{h.karar_verebilir && <OvertimeDecide h={h} onDone={yenile} />}</Td>
                    </tr>
                  ))}
                </Table>
              </Card>
            )
          }
        </Async>
        <Async state={saha}>
          {(d) =>
            d.saha_gunleri.length > 0 && (
              <Card
                title={`Saha bildirimleri (${d.saha_gunleri.length})`}
                bilgi={
                  <>
                    <p>Onaylanan saha aralığı çalışma sayılır ve gün yeniden hesaplanır; geliş ya da çıkış saha saatlerinden belirlenebilir.</p>
                    <p>Ekip arkadaşları yalnızca kişinin sahada olduğunu görür; müşteri ve not görünmez.</p>
                  </>
                }
              >
                <Table stack head={["Çalışan", "Zaman", "Müşteri", "Not", ""]}>
                  {d.saha_gunleri.map((s) => (
                    <tr key={s.id}>
                      <Td className="font-medium">{kisiAdi(s.calisan)}</Td>
                      <Td label="Zaman" className="whitespace-nowrap">{izinAraligi(s.aralik)}</Td>
                      <Td label="Müşteri">{s.crm_musteri_id ?? "—"}</Td>
                      <Td label="Not" className="max-w-56 text-ink-2 max-sm:max-w-none">{s.not_metni ?? "—"}</Td>
                      <Td className="text-right">{s.karar_verebilir && <Decide path={`field-days/${s.id}/decision`} onDone={yenile} />}</Td>
                    </tr>
                  ))}
                </Table>
              </Card>
            )
          }
        </Async>
        <Async state={beyanlar}>{(d) => d.beyanlar.length > 0 && <BeyanKuyrugu beyanlar={d.beyanlar} onDone={yenile} />}</Async>
      </div>
    </>
  );
}

/** Serbest uzmanların gönderdiği haftalar: kişi ve hafta başına bir kart; haftanın tamamı birden onaylanır. */
function BeyanKuyrugu({ beyanlar, onDone }: { beyanlar: Declarations["beyanlar"]; onDone: () => void }) {
  const gruplar = new Map<string, Declarations["beyanlar"]>();
  for (const b of beyanlar) {
    const k = `${b.calisan.employee_id}:${b.hafta}`;
    gruplar.set(k, [...(gruplar.get(k) ?? []), b]);
  }
  return (
    <>
      {[...gruplar].map(([k, l]) => (
        <BeyanHaftasi key={k} beyanlar={l} onDone={onDone} />
      ))}
    </>
  );
}

function BeyanHaftasi({ beyanlar, onDone }: { beyanlar: Declarations["beyanlar"]; onDone: () => void }) {
  const a = useAction();
  const ilk = beyanlar[0]!;
  const dakika = beyanlar.reduce((n, b) => n + b.dakika, 0);
  return (
    <Card
      title={`İş beyanı: ${ilk.calisan.ad_soyad ?? "—"}${ilk.calisan.sehir ? ` · ${ilk.calisan.sehir}` : ""} · ${tarihKisa(ilk.hafta)} haftası`}
      bilgi={
        <>
          <p>Açık Görev kartlarına ilanı yayımlayan, diğer kartlara serbest uzmanın yönetici zinciri karar verir.</p>
          <p>
            Onaylanan saatler, sabit ücretli kartta ise onaylanan teslim hakedişe girer. Teslim onaylanınca kart tamamlanır; Açık Görev kartında Açık Görev
            Kupası da verilir. “Haftayı onayla” kartların hepsini onaylar ya da hiçbirini.
          </p>
        </>
      }
      action={
        <Button
          variant="primary"
          disabled={a.busy}
          onClick={() => void a.run(() => send("POST", "declarations/approve", { ids: beyanlar.map((b) => b.id) })).then((ok) => ok && onDone())}
        >
          <Check size={14} /> Haftayı onayla ({beyanlar.length} kart, {saatMetni(dakika)})
        </Button>
      }
    >
      <Table stack head={["Kart", "Süre", "Teslim", "Not", ""]}>
        {beyanlar.map((b) => (
          <tr key={b.id}>
            <Td className="font-medium">
              <div className="flex flex-wrap items-center gap-1.5">
                {b.gorev.baslik} <SpRozeti sp={b.gorev.story_point} /> {b.teslim && <UcretRozeti u={b.gorev.sabit_ucret} />}
                {b.gorev.acik_gorev_id && <Badge tone="warning">Açık görev</Badge>}
              </div>
            </Td>
            <Td label="Süre" className="tabular whitespace-nowrap">{b.dakika ? saatMetni(b.dakika) : "—"}</Td>
            <Td label="Teslim">{b.teslim ? <Badge tone="good">Teslim · IP devri {b.ip_devri_surum}</Badge> : "—"}</Td>
            <Td label="Not" className="max-w-56 text-ink-2 max-sm:max-w-none">{b.not_metni || "—"}</Td>
            <Td className="text-right">{b.karar_verebilir && <Decide path={`declarations/${b.id}/decision`} onDone={onDone} />}</Td>
          </tr>
        ))}
      </Table>
      {a.error && <div className="mt-2 text-xs text-critical-ink">{a.error}</div>}
    </Card>
  );
}

/** Onayla / reddet (ret gerekçesi zorunlu). */
function Decide({ path, onDone }: { path: string; onDone: () => void }) {
  const [red, setRed] = useState(false);
  const [gerekce, setGerekce] = useState("");
  const a = useAction();
  const karar = (k: "ONAYLA" | "REDDET") =>
    void a.run(() => send("POST", path, k === "ONAYLA" ? { karar: k } : { karar: k, gerekce: gerekce.trim() })).then((ok) => ok && onDone());
  if (red)
    return (
      <div className="flex flex-col items-end gap-2 sm:ml-auto sm:max-w-72 max-sm:items-stretch">
        <Input autoFocus placeholder="Ret gerekçesi" maxLength={500} value={gerekce} onChange={(e) => setGerekce(e.target.value)} />
        <div className="flex gap-2">
          <Button onClick={() => setRed(false)}>Vazgeç</Button>
          <Button variant="danger" disabled={a.busy || !gerekce.trim()} onClick={() => karar("REDDET")}>
            Reddet
          </Button>
        </div>
        {a.error && <div className="text-xs text-critical-ink">{a.error}</div>}
      </div>
    );
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex justify-end gap-2">
        <Button disabled={a.busy} onClick={() => setRed(true)}>
          <X size={14} /> Reddet
        </Button>
        <Button variant="primary" disabled={a.busy} onClick={() => karar("ONAYLA")}>
          <Check size={14} /> Onayla
        </Button>
      </div>
      {a.error && <div className="text-xs text-critical-ink">{a.error}</div>}
    </div>
  );
}


/** Fazla çalışma kararı: tamamını onayla, bir kısmını onayla (gerekçeli) ya da reddet (gerekçeli). */
function OvertimeDecide({ h, onDone }: { h: OvertimeWeek; onDone: () => void }) {
  const [mod, setMod] = useState<"" | "kismi" | "red">("");
  const [saatDeger, setSaatDeger] = useState(String(Math.round((h.fazla_sn / 3600) * 4) / 4));
  const [gerekce, setGerekce] = useState("");
  const a = useAction();
  const gonder = (govde: object) =>
    void a.run(() => send("POST", "overtime/decision", { employee_id: h.calisan.employee_id, hafta: h.hafta, ...govde })).then((ok) => ok && onDone());
  const kismiSn = Math.round(Number(saatDeger.replace(",", ".")) * 3600);
  const kismiGecerli = Number.isFinite(kismiSn) && kismiSn >= 0 && kismiSn < h.fazla_sn;
  if (mod)
    return (
      <div className="ml-auto flex max-w-72 flex-col items-end gap-2">
        {mod === "kismi" && (
          <label className="flex items-center gap-2 text-xs text-ink-2">
            Onaylanan (saat)
            <Input className="w-24" inputMode="decimal" value={saatDeger} onChange={(e) => setSaatDeger(e.target.value)} />
          </label>
        )}
        <Input autoFocus placeholder={mod === "red" ? "Ret gerekçesi" : "Kısmi onay gerekçesi"} maxLength={500} value={gerekce} onChange={(e) => setGerekce(e.target.value)} />
        <div className="flex gap-2">
          <Button onClick={() => setMod("")}>Vazgeç</Button>
          {mod === "red" ? (
            <Button variant="danger" disabled={a.busy || !gerekce.trim()} onClick={() => gonder({ karar: "REDDET", gerekce: gerekce.trim() })}>
              Reddet
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={a.busy || !gerekce.trim() || !kismiGecerli}
              onClick={() => gonder({ karar: "ONAYLA", onaylanan_sn: kismiSn, gerekce: gerekce.trim() })}
            >
              <Check size={14} /> {kismiGecerli ? `${sure(kismiSn)} onayla` : "Onayla"}
            </Button>
          )}
        </div>
        {a.error && <div className="text-xs text-critical-ink">{a.error}</div>}
      </div>
    );
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex justify-end gap-2">
        <Button disabled={a.busy} onClick={() => setMod("red")}>
          <X size={14} /> Reddet
        </Button>
        <Button disabled={a.busy} onClick={() => setMod("kismi")}>
          Kısmi
        </Button>
        <Button variant="primary" disabled={a.busy} onClick={() => gonder({ karar: "ONAYLA" })}>
          <Check size={14} /> Tamamını onayla
        </Button>
      </div>
      {a.error && <div className="text-xs text-critical-ink">{a.error}</div>}
    </div>
  );
}
