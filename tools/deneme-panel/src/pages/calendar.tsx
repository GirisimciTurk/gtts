/**
 * Tatil takvimi ve izin türleri (İK). Sunucu: GET/PUT /holidays, GET/POST/PATCH /leave-types.
 * Türkiye takvimi sabit tarihli resmi tatillerle, bilinen yıllarda Diyanet takvimindeki dini bayramlar ve
 * arifeleriyle (13:00'ten sonra, yarım gün) gelir; İK kontrol edip takvimi onaylar. Diğer yıllarda İK bayramın
 * birinci gününü verir, arife ve bayram günleri birlikte eklenir.
 */
import type { HolidaysResponse, LeaveTypesAdminResponse, ManagedOfficesResponse } from "@gtts/api";
import type { z } from "zod";
import { CalendarCheck, CalendarPlus, Plus, Save, Trash2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { send, useApi } from "../api";
import { Feedback, useAction } from "../components/action";
import { Async, Badge, Bilgi, Button, Card, Empty, Field, Input, Notice, PageHeader, Segmented, Select, Table, Td } from "../components/ui";
import { bugun, tarihKisa, zamanDamgasi } from "../format";
import { can, type Yetkim } from "../manage";

type Holidays = z.infer<typeof HolidaysResponse>;
type Holiday = Holidays["tatiller"][number];
type LeaveTypes = z.infer<typeof LeaveTypesAdminResponse>;
type Offices = z.infer<typeof ManagedOfficesResponse>;

interface Satir {
  tarih: string;
  ad: string;
  kapsam: "TAM" | "OGLEDEN_SONRA";
  baslangic_saati: string | null;
  tur: "RESMI" | "SIRKET";
  ofis_kodu: string | null;
  sabit?: boolean;
}

/** Bir günü 'YYYY-MM-DD' olarak ileri/geri kaydırır. */
const gunEkle = (tarih: string, n: number) => {
  const [y, m, d] = tarih.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + n)).toISOString().slice(0, 10);
};

/** Bayram günleri (sunucudaki bayramDays ile aynı): arife yarım gün, Ramazan 3, Kurban 4 tam gün. */
function bayramGunleri(tur: "RAMAZAN" | "KURBAN", birinciGun: string): Satir[] {
  const ad = tur === "RAMAZAN" ? "Ramazan Bayramı" : "Kurban Bayramı";
  const gun = tur === "RAMAZAN" ? 3 : 4;
  return [
    { tarih: gunEkle(birinciGun, -1), ad: `${ad} Arifesi`, kapsam: "OGLEDEN_SONRA", baslangic_saati: "13:00", tur: "RESMI", ofis_kodu: null },
    ...Array.from({ length: gun }, (_, i): Satir => ({
      tarih: gunEkle(birinciGun, i),
      ad: `${ad} ${i + 1}. gün`,
      kapsam: "TAM",
      baslangic_saati: null,
      tur: "RESMI",
      ofis_kodu: null,
    })),
  ];
}

const kapsamYazisi = (t: Pick<Satir, "kapsam" | "baslangic_saati">) =>
  t.kapsam === "TAM" ? "Tam gün" : `Yarım gün · ${t.baslangic_saati ?? "13:00"}'ten sonra`;

const toSatir = (h: Holiday): Satir => ({
  tarih: h.tarih,
  ad: h.ad,
  kapsam: h.kapsam,
  baslangic_saati: h.baslangic_saati?.slice(0, 5) ?? null,
  tur: h.tur,
  ofis_kodu: h.ofis_kodu,
  sabit: h.sabit,
});

export function showCalendar(y: Yetkim): boolean {
  return can(y, "IK");
}

export function CalendarPage() {
  const buYil = Number(bugun().slice(0, 4));
  const [yil, setYil] = useState(String(buYil));
  /** Açık yılın kaydedilmemiş değişikliği: başka yıla geçmeden sorulur (geçince düzenleyici sıfırlanır). */
  const [degisti, setDegisti] = useState(false);
  const yilSec = (v: string) => {
    if (v === yil || (degisti && !window.confirm(`${yil} takviminde kaydedilmemiş değişiklik var; ${v} yılına geçersen kaybolur. Geçilsin mi?`))) return;
    setDegisti(false);
    setYil(v);
  };
  return (
    <>
      <PageHeader
        title="Tatiller ve izin türleri"
        description="Resmi ve şirket tatilleri beklenen çalışmayı ve izin düşümünü belirler. Sabit tarihli resmi tatiller ve Diyanet takvimindeki Ramazan ve Kurban bayramları hazır gelir; arifeler 13:00'ten sonra yarım gün tatildir. Kontrol edip takvimi onaylayın."
        bilgi={
          <>
            <p>Takvimi herkes görür, yalnızca İK değiştirir. Her değişiklik ve onay denetim kaydına yazılır.</p>
            <p>Bu yılın takvimi onaylanana kadar İK'ya haftada bir hatırlatma bildirimi gider; Aralık'ta gelecek yılın takvimi de hatırlatılır.</p>
          </>
        }
      >
        <Segmented
          value={yil}
          onChange={yilSec}
          options={[buYil - 1, buYil, buYil + 1].map((y) => ({ value: String(y), label: String(y) }))}
        />
      </PageHeader>
      <div className="space-y-6">
        <HolidayEditor key={yil} yil={Number(yil)} onDegisti={setDegisti} />
        <LeaveTypesCard />
      </div>
    </>
  );
}

function HolidayEditor({ yil, onDegisti }: { yil: number; onDegisti: (d: boolean) => void }) {
  const state = useApi<Holidays>(`holidays?yil=${yil}`);
  const offices = useApi<Offices>("manage/offices");
  const [liste, setListe] = useState<Satir[]>([]);
  const [degisti, setDegisti] = useState(false);
  const [yeni, setYeni] = useState<Satir>({ tarih: `${yil}-01-01`, ad: "", kapsam: "TAM", baslangic_saati: null, tur: "RESMI", ofis_kodu: null });
  const [bayram, setBayram] = useState<{ tur: "RAMAZAN" | "KURBAN"; tarih: string }>({ tur: "RAMAZAN", tarih: "" });
  const a = useAction();
  useEffect(() => {
    if (state.data) {
      setListe(state.data.tatiller.map(toSatir));
      setDegisti(false);
    }
  }, [state.data]);
  useEffect(() => onDegisti(degisti), [degisti, onDegisti]);

  const ekle = (e: FormEvent) => {
    e.preventDefault();
    if (!yeni.tarih.startsWith(String(yil))) return;
    setListe((l) => [...l, { ...yeni, ad: yeni.ad.trim() }].sort((x, y) => x.tarih.localeCompare(y.tarih)));
    setYeni({ ...yeni, ad: "" });
    setDegisti(true);
  };
  /** Satırları listeye ekler; aynı tarih ve adla olanı ikinci kez eklemez. Döner: eklenen sayısı. */
  const listeyeEkle = (satirlar: Satir[]) => {
    const yeniler = satirlar.filter((t) => t.tarih.startsWith(`${yil}-`) && !liste.some((x) => x.tarih === t.tarih && x.ad === t.ad && !x.ofis_kodu));
    if (yeniler.length === 0) return 0;
    setListe((l) => [...l, ...yeniler].sort((x, y) => x.tarih.localeCompare(y.tarih)));
    setDegisti(true);
    return yeniler.length;
  };
  const bayramEkle = (e: FormEvent) => {
    e.preventDefault();
    if (!bayram.tarih) return;
    listeyeEkle(bayramGunleri(bayram.tur, bayram.tarih));
    setBayram({ ...bayram, tarih: "" });
  };
  const kaydet = (onayla: boolean) =>
    a.run(
      async () => {
        await send("PUT", `holidays?yil=${yil}`, {
          onayla,
          tatiller: liste.map(({ sabit: _s, ...t }) => ({
            ...t,
            baslangic_saati: t.kapsam === "OGLEDEN_SONRA" ? (t.baslangic_saati ?? "13:00") : null,
            ofis_kodu: t.ofis_kodu || null,
          })),
        });
        state.reload();
      },
      onayla ? "Takvim kaydedildi ve onaylandı" : "Takvim kaydedildi; değişen günler yeniden hesaplanıyor",
    );
  const ofisAdi = (k: string | null) => (k ? (offices.data?.ofisler.find((o) => o.kod === k)?.ad ?? k) : "Bütün şirket");

  return (
    <Async state={state}>
      {(d) => (
        <Card
          title={`${yil} tatil takvimi`}
          bilgi={
            <>
              <p>
                Kaydedince değişen tarihlerdeki kapanmış günler yeniden hesaplanır. O tarihleri içeren izinlerin düşülen günü de güncellenir; onaylı izinde
                fark bakiyeye düzeltme olarak eklenir.
              </p>
              <p>“Hazır” işareti, sistemin kendiliğinden eklediği resmi tatilleri gösterir. Listeden kaldırılan tatil silinmez, pasif olur.</p>
            </>
          }
          action={
            d.takvim.onaylandi ? (
              <Badge tone="good" icon={<CalendarCheck size={12} />}>
                Onaylandı{d.takvim.onay_zamani ? ` · ${zamanDamgasi(d.takvim.onay_zamani)}` : ""}
              </Badge>
            ) : (
              <Badge tone="warning">Onay bekliyor</Badge>
            )
          }
        >
          {d.hatirlatmalar.filter((h) => h.yil === yil).map((h) => (
            <div key={`${h.yil}-${h.ulke}`} className="mb-3">
              <Notice tone="info">{h.mesaj}</Notice>
            </div>
          ))}
          {d.oneriler.some((o) => !liste.some((t) => t.tarih === o.tarih && t.ad === o.ad)) && (
            <div className="mb-3">
              <Notice tone="info">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span>
                    Diyanet takvimine göre bu takvimde olmayan bayram günleri var:{" "}
                    {d.oneriler.map((o) => `${o.ad} (${tarihKisa(o.tarih)}${o.kapsam === "OGLEDEN_SONRA" ? ", yarım gün" : ""})`).join(", ")}.
                  </span>
                  <Button onClick={() => listeyeEkle(d.oneriler.map((o) => ({ ...o, tur: "RESMI" as const, ofis_kodu: null })))}>
                    <CalendarPlus size={15} /> Listeye ekle
                  </Button>
                </div>
              </Notice>
            </div>
          )}
          {liste.length === 0 ? (
            <Empty title="Bu yıl için tatil yok" />
          ) : (
            <Table
              head={[
                "Tarih",
                "Tatil",
                "Kapsam",
                <span className="inline-flex items-center gap-1">
                  Tür
                  <Bilgi etiket="Tür hakkında bilgi">
                    Resmi ve şirket tatili hesapta aynı işlenir: o saatlerde çalışma beklenmez ve izin bakiyesinden gün düşülmez. Ayrım yalnızca bilgi içindir.
                  </Bilgi>
                </span>,
                <span className="inline-flex items-center gap-1">
                  Ofis
                  <Bilgi etiket="Ofis hakkında bilgi">
                    Ofise özel tatil yalnızca o ofise bağlı çalışanlara uygulanır; “Bütün şirket” tatili bu takvimi kullanan herkese uygulanır.
                  </Bilgi>
                </span>,
                "",
              ]}
            >
              {liste.map((t, i) => (
                <tr key={`${t.tarih}-${t.ad}-${i}`}>
                  <Td className="whitespace-nowrap">{tarihKisa(t.tarih)}</Td>
                  <Td className="font-medium">
                    {t.ad}
                    {t.sabit && <span className="ml-2 text-xs font-normal text-ink-2">hazır</span>}
                  </Td>
                  <Td className="whitespace-nowrap">{kapsamYazisi(t)}</Td>
                  <Td>{t.tur === "RESMI" ? "Resmi" : "Şirket"}</Td>
                  <Td className="text-ink-2">{ofisAdi(t.ofis_kodu)}</Td>
                  <Td className="text-right">
                    <button
                      aria-label="Kaldır"
                      className="rounded-md p-1.5 text-ink-2 hover:bg-critical/10 hover:text-critical-ink"
                      onClick={() => {
                        setListe((l) => l.filter((_, j) => j !== i));
                        setDegisti(true);
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </Td>
                </tr>
              ))}
            </Table>
          )}
          <form onSubmit={ekle} className="mt-5 grid items-end gap-3 border-t border-hairline pt-5 md:grid-cols-[10rem_1fr_11rem_8rem_11rem_auto]">
            <Field label="Tarih">
              <Input type="date" required min={`${yil}-01-01`} max={`${yil}-12-31`} value={yeni.tarih} onChange={(e) => setYeni({ ...yeni, tarih: e.target.value })} />
            </Field>
            <Field label="Tatil adı">
              <Input required maxLength={100} placeholder="Ör. Ramazan Bayramı 1. gün" value={yeni.ad} onChange={(e) => setYeni({ ...yeni, ad: e.target.value })} />
            </Field>
            <Field label="Kapsam">
              <Select
                value={yeni.kapsam}
                onChange={(v) => setYeni({ ...yeni, kapsam: v as Satir["kapsam"], baslangic_saati: v === "TAM" ? null : "13:00" })}
                options={[
                  { value: "TAM", label: "Tam gün" },
                  { value: "OGLEDEN_SONRA", label: "Yarım gün (arife, 13:00'ten sonra)" },
                ]}
              />
            </Field>
            <Field label="Tür">
              <Select
                value={yeni.tur}
                onChange={(v) => setYeni({ ...yeni, tur: v as Satir["tur"] })}
                options={[
                  { value: "RESMI", label: "Resmi" },
                  { value: "SIRKET", label: "Şirket" },
                ]}
              />
            </Field>
            <Field label="Ofis">
              <Select
                value={yeni.ofis_kodu ?? ""}
                onChange={(v) => setYeni({ ...yeni, ofis_kodu: v || null })}
                placeholder="Bütün şirket"
                options={(offices.data?.ofisler ?? []).map((o) => ({ value: o.kod, label: o.ad }))}
              />
            </Field>
            <Button type="submit">
              <Plus size={15} /> Ekle
            </Button>
          </form>
          <form onSubmit={bayramEkle} className="mt-3 grid items-end gap-3 md:grid-cols-[11rem_10rem_auto_1fr]">
            <Field label="Dini bayram">
              <Select
                value={bayram.tur}
                onChange={(v) => setBayram({ ...bayram, tur: v as "RAMAZAN" | "KURBAN" })}
                options={[
                  { value: "RAMAZAN", label: "Ramazan Bayramı" },
                  { value: "KURBAN", label: "Kurban Bayramı" },
                ]}
              />
            </Field>
            <Field label="Bayramın 1. günü">
              <Input type="date" required min={`${yil}-01-01`} max={`${yil + 1}-01-01`} value={bayram.tarih} onChange={(e) => setBayram({ ...bayram, tarih: e.target.value })} />
            </Field>
            <Button type="submit">
              <CalendarPlus size={15} /> Bayramı ekle
            </Button>
            <p className="text-xs text-ink-2">
              Arifesi (bir gün önce, 13:00'ten sonra yarım gün) ve {bayram.tur === "RAMAZAN" ? "3" : "4"} bayram günü birlikte eklenir.
            </p>
          </form>
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <Button variant="primary" disabled={a.busy || (!degisti && d.takvim.onaylandi)} onClick={() => void kaydet(!d.takvim.onaylandi)}>
              {d.takvim.onaylandi ? <Save size={15} /> : <CalendarCheck size={15} />} {d.takvim.onaylandi ? "Kaydet" : "Kaydet ve onayla"}
            </Button>
            {!d.takvim.onaylandi && (
              <Button disabled={a.busy || !degisti} onClick={() => void kaydet(false)}>
                Onaylamadan kaydet
              </Button>
            )}
            {degisti && <span className="text-xs text-warning-ink">Kaydedilmemiş değişiklik var</span>}
          </div>
          <div className="mt-3">
            <Feedback a={a} />
          </div>
        </Card>
      )}
    </Async>
  );
}

const BIRIM = { GUN: "Gün", YARIM_GUN: "Yarım gün", SAAT: "Saat" } as const;

function LeaveTypesCard() {
  const state = useApi<LeaveTypes>("leave-types?hepsi=true");
  const [yeni, setYeni] = useState({ ad: "", birim: "GUN", bakiyeden_duser: false, ozel_nitelikli: false });
  const a = useAction();
  const ekle = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await a.run(() => send("POST", "leave-types", { ...yeni, ad: yeni.ad.trim() }), "İzin türü eklendi");
    if (ok) {
      setYeni({ ...yeni, ad: "" });
      state.reload();
    }
  };
  const degistir = (id: number, b: object) => void a.run(() => send("PATCH", `leave-types/${id}`, b)).then((ok) => ok && state.reload());
  return (
    <Async state={state}>
      {(d) => (
        <Card title="İzin türleri" bilgi="Tür silinmez. Pasifleştirilen tür yeni talepte seçilemez; geçmiş ve bekleyen talepler olduğu gibi kalır.">
          <Table
            head={[
              "Tür",
              "Birim",
              <span className="inline-flex items-center gap-1">
                Bakiyeden düşer
                <Bilgi etiket="Bakiyeden düşer hakkında bilgi">
                  İşaretliyse bu türde onaylanan izin günleri yıllık izin bakiyesinden düşer; hafta tatili ve resmi tatil sayılmaz.
                </Bilgi>
              </span>,
              <span className="inline-flex items-center gap-1">
                Özel nitelikli
                <Bilgi etiket="Özel nitelikli hakkında bilgi">
                  <p>Sağlık raporu gibi özel nitelikli kişisel veri. Bu türdeki talep yöneticiye değil İK'ya gider ve yalnızca İK karar verir.</p>
                  <p>Kişinin kendisi ve İK dışındakiler o günü yalnızca “izinli” görür. Onay beklerken de o günler izinli sayılır.</p>
                </Bilgi>
              </span>,
              "Durum",
              "",
            ]}
          >
            {d.turler.map((t) => (
              <tr key={t.id} className={t.aktif ? "" : "opacity-60"}>
                <Td className="font-medium">{t.ad}</Td>
                <Td>{BIRIM[t.birim]}</Td>
                <Td>
                  <label className="inline-flex items-center gap-2">
                    <input type="checkbox" checked={t.bakiyeden_duser} disabled={a.busy} onChange={(e) => degistir(t.id, { bakiyeden_duser: e.target.checked })} />
                    {t.bakiyeden_duser ? "Evet" : "Hayır"}
                  </label>
                </Td>
                <Td className="text-ink-2">{t.ozel_nitelikli ? "Evet (İK onaylar)" : "Hayır"}</Td>
                <Td>{t.aktif ? <Badge tone="good">Etkin</Badge> : <Badge tone="neutral">Pasif</Badge>}</Td>
                <Td className="text-right">
                  <Button disabled={a.busy} onClick={() => degistir(t.id, { aktif: !t.aktif })}>
                    {t.aktif ? "Pasifleştir" : "Etkinleştir"}
                  </Button>
                </Td>
              </tr>
            ))}
          </Table>
          <form onSubmit={ekle} className="mt-5 grid items-end gap-3 border-t border-hairline pt-5 md:grid-cols-[1fr_10rem_auto_auto_auto]">
            <Field label="Yeni tür">
              <Input required maxLength={100} placeholder="Ör. Evlilik izni" value={yeni.ad} onChange={(e) => setYeni({ ...yeni, ad: e.target.value })} />
            </Field>
            <Field label="Birim">
              <Select value={yeni.birim} onChange={(v) => setYeni({ ...yeni, birim: v })} options={Object.entries(BIRIM).map(([value, label]) => ({ value, label }))} />
            </Field>
            <label className="flex h-10 items-center gap-2 text-sm">
              <input type="checkbox" checked={yeni.bakiyeden_duser} onChange={(e) => setYeni({ ...yeni, bakiyeden_duser: e.target.checked })} />
              Bakiyeden düşer
            </label>
            <label className="flex h-10 items-center gap-2 text-sm">
              <input type="checkbox" checked={yeni.ozel_nitelikli} onChange={(e) => setYeni({ ...yeni, ozel_nitelikli: e.target.checked })} />
              Özel nitelikli
            </label>
            <Button type="submit" disabled={a.busy}>
              <Plus size={15} /> Ekle
            </Button>
          </form>
          <p className="mt-3 text-xs text-ink-2">Birim ve özel nitelik sonradan değişmez. Bakiyeden düşme değişikliği yalnızca yeni talepleri etkiler.</p>
          <div className="mt-3">
            <Feedback a={a} />
          </div>
        </Card>
      )}
    </Async>
  );
}
