import type { AccessLogResponse as AccessLogSchema, MyDayResponse, MyWeekResponse, WorkResponse } from "@gtts/api";
import type { z } from "zod";
import { CheckCircle2, Clock3, PencilLine } from "lucide-react";
import { useState } from "react";
import { ApiError, send, useApi } from "../api";
import { DayTimeline, WeekChart } from "../components/charts";
import { Async, Badge, Button, Card, DateNav, Drawer, Empty, Meter, Notice, PageHeader, RefreshButton, Skeleton, Stat, Table, Td } from "../components/ui";
import { CorrectionForm, DUZELTME_TURU } from "./correction";
import { bugun, GUN_DURUMU, oran, saat, sure, tarihKisa, zamanDamgasi } from "../format";

function StatsSkeleton() {
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-4 md:grid-cols-5">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <Skeleton className="h-72" />
    </div>
  );
}

/**
 * Günlük işlerim: sabah planındaki işler madde madde (yöneticinin atadıkları önce). Bugün, gün kapanmadan
 * işaretlenir; işaret göreve ve akşam raporuna yazılır. Geçmiş günler salt okunur.
 */
function DailyWork({ tarih }: { tarih: string }) {
  const state = useApi<WorkResponse>(`me/day/${tarih}/work`);
  const [son, setSon] = useState<WorkResponse | null>(null);
  const [bekleyen, setBekleyen] = useState<string | null>(null);
  const [hata, setHata] = useState<string | null>(null);
  const w = son ?? state.data;
  if (!w) return null;
  const degisir = tarih === bugun() && !w.gun_kapali;
  const yapilan = w.isler.filter((i) => i.tamamlandi).length;

  async function isaretle(taskId: string, tamamlandi: boolean) {
    setBekleyen(taskId);
    setHata(null);
    try {
      setSon(await send<WorkResponse>("PUT", `me/day/${tarih}/work/${taskId}`, { tamamlandi }));
    } catch (e) {
      setHata(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBekleyen(null);
    }
  }

  return (
    <Card title="Günlük işlerim" action={w.isler.length > 0 && <Badge tone={yapilan === w.isler.length ? "good" : "neutral"}>{yapilan}/{w.isler.length} yapıldı</Badge>}>
      {!w.plan_girildi ? (
        <Empty title="Bu gün için iş girilmemiş">İşler sabah, masaüstü uygulamasının plan ekranında madde madde girilir; burada yaptıkça işaretlenir.</Empty>
      ) : (
        <ul className="divide-y divide-hairline">
          {w.isler.map((i) => (
            <li key={i.task_id}>
              <label className={`flex items-center gap-3 px-5 py-2.5 text-sm ${degisir ? "cursor-pointer hover:bg-ink/3" : ""}`}>
                <input
                  type="checkbox"
                  className="h-4 w-4"
                  checked={i.tamamlandi}
                  disabled={!degisir || bekleyen !== null}
                  onChange={(e) => void isaretle(i.task_id, e.target.checked)}
                />
                <span className={`flex-1 ${i.tamamlandi ? "text-ink-2 line-through" : ""}`}>{i.baslik}</span>
                {i.atandi && <Badge tone="info">{i.atayan?.ad_soyad ?? "Yönetici"} atadı</Badge>}
                {i.tamamlandi && i.tamamlanma_zamani && (
                  <span className="inline-flex items-center gap-1 text-xs text-ink-2">
                    <CheckCircle2 size={13} /> {saat(i.tamamlanma_zamani)}
                  </span>
                )}
              </label>
            </li>
          ))}
        </ul>
      )}
      {(hata || w.gun_kapali) && (
        <div className="px-5 pb-3">
          {hata ? <Notice tone="critical">{hata}</Notice> : <div className="pt-2 text-xs text-ink-2">Gün kapandı; işaretler değişmez.</div>}
        </div>
      )}
    </Card>
  );
}

export function MyDayPage() {
  const [tarih, setTarih] = useState(bugun());
  const state = useApi<MyDayResponse>(`me/day/${tarih}`);
  const [duzelt, setDuzelt] = useState(false);
  return (
    <>
      <PageHeader title="Bugünüm" description="Günün özeti ve zaman çizelgesi. Gün sürerken değerler o ana kadardır. Yanlış görünen bir şey varsa düzeltme iste; talep yöneticine gider.">
        <DateNav value={tarih} onChange={setTarih} />
        <RefreshButton onClick={state.reload} loading={state.loading} />
        {state.data?.duzeltme_baglami.acik && (
          <Button onClick={() => setDuzelt(true)}>
            <PencilLine size={15} /> Düzeltme iste
          </Button>
        )}
      </PageHeader>
      <Drawer open={duzelt} onClose={() => setDuzelt(false)} title="Düzeltme iste" subtitle={tarih}>
        {duzelt && state.data && (
          <CorrectionForm
            tarih={tarih}
            baglam={state.data.duzeltme_baglami}
            gelis={state.data.ozet.gelis}
            cikis={state.data.ozet.devam_ediyor ? null : state.data.ozet.cikis}
            onDone={() => {
              setDuzelt(false);
              state.reload();
            }}
          />
        )}
      </Drawer>
      <Async state={state} skeleton={<StatsSkeleton />}>
        {(d) => {
          const o = d.ozet;
          const doluluk = o.beklenen_sn > 0 ? o.net_calisma_sn / o.beklenen_sn : 0;
          return (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={o.gun_durumu === "NORMAL" ? "neutral" : "info"}>{GUN_DURUMU[o.gun_durumu]}</Badge>
                {o.devam_ediyor && (
                  <Badge tone="good" icon={<span className="h-1.5 w-1.5 animate-pulse rounded-full bg-good" />}>
                    Gün sürüyor
                  </Badge>
                )}
                {o.kesin && <Badge tone="neutral">Kesinleşti</Badge>}
                {o.ofis && <Badge tone="neutral">{o.ofis}</Badge>}
                {o.gunluk_sinir_asildi && <Badge tone="critical">Günlük 11 saat sınırı aşıldı</Badge>}
              </div>
              <div className="grid grid-cols-2 gap-4 md:grid-cols-5">
                <Stat label="Geliş" value={saat(o.gelis)} />
                <Stat
                  label="Çıkış"
                  value={o.devam_ediyor ? <span className="text-ink-2">Sürüyor</span> : saat(o.cikis)}
                  hint={!o.devam_ediyor && o.tahmini_cikis ? "Tahmini (son sinyalden)" : undefined}
                  tone="warning"
                />
                <Stat
                  label="Net çalışma"
                  value={sure(o.net_calisma_sn)}
                  hint={
                    o.beklenen_sn > 0 ? (
                      <div className="space-y-1.5">
                        <Meter value={doluluk} />
                        <div>Beklenen {sure(o.beklenen_sn)}</div>
                      </div>
                    ) : (
                      "Bugün çalışma beklenmiyor"
                    )
                  }
                />
                <Stat label="Aktif" value={sure(o.aktif_sn)} hint={`Toplantı ${sure(o.toplanti_sn)} · Mola ${sure(o.mola_sn)}`} />
                <Stat
                  label="Görev oranı"
                  value={oran(o.gorev_orani)}
                  hint={o.aciklanmamis_sn > 0 ? `Açıklanmamış ${sure(o.aciklanmamis_sn)}` : "Açıklanmamış süre yok"}
                  tone={o.aciklanmamis_sn > 3600 ? "warning" : undefined}
                />
              </div>
              <DailyWork key={tarih} tarih={tarih} />
              <Card title="Günün akışı">
                {d.zaman_cizelgesi.length === 0 ? (
                  <Empty title="Bu gün için kayıt yok">Ajan olay gönderdikçe zaman çizelgesi burada oluşur.</Empty>
                ) : (
                  <DayTimeline entries={d.zaman_cizelgesi} />
                )}
              </Card>
              {d.duzeltmeler.length > 0 && (
                <Card title="Düzeltme taleplerim">
                  <Table head={["Tür", "Gerekçe", "Durum", "Talep"]}>
                    {d.duzeltmeler.map((c) => (
                      <tr key={c.id}>
                        <Td className="whitespace-nowrap">{DUZELTME_TURU[c.tur]}</Td>
                        <Td className="max-w-md">
                          {c.gerekce}
                          {c.karar_gerekcesi && <div className="text-xs text-ink-2">Karar: {c.karar_gerekcesi}</div>}
                        </Td>
                        <Td>
                          <Badge tone={c.durum === "ONAYLANDI" ? "good" : c.durum === "REDDEDILDI" ? "critical" : "warning"}>
                            {c.durum === "ONAYLANDI" ? "Onaylandı" : c.durum === "REDDEDILDI" ? "Reddedildi" : "Bekliyor"}
                          </Badge>
                        </Td>
                        <Td className="text-ink-2">{zamanDamgasi(c.talep_zamani)}</Td>
                      </tr>
                    ))}
                  </Table>
                </Card>
              )}
            </div>
          );
        }}
      </Async>
    </>
  );
}

export function MyWeekPage() {
  const [tarih, setTarih] = useState(bugun());
  const state = useApi<MyWeekResponse>(`me/week?tarih=${tarih}`);
  return (
    <>
      <PageHeader title="Haftam" description="Pazartesi–Pazar, bugüne kadar. Net çalışma ve beklenen süre.">
        <DateNav value={tarih} onChange={setTarih} />
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state} skeleton={<StatsSkeleton />}>
        {(w) => (
          <div className="space-y-6">
            <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
              <Stat
                label="Net çalışma"
                value={sure(w.toplam.net_calisma_sn)}
                hint={
                  <div className="space-y-1.5">
                    <Meter value={w.toplam.beklenen_sn ? w.toplam.net_calisma_sn / w.toplam.beklenen_sn : 0} />
                    <div>Beklenen {sure(w.toplam.beklenen_sn)}</div>
                  </div>
                }
              />
              <Stat label="Toplantı" value={sure(w.toplam.toplanti_sn)} />
              <Stat label="Mola" value={sure(w.toplam.mola_sn)} />
              <Stat label="Açıklanmamış" value={sure(w.toplam.aciklanmamis_sn)} />
            </div>
            <Card title={`${tarihKisa(w.hafta_baslangic)} haftası`}>
              <WeekChart week={w} />
            </Card>
            <Card title="Günler">
              <Table head={["Gün", "Durum", "Geliş", "Çıkış", "Net çalışma", "Beklenen", "Toplantı", "Görev oranı"]}>
                {w.gunler.map((d) => (
                  <tr key={d.tarih} className="tabular">
                    <Td className="font-medium">{tarihKisa(d.tarih)}</Td>
                    <Td>
                      <Badge tone="neutral">{GUN_DURUMU[d.gun_durumu]}</Badge>
                    </Td>
                    <Td>{saat(d.gelis)}</Td>
                    <Td>
                      {saat(d.cikis)}
                      {d.tahmini_cikis && <span className="ml-1 text-xs text-warning-ink">tahmini</span>}
                    </Td>
                    <Td className="font-medium">{sure(d.net_calisma_sn)}</Td>
                    <Td className="text-ink-2">{sure(d.beklenen_sn)}</Td>
                    <Td className="text-ink-2">{sure(d.toplanti_sn)}</Td>
                    <Td>{oran(d.gorev_orani)}</Td>
                  </tr>
                ))}
              </Table>
            </Card>
          </div>
        )}
      </Async>
    </>
  );
}

type AccessLogResponse = z.infer<typeof AccessLogSchema>;

export function AccessLogPage() {
  const state = useApi<AccessLogResponse>("me/access-log");
  return (
    <>
      <PageHeader title="Verimi kim gördü" description="Son 90 günde ayrıntılı verini kimin, ne zaman ve hangi gerekçeyle görüntülediği." />
      <Async state={state}>
        {(a) => (
          <Card>
            {a.kayitlar.length === 0 ? (
              <Empty title="Kimse görüntülemedi">Yöneticin dakika düzeyinde zaman çizelgene baktığında burada görünür.</Empty>
            ) : (
              <Table head={["Zaman", "Görüntüleyen", "Kapsam", "Gerekçe"]}>
                {a.kayitlar.map((k, i) => (
                  <tr key={i}>
                    <Td className="whitespace-nowrap text-ink-2">
                      <Clock3 size={13} className="mr-1.5 inline" />
                      {zamanDamgasi(k.zaman)}
                    </Td>
                    <Td className="font-medium">{k.goruntuleyen.ad_soyad ?? "—"}</Td>
                    <Td>{k.kapsam}</Td>
                    <Td className="text-ink-2">{k.gerekce ?? "—"}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        )}
      </Async>
    </>
  );
}

