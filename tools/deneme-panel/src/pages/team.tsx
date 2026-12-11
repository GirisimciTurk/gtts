import type {
  ExceptionsResponse,
  ExceptionType,
  ManagedUnitsResponse,
  NotificationsResponse as NotificationsSchema,
  PlansResponse,
  PresenceResponse,
  PresenceState,
  SummariesResponse as SummariesSchema,
  TimelineResponse as TimelineSchema,
  TimesheetsResponse as TimesheetsSchema,
} from "@gtts/api";
import type { z } from "zod";
import {
  Ban,
  Bell,
  CalendarClock,
  CheckCheck,
  ChevronRight,
  Download,
  CircleCheck,
  CircleDashed,
  CircleDot,
  Clock,
  Coffee,
  LogOut,
  MapPin,
  OctagonAlert,
  Palmtree,
  PowerOff,
  Timer,
  TriangleAlert,
  Users,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { api, csvBlob, saveBlob, send, useApi, type Me } from "../api";
import { Feedback, useAction } from "../components/action";
import { BasariListesi } from "../components/basarilar";
import { DayTimeline } from "../components/charts";
import { Async, Avatar, Badge, Bilgi, Button, Card, cx, DateNav, Drawer, Empty, Field, Input, Meter, PageHeader, RefreshButton, Segmented, Select, Table, Td, tiklanirSatir, type Tone } from "../components/ui";
import { bugun, goreli, GUN_DURUMU, gunEkle, oran, saat, sure, tarihKisa, tarihUzun, yerelSaat, zamanDamgasi } from "../format";
import { can, canAny, unitOptions, yonetirYaDaIk, type Yetkim } from "../manage";
import { acilisGunu, git, hashParam, rozetleriYenile } from "../nav";
import { showCalendar } from "./calendar";

type SummariesResponse = z.infer<typeof SummariesSchema>;
type SummaryRow = SummariesResponse["ozetler"][number];
type NotificationsResponse = z.infer<typeof NotificationsSchema>;
type Notification = NotificationsResponse["bildirimler"][number];
type Units = z.infer<typeof ManagedUnitsResponse>;
type Timeline = z.infer<typeof TimelineSchema>;
type Timesheets = z.infer<typeof TimesheetsSchema>;

/**
 * Ekip seçici: yöneticiye ve İK'ya, personelini görebildiği birimler (alt birimler dahil). Organizasyonu
 * görme yetkisi yoksa (403) ya da seçilecek birim yoksa gizlenir; sunucu yine kendi kuralını uygular.
 */
function EkipSecici({ yetki, value, onChange, bos }: { yetki: Yetkim; value: string; onChange: (v: string) => void; bos: string }) {
  const acik = yonetirYaDaIk(yetki) && canAny(yetki, "PERSONEL_GORUNTULE");
  const units = useApi<Units>(acik ? "manage/units" : null);
  const secenek = useMemo(
    () => (units.data ? unitOptions(units.data.birimler, (u) => u.crm_birim_id !== null && can(yetki, "PERSONEL_GORUNTULE", u.id), (u) => u.crm_birim_id!) : []),
    [units.data, yetki],
  );
  if (!acik || secenek.length === 0) return null;
  return (
    <label className="w-56">
      <span className="sr-only">Ekip</span>
      <Select value={value} onChange={onChange} placeholder={bos} options={secenek} />
    </label>
  );
}

// ───────────── Canlı durum ─────────────

const DURUM: Record<PresenceState, { ad: string; tone: Tone; icon: ReactNode }> = {
  AKTIF: { ad: "Aktif", tone: "good", icon: <CircleCheck size={12} /> },
  TOPLANTIDA: { ad: "Toplantıda", tone: "info", icon: <Users size={12} /> },
  SAHADA: { ad: "Sahada", tone: "info", icon: <MapPin size={12} /> },
  UZAKTA: { ad: "Uzakta", tone: "warning", icon: <Coffee size={12} /> },
  IZINLI: { ad: "İzinli", tone: "neutral", icon: <Palmtree size={12} /> },
  CEVRIMDISI: { ad: "Çevrimdışı", tone: "neutral", icon: <WifiOff size={12} /> },
};
const DURUM_SIRASI: PresenceState[] = ["AKTIF", "TOPLANTIDA", "SAHADA", "UZAKTA", "IZINLI", "CEVRIMDISI"];

export function PresencePage({ me }: { me: Me }) {
  const state = useApi<PresenceResponse>("presence/live");
  return (
    <>
      <PageHeader
        title="Canlı durum"
        description="Görebildiğin kişilerin şu anki durumu ve bugünkü geliş saati. Süre bilgisi gösterilmez."
        bilgi={
          <>
            <p>
              Kendini, ekip arkadaşlarını ve yönettiğin (vekaleten yönettiklerin dahil) birimlerdeki kişileri görürsün; ofis müdürü kendi ofisini, İK herkesi
              görür. Serbest uzmanlar ve pazarlamacılar listede yer almaz.
            </p>
            <p>
              Uzakta: bilgisayar en fazla 2 saattir kilitli ya da boşta; daha uzun sürerse Çevrimdışı görünür. İzin, saha ve takvimdeki toplantı önce gelir:
              toplantıdaki kişi bilgisayar başında olsa da Toplantıda görünür.
            </p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(p) => {
          const kisiler = [...p.kisiler].sort(
            (a, b) => DURUM_SIRASI.indexOf(a.durum) - DURUM_SIRASI.indexOf(b.durum) || (me.kisiler[a.crm_personel_id] ?? "").localeCompare(me.kisiler[b.crm_personel_id] ?? "", "tr"),
          );
          const sayilar = DURUM_SIRASI.map((d) => ({ d, n: p.kisiler.filter((k) => k.durum === d).length })).filter((x) => x.n > 0);
          if (kisiler.length === 0) return <Card><Empty title="Görebildiğin kimse yok" /></Card>;
          return (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center gap-2">
                {sayilar.map(({ d, n }) => (
                  <Badge key={d} tone={DURUM[d].tone} icon={DURUM[d].icon}>
                    {DURUM[d].ad} · {n}
                  </Badge>
                ))}
                <span className="ml-auto text-xs text-ink-2">Güncellendi {saat(p.zaman)}</span>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {kisiler.map((k) => {
                  const ad = me.kisiler[k.crm_personel_id] ?? k.crm_personel_id;
                  return (
                    <div key={k.employee_id} className="flex items-center gap-3 rounded-xl bg-surface p-4 ring-1 ring-black/5 shadow-sm dark:ring-white/10">
                      <div className="relative">
                        <Avatar name={ad} size={40} />
                        <span
                          className={cx(
                            "absolute -right-0.5 -bottom-0.5 h-3 w-3 rounded-full ring-2 ring-[var(--surface)]",
                            k.durum === "AKTIF" ? "bg-good" : k.durum === "UZAKTA" ? "bg-warning" : k.durum === "CEVRIMDISI" || k.durum === "IZINLI" ? "bg-axis" : "bg-accent",
                          )}
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium">
                          {ad}
                          {k.crm_personel_id === me.crm_personel_id && <span className="ml-1.5 text-xs font-normal text-ink-2">(sen)</span>}
                        </div>
                        <div className="mt-0.5 text-xs text-ink-2">{k.gelis ? `Geliş ${saat(k.gelis)}` : "Bugün gelmedi"}</div>
                      </div>
                      <Badge tone={DURUM[k.durum].tone} icon={DURUM[k.durum].icon}>
                        {DURUM[k.durum].ad}
                      </Badge>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        }}
      </Async>
    </>
  );
}

// ───────────── Ekip planları ─────────────

const PLAN = {
  GIRILDI: { ad: "Plan girildi", tone: "good", icon: <CircleCheck size={12} /> },
  BEKLENIYOR: { ad: "Bekleniyor", tone: "neutral", icon: <Clock size={12} /> },
  PLAN_YOK: { ad: "Plan yok", tone: "warning", icon: <TriangleAlert size={12} /> },
  BEKLENMIYOR: { ad: "Çalışma beklenmiyor", tone: "neutral", icon: <Palmtree size={12} /> },
} as const;

function TaskIcon({ durum }: { durum: "TAMAMLANDI" | "DEVAM" | "BLOKE" | null }) {
  if (durum === "TAMAMLANDI") return <CircleCheck size={16} className="text-good-ink" aria-label="Tamamlandı" />;
  if (durum === "DEVAM") return <CircleDot size={16} className="text-accent" aria-label="Devam ediyor" />;
  if (durum === "BLOKE") return <OctagonAlert size={16} className="text-critical-ink" aria-label="Bloke" />;
  return <CircleDashed size={16} className="text-ink-2" aria-label="Rapor girilmedi" />;
}

export function PlansPage({ yetki }: { yetki: Yetkim }) {
  const [tarih, setTarih] = useState(acilisGunu);
  const [ekip, setEkip] = useState("");
  const state = useApi<PlansResponse>(`plans?tarih=${tarih}${ekip ? `&ekip=${encodeURIComponent(ekip)}` : ""}`);
  return (
    <>
      <PageHeader
        title="Ekip planları"
        description="Sabah planları, akşam raporları ve bloke olan işler. Süreler gün kapandıktan sonra görünür."
        bilgi={
          <>
            <p>
              Sabah planı kişinin yerel saatiyle 11:00'e kadar girilmezse “Plan yok”, o saate kadar “Bekleniyor” görünür. Hafta tatili, resmi tatil ve tam gün
              izinde plan beklenmez.
            </p>
            <p>Ekip arkadaşları birbirinin kartını süreler olmadan görür; süreleri yalnızca kişinin kendisi ve yönetici zinciri (vekalet dahil) görür.</p>
            <p>Seçilen ekibin alt ekipleri de listelenir.</p>
          </>
        }
      >
        <EkipSecici yetki={yetki} value={ekip} onChange={setEkip} bos="Kendi ekibim" />
        <DateNav value={tarih} onChange={setTarih} />
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(p) => (
          <div className="space-y-4">
            <div className="text-sm text-ink-2">
              Ekip: <span className="font-medium text-ink">{p.ekip.ad}</span>
            </div>
            {p.kartlar.length === 0 ? (
              <Card><Empty title="Bu ekipte kimse yok" /></Card>
            ) : (
              <div className="grid gap-4 lg:grid-cols-2">
                {p.kartlar.map((k) => {
                  const ad = k.ad_soyad ?? k.crm_personel_id;
                  const s = PLAN[k.plan_durumu];
                  return (
                    <div key={k.employee_id} className="flex flex-col rounded-xl bg-surface ring-1 ring-black/5 shadow-sm dark:ring-white/10">
                      <div className="flex items-center gap-3 border-b border-hairline px-5 py-3.5">
                        <Avatar name={ad} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium">{ad}</div>
                          <div className="text-xs text-ink-2">{k.rapor_girildi ? "Akşam raporu girildi" : "Akşam raporu bekleniyor"}</div>
                        </div>
                        <Badge tone={s.tone} icon={s.icon}>
                          {s.ad}
                        </Badge>
                      </div>
                      <div className="flex-1 space-y-3 px-5 py-4">
                        {k.gorevler.length === 0 ? (
                          <div className="text-sm text-ink-2">Görev yok.</div>
                        ) : (
                          <ul className="space-y-2.5">
                            {k.gorevler.map((g) => (
                              <li key={g.task_id} className="flex items-start gap-2.5 text-sm">
                                <span className="mt-0.5">
                                  <TaskIcon durum={g.durum} />
                                </span>
                                <div className="min-w-0 flex-1">
                                  <div className={cx(g.gorev_durumu === "TAMAMLANDI" && "text-ink-2 line-through decoration-ink-2/50")}>{g.baslik}</div>
                                  {g.bloke_nedeni && <div className="mt-0.5 text-xs text-critical-ink">Bloke: {g.bloke_nedeni}</div>}
                                </div>
                                {!g.planli && <Badge tone="neutral">Plan dışı</Badge>}
                                {g.sure_sn !== null && <span className="text-xs text-ink-2 tabular">{sure(g.sure_sn)}</span>}
                              </li>
                            ))}
                          </ul>
                        )}
                        <BasariListesi baslik="Ne başardı?" basarilar={k.basarilar} />
                        {(k.plan_notu || k.yarin_notu) && (
                          <div className="space-y-1.5 rounded-lg bg-ink/4 p-3 text-sm">
                            {k.plan_notu && (
                              <div>
                                <span className="text-xs font-medium text-ink-2">Plan notu · </span>
                                {k.plan_notu}
                              </div>
                            )}
                            {k.yarin_notu && (
                              <div>
                                <span className="text-xs font-medium text-ink-2">Yarın için · </span>
                                {k.yarin_notu}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                      {k.sureler && (
                        <div className="flex gap-6 border-t border-hairline px-5 py-3 text-xs text-ink-2 tabular">
                          <span>
                            Net <span className="font-medium text-ink">{sure(k.sureler.net_calisma_sn)}</span>
                          </span>
                          <span>
                            Görev oranı <span className="font-medium text-ink">{oran(k.sureler.gorev_orani)}</span>
                          </span>
                          <span>
                            Açıklanmamış <span className="font-medium text-ink">{sure(k.sureler.aciklanmamis_sn)}</span>
                          </span>
                          <span className="ml-auto">
                            <Bilgi etiket="Süreler hakkında bilgi">
                              <p>Net: gelişten çıkışa kadar geçen süreden molalar düşülür; toplantı ve saha çalışmaya dahildir.</p>
                              <p>
                                Görev oranı: zamanlayıcıda ya da akşam raporunda bir göreve yazılan sürenin, bu süre ile bilgisayar başında görevsiz geçen süre
                                toplamına oranı.
                              </p>
                              <p>
                                Açıklanmamış: gelişle çıkış arasında bilgisayardan 15 dakikadan uzun uzak kalınan ve toplantı, mola, saha ya da başka bir
                                açıklamayla karşılanmayan süre.
                              </p>
                            </Bilgi>
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </Async>
    </>
  );
}

// ───────────── Günlük özetler ─────────────

const SUTUNLAR = ["Kişi", "Personel no", "Tarih", "Gün", "Geliş", "Çıkış", "Tahmini çıkış", "Net çalışma (dk)", "Beklenen (dk)", "Toplantı (dk)", "Görev oranı (%)"];

/** Görünen satırların CSV'si (Excel'in Türkçe sürümünde açılır); süreler dakika. */
function ozetCsv(rows: SummaryRow[]): Blob {
  const dk = (sn: number | null) => (sn === null ? "" : Math.round(sn / 60));
  return csvBlob([
    SUTUNLAR,
    ...rows.map((r) => [
      r.calisan.ad_soyad ?? "",
      r.calisan.crm_personel_id,
      r.tarih,
      GUN_DURUMU[r.gun_durumu],
      r.gelis ? yerelSaat(r.gelis) : "",
      r.cikis ? yerelSaat(r.cikis) : "",
      r.tahmini_cikis ? "evet" : "",
      dk(r.net_calisma_sn),
      dk(r.beklenen_sn),
      dk(r.toplanti_sn),
      r.gorev_orani === null ? "" : Math.round(r.gorev_orani * 100),
    ]),
  ]);
}

export function SummariesPage({ yetki }: { yetki: Yetkim }) {
  const [aralik, setAralik] = useState<"7" | "30">("7");
  const [ekip, setEkip] = useState("");
  const [kisi, setKisi] = useState("");
  const [cizelge, setCizelge] = useState<SummaryRow | null>(null);
  const to = bugun();
  const from = gunEkle(to, -Number(aralik));
  const state = useApi<SummariesResponse>(`summaries?from=${from}&to=${to}${ekip ? `&ekip=${encodeURIComponent(ekip)}` : ""}`);
  const kisiler = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of state.data?.ozetler ?? []) m.set(r.calisan.employee_id, r.calisan.ad_soyad ?? r.calisan.crm_personel_id);
    return [...m].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label, "tr"));
  }, [state.data]);
  const rows = useMemo(
    () =>
      (state.data?.ozetler ?? [])
        .filter((r) => !kisi || r.calisan.employee_id === kisi)
        .sort((a, b) => b.tarih.localeCompare(a.tarih) || (a.calisan.ad_soyad ?? "").localeCompare(b.calisan.ad_soyad ?? "", "tr")),
    [state.data, kisi],
  );
  // Ayrıntılı çizelge yalnızca yönetici zincirine (TAM görünüm); kendi günün Bugünüm'de açılır.
  const ac = (r: SummaryRow) => (r.calisan.employee_id === yetki.employee_id ? git("bugun", { tarih: r.tarih }) : setCizelge(r));
  return (
    <>
      <PageHeader
        title="Günlük özetler"
        description="Görebildiğin kişilerin kapanmış günleri. Bir gün, ertesi sabah 05:00'ten sonra kesinleşir. Yönettiğin birinin satırına tıklayınca gerekçe yazarak dakika düzeyinde çizelgesini açarsın."
        bilgi={
          <>
            <p>
              Ne kadarını göreceğin kişiyle ilişkine bağlıdır: kendin ve yönetici zinciri (vekalet dahil) bütün süreleri, İK mesai toplamlarını, ekip arkadaşı
              ve ofis müdürü yalnızca geliş ve çıkışı görür. Görmediğin alanlar boş kalır.
            </p>
            <p>Onaylanan bir düzeltme ya da vardiya değişikliği kapanmış günü yeniden hesaplatır.</p>
            <p>Çizelgeyi açtığında kişi, gerekçeni ve ne zaman baktığını kendi ekranında görür.</p>
          </>
        }
      >
        <EkipSecici
          yetki={yetki}
          value={ekip}
          onChange={(v) => {
            setEkip(v);
            setKisi("");
          }}
          bos="Bütün ekipler"
        />
        {kisiler.length > 1 && (
          <label className="w-48">
            <span className="sr-only">Kişi</span>
            <Select value={kisi} onChange={setKisi} placeholder="Herkes" options={kisiler} />
          </label>
        )}
        <Segmented
          value={aralik}
          onChange={setAralik}
          options={[
            { value: "7", label: "Son 7 gün" },
            { value: "30", label: "Son 30 gün" },
          ]}
        />
        <Button disabled={rows.length === 0} onClick={() => saveBlob(ozetCsv(rows), `gunluk-ozetler-${from}-${to}.csv`)}>
          <Download size={15} /> CSV
        </Button>
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {() => {
          return (
            <Card>
              {rows.length === 0 ? (
                <Empty title="Kapanmış gün yok">Günler kapandıkça (ertesi sabah 05:00'ten sonra) burada listelenir.</Empty>
              ) : (
                <Table
                  head={[
                    "Kişi",
                    "Tarih",
                    <span className="inline-flex items-center gap-1">
                      Gün
                      <Bilgi etiket="Gün sütunu hakkında bilgi">
                        Raporlu gün, çalışanın kendisi ve İK dışındaki herkese (yöneticisi dahil) “İzin” olarak görünür.
                      </Bilgi>
                    </span>,
                    "Geliş",
                    <span className="inline-flex items-center gap-1">
                      Çıkış
                      <Bilgi etiket="Çıkış sütunu hakkında bilgi">
                        Çıkış, bilgisayarın son kullanıldığı andır (onaylı bir düzeltme varsa onun saati). Bilgisayardan kilit, oturum kapatma ya da boşta kalma
                        bilgisi gelmeden sinyali kesildiyse son görüldüğü an alınır ve “tahmini” yazar.
                      </Bilgi>
                    </span>,
                    <span className="inline-flex items-center gap-1">
                      Net çalışma
                      <Bilgi etiket="Net çalışma sütunu hakkında bilgi">
                        Gelişten çıkışa kadar geçen süreden molalar düşülür; toplantı ve saha çalışmaya dahildir. “/” sonrasındaki süre o günün beklenen
                        çalışmasıdır (mesai saatlerinden tatil, izin ve rapor düşülür); çubuk ne kadarının dolduğunu gösterir.
                      </Bilgi>
                    </span>,
                    "Toplantı",
                    <span className="inline-flex items-center gap-1">
                      Görev oranı
                      <Bilgi etiket="Görev oranı sütunu hakkında bilgi">
                        Zamanlayıcıda ya da akşam raporunda bir göreve yazılan sürenin, bu süre ile bilgisayar başında görevsiz geçen süre toplamına oranı.
                        Toplantı, mola ve saha hesaba girmez.
                      </Bilgi>
                    </span>,
                    "",
                  ]}
                >
                  {rows.map((r) => {
                    const ad = r.calisan.ad_soyad ?? r.calisan.crm_personel_id;
                    const doluluk = r.net_calisma_sn !== null && r.beklenen_sn ? r.net_calisma_sn / r.beklenen_sn : null;
                    const acilir = r.gorunum === "TAM";
                    const satir = acilir ? tiklanirSatir(() => ac(r)) : null;
                    return (
                      <tr key={`${r.calisan.employee_id}-${r.tarih}`} {...satir} className={cx("tabular", satir?.className)}>
                        <Td>
                          <div className="flex items-center gap-2.5">
                            <Avatar name={ad} size={28} />
                            <span className="font-medium whitespace-nowrap">{ad}</span>
                          </div>
                        </Td>
                        <Td className="whitespace-nowrap text-ink-2">{tarihKisa(r.tarih)}</Td>
                        <Td>
                          <Badge tone={r.gun_durumu === "NORMAL" ? "neutral" : "info"}>{GUN_DURUMU[r.gun_durumu]}</Badge>
                        </Td>
                        <Td>{saat(r.gelis)}</Td>
                        <Td>
                          {saat(r.cikis)}
                          {r.tahmini_cikis && <span className="ml-1 text-xs text-warning-ink">tahmini</span>}
                        </Td>
                        <Td className="min-w-36">
                          {r.net_calisma_sn === null ? (
                            <span className="text-ink-2">—</span>
                          ) : (
                            <div className="space-y-1">
                              <div>
                                <span className="font-medium">{sure(r.net_calisma_sn)}</span>
                                {r.beklenen_sn ? <span className="text-xs text-ink-2"> / {sure(r.beklenen_sn)}</span> : null}
                              </div>
                              {doluluk !== null && <Meter value={doluluk} />}
                            </div>
                          )}
                        </Td>
                        <Td className="text-ink-2">{sure(r.toplanti_sn)}</Td>
                        <Td>{oran(r.gorev_orani)}</Td>
                        <Td className="w-8 text-ink-2">{acilir && <ChevronRight size={16} aria-label="Zaman çizelgesi" />}</Td>
                      </tr>
                    );
                  })}
                </Table>
              )}
            </Card>
          );
        }}
      </Async>
      <Drawer
        open={cizelge !== null}
        onClose={() => setCizelge(null)}
        title={cizelge ? (cizelge.calisan.ad_soyad ?? cizelge.calisan.crm_personel_id) : ""}
        subtitle={cizelge ? `${tarihUzun(cizelge.tarih)} · zaman çizelgesi` : undefined}
      >
        {cizelge && <TimelineView key={`${cizelge.calisan.employee_id}-${cizelge.tarih}`} employeeId={cizelge.calisan.employee_id} tarih={cizelge.tarih} />}
      </Drawer>
    </>
  );
}

/**
 * Dakika düzeyinde zaman çizelgesi: gerekçe (en az 10 karakter) istenir; her bakış çalışanın "Verimi kim
 * gördü" ekranına yazılır.
 */
function TimelineView({ employeeId, tarih }: { employeeId: string; tarih: string }) {
  const [gerekce, setGerekce] = useState("");
  const [veri, setVeri] = useState<Timeline | null>(null);
  const a = useAction();
  const yeterli = gerekce.trim().length >= 10;
  const ac = (e: FormEvent) => {
    e.preventDefault();
    void a.run(async () => setVeri(await api<Timeline>(`employees/${employeeId}/timeline/${tarih}?gerekce=${encodeURIComponent(gerekce.trim())}`)));
  };
  if (!veri)
    return (
      <form onSubmit={ac} className="space-y-4">
        <Field label="Neden bakıyorsun" hint="En az 10 karakter. Kişi bu gerekçeyi ve bakış zamanını “Verimi kim gördü” ekranında görür.">
          <Input autoFocus required minLength={10} maxLength={500} value={gerekce} placeholder="Ör. Fazla çalışma talebini değerlendirmek için" onChange={(e) => setGerekce(e.target.value)} />
        </Field>
        <Feedback a={{ ...a, done: null }} />
        <Button type="submit" variant="primary" disabled={!yeterli || a.busy}>
          {a.busy ? "Açılıyor…" : "Çizelgeyi aç"}
        </Button>
      </form>
    );
  const o = veri.ozet;
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <div>
          <div className="text-xs text-ink-2">Geliş</div>
          <div className="font-medium tabular">{saat(o.gelis)}</div>
        </div>
        <div>
          <div className="text-xs text-ink-2">Çıkış</div>
          <div className="font-medium tabular">
            {o.devam_ediyor ? "Sürüyor" : saat(o.cikis)}
            {!o.devam_ediyor && o.tahmini_cikis && <span className="ml-1 text-xs text-warning-ink">tahmini</span>}
          </div>
        </div>
        <div>
          <div className="text-xs text-ink-2">Net çalışma</div>
          <div className="font-medium tabular">{sure(o.net_calisma_sn)}</div>
        </div>
        <div>
          <div className="text-xs text-ink-2">Açıklanmamış</div>
          <div className="font-medium tabular">{sure(o.aciklanmamis_sn)}</div>
        </div>
      </div>
      {veri.zaman_cizelgesi.length === 0 ? <Empty title="Bu gün için kayıt yok" /> : <DayTimeline entries={veri.zaman_cizelgesi} />}
      {veri.gorevler.length > 0 && (
        <div className="text-sm">
          <div className="mb-1.5 text-xs font-medium text-ink-2">Çizelgedeki görevler</div>
          <ul className="list-disc space-y-0.5 pl-5">
            {veri.gorevler.map((g) => (
              <li key={g.id}>{g.baslik}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ───────────── İstisnalar ─────────────

const ISTISNA: Record<ExceptionType, { ad: string; icon: ReactNode; tone: Tone }> = {
  GEC_GELME: { ad: "Geç gelme", icon: <Clock size={15} />, tone: "warning" },
  ERKEN_CIKMA: { ad: "Erken çıkma", icon: <LogOut size={15} />, tone: "warning" },
  CIKIS_TAHMINI: { ad: "Çıkış tahmini", icon: <Timer size={15} />, tone: "neutral" },
  ACIKLANMAMIS_60: { ad: "60 dk'dan fazla açıklanmamış", icon: <CircleDashed size={15} />, tone: "warning" },
  PLAN_YOK: { ad: "Plan girilmedi", icon: <CalendarClock size={15} />, tone: "warning" },
  FARKLI_AG: { ad: "Kayıtlı ağ dışında", icon: <Wifi size={15} />, tone: "info" },
  AJAN_DURDURMA: { ad: "Ajan durduruldu", icon: <PowerOff size={15} />, tone: "critical" },
  MOLA_ASIMI: { ad: "Mola hakkı aşıldı", icon: <Coffee size={15} />, tone: "warning" },
  GUNLUK_SINIR: { ad: "Günlük 11 saat aşıldı", icon: <Ban size={15} />, tone: "critical" },
  YILLIK_TAVAN: { ad: "Yıllık fazla çalışma tavanı", icon: <Ban size={15} />, tone: "critical" },
};

const TONE_TEXT: Record<Tone, string> = {
  good: "bg-good/12 text-good-ink",
  warning: "bg-warning/18 text-warning-ink",
  critical: "bg-critical/12 text-critical-ink",
  info: "bg-accent/12 text-accent",
  neutral: "bg-ink-2/12 text-ink-2",
};

export function ExceptionsPage({ yetki }: { yetki: Yetkim }) {
  const [tarih, setTarih] = useState(acilisGunu);
  const [ekip, setEkip] = useState("");
  const state = useApi<ExceptionsResponse>(`exceptions?tarih=${tarih}${ekip ? `&ekip=${encodeURIComponent(ekip)}` : ""}`);
  return (
    <>
      <PageHeader
        title="İstisnalar"
        description="Yönettiğin kişilerin (İK için herkesin yasal sınırları) geç gelme, erken çıkma, plan yok, açıklanmamış süre ve yasal sınır uyarıları."
        bilgi={
          <>
            <p>
              Geç gelmede 10, erken çıkmada 20 dakika tolerans vardır; ikisi de tatil, izin ve rapor saatleri düşülmüş mesaiye göre aranır, esnek mesaili kişide
              hiç aranmaz.
            </p>
            <p>
              Yıllık fazla çalışma (Türkiye'de çalışanlar için), haftalık 45 saati aşan sürenin yıl toplamıdır: 220 saatte ön uyarı verilir, sınır 270 saattir.
            </p>
            <p>İK yalnızca geç gelme, erken çıkma ve yasal sınır uyarılarını görür.</p>
          </>
        }
      >
        <EkipSecici yetki={yetki} value={ekip} onChange={setEkip} bos="Bütün ekipler" />
        <DateNav value={tarih} onChange={setTarih} />
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(e) => (
          <Card>
            {e.istisnalar.length === 0 ? (
              <Empty title="İstisna yok">Bu gün için uyarı üretilmedi.</Empty>
            ) : (
              <ul className="divide-y divide-hairline">
                {e.istisnalar.map((x, i) => {
                  const t = ISTISNA[x.tur];
                  const ad = x.calisan.ad_soyad ?? x.calisan.crm_personel_id;
                  let detay = "";
                  if (x.beklenen || x.gerceklesen) detay = `Beklenen ${saat(x.beklenen)} · Gerçekleşen ${x.gerceklesen ? saat(x.gerceklesen) : "henüz yok"}`;
                  else if (x.tur === "AJAN_DURDURMA" && x.deger !== null) detay = `${x.deger} kez`;
                  else if (x.tur === "MOLA_ASIMI" && x.deger !== null) detay = `Mola ${sure(x.deger)} · hak ${sure(x.esik ?? 0)}`;
                  else if (x.deger !== null) detay = sure(x.deger);
                  return (
                    <li key={i} className="flex items-center gap-4 py-3 first:pt-0 last:pb-0">
                      <div className={cx("grid h-9 w-9 shrink-0 place-items-center rounded-lg", TONE_TEXT[t.tone])}>{t.icon}</div>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium">{t.ad}</div>
                        <div className="text-xs text-ink-2 tabular">{detay}</div>
                      </div>
                      <div className="flex items-center gap-2 text-sm">
                        <Avatar name={ad} size={26} />
                        {ad}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        )}
      </Async>
    </>
  );
}

// ───────────── Puantaj onayları ─────────────

/** Geçen ay (YYYY-AA): ay bitince karar istenir. */
function gecenAy(): string {
  const [y, m] = bugun().split("-").map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/**
 * Çalışanların ay sonu puantaj kararları (GET /timesheets). Çalışan masaüstünde günleri ve toplamı
 * onaylar ya da gerekçeyle itiraz eder; karar onayladığı puantajın SHA-256 özetine bağlıdır.
 */
export function TimesheetsPage({ yetki }: { yetki: Yetkim }) {
  const [ay, setAy] = useState(() => {
    const a = hashParam("ay");
    return a && /^\d{4}-\d{2}$/.test(a) ? a : gecenAy();
  });
  const [ekip, setEkip] = useState("");
  const state = useApi<Timesheets>(`timesheets?ay=${ay}${ekip ? `&ekip=${encodeURIComponent(ekip)}` : ""}`);
  return (
    <>
      <PageHeader
        title="Puantaj onayları"
        description="Ay bitince çalışan kendi puantajını masaüstünden onaylar ya da gerekçeyle itiraz eder. Onay, onaylanan puantajın özetine bağlıdır; puantaj sonradan değişirse çalışandan yeniden istenir."
        bilgi={
          <>
            <p>İK herkesi, yönetici zinciri (vekalet dahil) ayın son günü yönettiği kişileri görür; kendi kararın bu listede yer almaz.</p>
            <p>
              O ayın bekleyen bir düzeltme talebi varsa çalışan karar veremez. Karar vermeyen çalışana (masaüstü uygulaması kuruluysa) ayın 3'ünden itibaren
              bir kez hatırlatma bildirimi gider. Her karar denetim kaydına yazılır.
            </p>
          </>
        }
      >
        <EkipSecici yetki={yetki} value={ekip} onChange={setEkip} bos="Bütün ekipler" />
        <Input type="month" value={ay} max={gecenAy()} onChange={(e) => e.target.value && setAy(e.target.value)} className="w-40" />
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(r) => {
          const onay = r.kisiler.filter((k) => k.karar === "ONAY").length;
          const itiraz = r.kisiler.filter((k) => k.karar === "ITIRAZ").length;
          const bekleyen = r.kisiler.length - onay - itiraz;
          return (
            <Card>
              {r.kisiler.length === 0 ? (
                <Empty title="Kimse yok">Bu ay için görebildiğin çalışan yok.</Empty>
              ) : (
                <>
                  <div className="mb-4 flex flex-wrap gap-2 text-sm">
                    <Badge tone="good" icon={<CircleCheck size={12} />}>{onay} onay</Badge>
                    <Badge tone="critical" icon={<OctagonAlert size={12} />}>{itiraz} itiraz</Badge>
                    <Badge tone="neutral" icon={<CircleDashed size={12} />}>{bekleyen} bekliyor</Badge>
                  </div>
                  <Table
                    head={[
                      "Çalışan",
                      "Karar",
                      "Zaman",
                      "İtiraz gerekçesi",
                      <span className="inline-flex items-center gap-1">
                        Özet
                        <Bilgi etiket="Özet sütunu hakkında bilgi">
                          Kararın bağlı olduğu puantajın parmak izi: puantajdaki bir gün ya da toplam değişirse bu değer de değişir. Listede çalışanın en son
                          kararı görünür.
                        </Bilgi>
                      </span>,
                    ]}
                    stack
                  >
                    {r.kisiler.map((k) => {
                      const ad = k.calisan.ad_soyad ?? k.calisan.crm_personel_id;
                      return (
                        <tr key={k.calisan.employee_id}>
                          <Td label="Çalışan">
                            <div className="flex items-center gap-2">
                              <Avatar name={ad} size={24} />
                              {ad}
                            </div>
                          </Td>
                          <Td label="Karar">
                            {k.karar === "ONAY" ? (
                              <Badge tone="good" icon={<CircleCheck size={12} />}>Onayladı</Badge>
                            ) : k.karar === "ITIRAZ" ? (
                              <Badge tone="critical" icon={<OctagonAlert size={12} />}>İtiraz etti</Badge>
                            ) : (
                              <Badge tone="neutral" icon={<CircleDashed size={12} />}>Bekliyor</Badge>
                            )}
                          </Td>
                          <Td label="Zaman" className="tabular">{k.zaman ? zamanDamgasi(k.zaman) : "—"}</Td>
                          <Td label="İtiraz gerekçesi" className="max-w-md whitespace-normal">{k.itiraz ?? ""}</Td>
                          <Td label="Özet">
                            {k.ozet && <code className="text-xs text-ink-2" title={k.ozet}>{k.ozet.slice(0, 12)}…</code>}
                          </Td>
                        </tr>
                      );
                    })}
                  </Table>
                </>
              )}
            </Card>
          );
        }}
      </Async>
    </>
  );
}

// ───────────── Bildirimler ─────────────

/** Bildirimin açacağı ekran (#/ekran?parametre); panelde karşılığı yoksa null (yalnızca okundu işaretlenir). */
function hedefEkran(b: Notification, yetki: Yetkim): { ekran: string; params?: Record<string, string> } | null {
  const l = (b.baglanti ?? {}) as Record<string, unknown>;
  const tarih = typeof l.tarih === "string" ? l.tarih : undefined;
  switch (l.ekran) {
    case "istisnalar":
      // Kendi istisnan Bugünüm'de, ekibininki İstisnalar'da.
      if (l.employee_id === yetki.employee_id || !yonetirYaDaIk(yetki)) return { ekran: "bugun", params: tarih ? { tarih } : {} };
      return { ekran: "istisnalar", params: tarih ? { tarih } : {} };
    case "gorevler":
      return { ekran: "gorevler", params: typeof l.satis === "string" ? { satis: l.satis } : {} };
    case "takdir":
      return { ekran: "takdir" };
    case "soru-sor":
      return { ekran: "soru-sor", params: typeof l.soru_id === "string" ? { soru: l.soru_id } : {} };
    case "beyan":
      return { ekran: "beyan", params: typeof l.hafta === "string" ? { hafta: l.hafta } : {} };
    case "pazar":
      return { ekran: "pazar" };
    case "basari":
      return { ekran: "basari", params: typeof l.ay === "string" ? { ay: l.ay } : {} };
    case "hakedisim":
      return { ekran: "hakedisim", params: typeof l.ay === "string" ? { ay: l.ay } : {} };
    case "kahve":
      return { ekran: "kahve", params: {} };
    case "demo-day":
      return { ekran: "demo-day", params: typeof l.hafta === "string" ? { hafta: l.hafta } : {} };
    case "hesap":
      return { ekran: "hesap" };
    case "satis-islerim":
    case "ilanlar":
    case "musterilerim":
    case "satislarim":
      return { ekran: l.ekran };
    case "pazarlama":
      return can(yetki, "PAZARLAMA") || can(yetki, "MUHASEBE") ? { ekran: "pazarlama", params: typeof l.sekme === "string" ? { sekme: l.sekme } : {} } : null;
    case "tatil-takvimi":
      return showCalendar(yetki) ? { ekran: "tatiller" } : null;
    default:
      return null;
  }
}

export function NotificationsPage({ yetki }: { yetki: Yetkim }) {
  const state = useApi<NotificationsResponse>("notifications?limit=100");
  const [sadeceOkunmamis, setSadeceOkunmamis] = useState<"hepsi" | "okunmamis">("hepsi");
  /** Bu ekranda okundu işaretlenenler (liste yeniden yüklenmeden). */
  const [okunan, setOkunan] = useState<Set<string>>(new Set());
  const a = useAction();
  const okunmamis = (b: Notification) => b.okundu === null && !okunan.has(b.id);
  const liste = useMemo(
    () => (state.data?.bildirimler ?? []).filter((b) => sadeceOkunmamis === "hepsi" || b.okundu === null),
    [state.data, sadeceOkunmamis],
  );
  const sayi = state.data ? (state.data.bildirimler.some((b) => okunan.has(b.id)) ? state.data.bildirimler.filter(okunmamis).length : state.data.okunmamis_sayisi) : 0;

  const isaretle = async (govde: { idler: string[] } | { hepsi: true }) => {
    await send("POST", "notifications/read", govde);
    setOkunan((s) => new Set([...s, ...("hepsi" in govde ? (state.data?.bildirimler ?? []).map((b) => b.id) : govde.idler)]));
    rozetleriYenile();
  };
  const ac = (b: Notification) => {
    const h = hedefEkran(b, yetki);
    void (okunmamis(b) ? isaretle({ idler: [b.id] }) : Promise.resolve())
      .catch(() => {})
      .finally(() => h && git(h.ekran, h.params));
  };

  return (
    <>
      <PageHeader
        title="Bildirimler"
        description="İstisnalar, toplantılar, görevler, kupalar, sorularına gelen yanıtlar, iş beyanları, açık görevler, Başarı Puanı ödülleri, hakedişler, Kahve Ruleti, Demo Day, hesap ve tatil takvimi bildirimleri (90 gün tutulur). Bildirime tıklayınca okundu sayılır ve ilgili ekran açılır."
        bilgi={
          <>
            <p>
              Bir çalışanın istisnaları yalnızca en yakın yöneticisine ve onun vekillerine gider, daha yukarı çıkmaz; günlük 11 saat ve yıllık fazla çalışma
              uyarıları İK'ya da gider. Erken çıkma, tahmini çıkış ve 60 dakikayı aşan açıklanmamış süre bildirim olarak gelmez, İstisnalar ekranında görünür.
            </p>
            <p>Burada en yeni 100 bildirim listelenir. Okundu saydığın bildirim masaüstü uygulamasında da okunmuş sayılır.</p>
          </>
        }
      >
        <Button disabled={sayi === 0 || a.busy} onClick={() => void a.run(() => isaretle({ hepsi: true }))}>
          <CheckCheck size={15} /> Tümünü okundu say
        </Button>
        <Segmented
          value={sadeceOkunmamis}
          onChange={setSadeceOkunmamis}
          options={[
            { value: "hepsi", label: "Hepsi" },
            { value: "okunmamis", label: `Okunmamış${state.data ? ` (${sayi})` : ""}` },
          ]}
        />
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      {a.error && (
        <div className="mb-4">
          <Feedback a={a} />
        </div>
      )}
      <Async state={state}>
        {() => (
          <Card>
            {liste.length === 0 ? (
              <Empty title="Bildirim yok" />
            ) : (
              <ul className="-my-1 divide-y divide-hairline">
                {liste.map((b) => {
                  const yeni = okunmamis(b);
                  const hedef = hedefEkran(b, yetki);
                  return (
                    <li key={b.id}>
                      <button
                        type="button"
                        onClick={() => ac(b)}
                        disabled={!yeni && !hedef}
                        className="-mx-2 flex w-[calc(100%+1rem)] gap-3 rounded-lg px-2 py-3 text-left enabled:hover:bg-ink/[0.03] disabled:cursor-default"
                      >
                        <div className="relative mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-ink/5 text-ink-2">
                          <Bell size={15} />
                          {yeni && <span className="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-accent ring-2 ring-[var(--surface)]" />}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline justify-between gap-3">
                            <div className={cx("text-sm", yeni && "font-semibold")}>
                              {b.baslik}
                              {yeni && <span className="sr-only"> (okunmamış)</span>}
                            </div>
                            <div className="shrink-0 text-xs text-ink-2">{goreli(b.olusturma)}</div>
                          </div>
                          <div className="mt-0.5 text-sm text-ink-2">{b.govde}</div>
                        </div>
                        {hedef && <ChevronRight size={16} className="mt-1 shrink-0 text-ink-2" aria-hidden />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        )}
      </Async>
    </>
  );
}
