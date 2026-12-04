import type {
  ExceptionsResponse,
  ExceptionType,
  NotificationsResponse as NotificationsSchema,
  PlansResponse,
  PresenceResponse,
  PresenceState,
  SummariesResponse as SummariesSchema,
} from "@gtts/api";
import type { z } from "zod";
import {
  Ban,
  Bell,
  CalendarClock,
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
import { useMemo, useState, type ReactNode } from "react";
import { useApi, type Me } from "../api";
import { Async, Avatar, Badge, Card, cx, DateNav, Empty, Meter, PageHeader, RefreshButton, Segmented, Table, Td, type Tone } from "../components/ui";
import { bugun, goreli, GUN_DURUMU, gunEkle, oran, saat, sure, tarihKisa } from "../format";

type SummariesResponse = z.infer<typeof SummariesSchema>;
type NotificationsResponse = z.infer<typeof NotificationsSchema>;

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
      <PageHeader title="Canlı durum" description="Görebildiğin kişilerin şu anki durumu ve bugünkü geliş saati. Süre bilgisi gösterilmez.">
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

export function PlansPage() {
  const [tarih, setTarih] = useState(bugun());
  const state = useApi<PlansResponse>(`plans?tarih=${tarih}`);
  return (
    <>
      <PageHeader title="Ekip planları" description="Sabah planları, akşam raporları ve bloke olan işler. Süreler gün kapandıktan sonra görünür.">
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

export function SummariesPage() {
  const [aralik, setAralik] = useState<"7" | "30">("7");
  const to = bugun();
  const from = gunEkle(to, -Number(aralik));
  const state = useApi<SummariesResponse>(`summaries?from=${from}&to=${to}`);
  return (
    <>
      <PageHeader title="Günlük özetler" description="Görebildiğin kişilerin kapanmış günleri. Bir gün, ertesi sabah 05:00'ten sonra kesinleşir.">
        <Segmented
          value={aralik}
          onChange={setAralik}
          options={[
            { value: "7", label: "Son 7 gün" },
            { value: "30", label: "Son 30 gün" },
          ]}
        />
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(s) => {
          const rows = [...s.ozetler].sort((a, b) => b.tarih.localeCompare(a.tarih) || (a.calisan.ad_soyad ?? "").localeCompare(b.calisan.ad_soyad ?? "", "tr"));
          return (
            <Card>
              {rows.length === 0 ? (
                <Empty title="Kapanmış gün yok">Günler kapandıkça (gece yarısından sonra) burada listelenir.</Empty>
              ) : (
                <Table head={["Kişi", "Tarih", "Gün", "Geliş", "Çıkış", "Net çalışma", "Toplantı", "Görev oranı"]}>
                  {rows.map((r) => {
                    const ad = r.calisan.ad_soyad ?? r.calisan.crm_personel_id;
                    const doluluk = r.net_calisma_sn !== null && r.beklenen_sn ? r.net_calisma_sn / r.beklenen_sn : null;
                    return (
                      <tr key={`${r.calisan.employee_id}-${r.tarih}`} className="tabular">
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
                      </tr>
                    );
                  })}
                </Table>
              )}
            </Card>
          );
        }}
      </Async>
    </>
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

export function ExceptionsPage() {
  const [tarih, setTarih] = useState(bugun());
  const state = useApi<ExceptionsResponse>(`exceptions?tarih=${tarih}`);
  return (
    <>
      <PageHeader title="İstisnalar" description="Geç gelme, erken çıkma, plan yok, açıklanmamış süre ve yasal sınırlar.">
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

// ───────────── Bildirimler ─────────────

export function NotificationsPage() {
  const state = useApi<NotificationsResponse>("notifications?limit=100");
  const [sadeceOkunmamis, setSadeceOkunmamis] = useState<"hepsi" | "okunmamis">("hepsi");
  const liste = useMemo(
    () => (state.data?.bildirimler ?? []).filter((b) => sadeceOkunmamis === "hepsi" || b.okundu === null),
    [state.data, sadeceOkunmamis],
  );
  return (
    <>
      <PageHeader title="Bildirimler" description="İstisnalar, toplantılar, görevler ve tatil takvimi bildirimleri (90 gün tutulur).">
        <Segmented
          value={sadeceOkunmamis}
          onChange={setSadeceOkunmamis}
          options={[
            { value: "hepsi", label: "Hepsi" },
            { value: "okunmamis", label: `Okunmamış${state.data ? ` (${state.data.okunmamis_sayisi})` : ""}` },
          ]}
        />
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {() => (
          <Card>
            {liste.length === 0 ? (
              <Empty title="Bildirim yok" />
            ) : (
              <ul className="divide-y divide-hairline">
                {liste.map((b) => (
                  <li key={b.id} className="flex gap-3 py-3.5 first:pt-0 last:pb-0">
                    <div className="relative mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-ink/5 text-ink-2">
                      <Bell size={15} />
                      {b.okundu === null && <span className="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-accent ring-2 ring-[var(--surface)]" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-3">
                        <div className={cx("text-sm", b.okundu === null && "font-semibold")}>{b.baslik}</div>
                        <div className="shrink-0 text-xs text-ink-2">{goreli(b.olusturma)}</div>
                      </div>
                      <div className="mt-0.5 text-sm text-ink-2">{b.govde}</div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}
      </Async>
    </>
  );
}
