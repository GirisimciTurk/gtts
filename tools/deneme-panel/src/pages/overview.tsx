import type { AdminDevicesResponse, ManagedEmployee, ManagedEmployeesResponse, ManagedUnitsResponse, PresenceResponse, SummariesResponse } from "@gtts/api";
import type { z } from "zod";
import { CheckCircle2, ChevronRight, Circle, Crown, Mail, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { ekypGirisi, send, useApi } from "../api";
import { Feedback, useAction } from "../components/action";
import { Async, Avatar, Badge, Button, Card, Notice, PageHeader, RefreshButton, Stat, Table, Td, tiklanirSatir } from "../components/ui";
import { bugun, goreli, gunEkle, saat, sure } from "../format";
import { can, type Yetkim } from "../manage";
import { git } from "../nav";
import { canInvite, InviteDrawer, PendingInvites } from "./company";
import { DURUM } from "./team";
import { RenameForm } from "./teams";

/**
 * Team overview (16 Dec 2026): the first screen of the owner and the administrators. Who is working now, this week's
 * hours, whose computer is missing, what waits for a decision. Everything comes from the screens it links to.
 */
type Employees = z.infer<typeof ManagedEmployeesResponse>;
type Devices = z.infer<typeof AdminDevicesResponse>;
type Units = z.infer<typeof ManagedUnitsResponse>;
type Summaries = z.infer<typeof SummariesResponse>;

/** Monday of the current week. */
function haftaBasi(): string {
  const b = bugun();
  return gunEkle(b, -((new Date(`${b}T12:00:00Z`).getUTCDay() + 6) % 7));
}

export const showOverview = (y: Yetkim) => y.genel_mudur && y.sirket.tur === "SIRKET";

export function OverviewPage({ yetki, onayBekleyen, reloadMe }: { yetki: Yetkim; onayBekleyen: number; reloadMe: () => void }) {
  const kisiler = useApi<Employees>("manage/employees");
  const canli = useApi<PresenceResponse>("presence/live");
  const hafta = useApi<Summaries>(`summaries?from=${haftaBasi()}&to=${bugun()}`);
  const cihazlar = useApi<Devices>("admin/devices");
  const birimler = useApi<Units>("manage/units");
  const [davet, setDavet] = useState(false);
  const [tick, setTick] = useState(0);
  const a = useAction();
  const davetEdebilir = canInvite(yetki) && ekypGirisi();

  const durumlar = new Map(canli.data?.kisiler.map((k) => [k.employee_id, k]));
  const bilgisayarlar = new Map<string, { son: string | null }>();
  for (const c of cihazlar.data?.cihazlar ?? []) {
    if (c.durum !== "ETKIN") continue;
    const no = c.sahip.crm_personel_id;
    const eski = bilgisayarlar.get(no)?.son ?? "";
    bilgisayarlar.set(no, { son: (c.son_baglanti ?? "") > eski ? c.son_baglanti : eski || null });
  }
  const haftalik = new Map<string, number>();
  for (const o of hafta.data?.ozetler ?? []) haftalik.set(o.calisan.employee_id, (haftalik.get(o.calisan.employee_id) ?? 0) + (o.net_calisma_sn ?? 0));

  const kok = birimler.data?.birimler.find((u) => u.ust_birim_id === null && u.tur === "SIRKET");
  const yenile = () => {
    kisiler.reload();
    canli.reload();
    hafta.reload();
    cihazlar.reload();
    setTick((t) => t + 1);
  };

  return (
    <>
      <PageHeader
        title="Ekip özeti"
        description="Şu an kim çalışıyor, bu hafta ne kadar çalışıldı, neler seni bekliyor."
        bilgi="Bu haftanın saatleri kapanmış günlerin net çalışmasıdır; bugün, ertesi sabah 05:00'ten sonra eklenir."
      >
        <RefreshButton onClick={yenile} loading={kisiler.loading || canli.loading} />
        {davetEdebilir && (
          <Button variant="primary" onClick={() => setDavet(true)}>
            <Mail size={15} /> Davet et
          </Button>
        )}
      </PageHeader>
      <Async state={kisiler}>
        {({ personel }) => {
          const izlenen = personel.filter((p) => p.calisma_turu === "TAM_ZAMANLI");
          const bilgisayarsiz = cihazlar.data ? izlenen.filter((p) => !bilgisayarlar.has(p.crm_personel_id)) : [];
          const say = (...d: string[]) => canli.data?.kisiler.filter((k) => d.includes(k.durum)).length ?? "—";
          const sirali = [...personel].sort((x, y) => Number(y.genel_mudur) - Number(x.genel_mudur) || Number(y.sirket_yoneticisi) - Number(x.sirket_yoneticisi) || (x.ad_soyad ?? "").localeCompare(y.ad_soyad ?? "", "tr"));
          return (
            <div className="space-y-5">
              {!yetki.sirket.ana && davetEdebilir && <FirstSteps tekKisi={personel.length < 2} bilgisayarVar={bilgisayarlar.size > 0} onInvite={() => setDavet(true)} />}
              <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                <Stat label="Ekip" value={personel.length} hint={`${personel.filter((p) => p.genel_mudur || p.sirket_yoneticisi).length} yönetici`} />
                <Stat label="Şu an çalışan" value={say("AKTIF", "TOPLANTIDA", "SAHADA")} hint={`${say("IZINLI")} izinli`} />
                <Stat label="Bu hafta toplam" value={hafta.data ? sure([...haftalik.values()].reduce((n, x) => n + x, 0)) : "—"} hint="Kapanmış günler" />
                <Stat label="Karar bekleyen" value={onayBekleyen} hint={onayBekleyen > 0 ? "Onay kuyruğunda" : "Bekleyen yok"} tone={onayBekleyen > 0 ? "warning" : undefined} />
              </div>
              {onayBekleyen > 0 && (
                <Notice tone="info">
                  <span className="flex flex-wrap items-center justify-between gap-2">
                    {onayBekleyen} talep kararını bekliyor.
                    <Button onClick={() => git("onaylar")}>Onay kuyruğunu aç</Button>
                  </span>
                </Notice>
              )}
              {davetEdebilir && <PendingInvites tick={tick} />}
              <Card
                title="Kişiler"
                action={
                  <button type="button" onClick={() => git("ozetler")} className="inline-flex items-center text-xs font-medium text-accent hover:underline">
                    Gün gün bak <ChevronRight size={13} />
                  </button>
                }
              >
                <Table stack head={["Kişi", "Şu an", "Geliş", "Bu hafta", "Bilgisayar"]}>
                  {sirali.map((p) => (
                    <PersonRow key={p.id} p={p} canli={durumlar.get(p.id)} hafta={haftalik.get(p.id)} cihaz={cihazlar.data ? (bilgisayarlar.get(p.crm_personel_id) ?? null) : undefined} />
                  ))}
                </Table>
              </Card>
              {bilgisayarsiz.length > 0 && personel.length > 1 && (
                <p className="text-sm text-ink-2">
                  {bilgisayarsiz.length} kişinin bilgisayarı bağlı değil. Kişi EKYP'de Araçlar → SyncHUB'dan programı kurup kendi hesabıyla bağlanır; saatleri ondan sonra görünür.
                </p>
              )}
              {kok && can(yetki, "BIRIM_YONET", kok.id) && (
                <Card title="Ekip ayarları">
                  <RenameForm
                    key={kok.ad}
                    ad={kok.ad}
                    busy={a.busy}
                    onSave={(ad) =>
                      void a.run(async () => {
                        await send("PATCH", `manage/units/${kok.id}`, { ad });
                        birimler.reload();
                        reloadMe();
                      }, "Ad değişti")
                    }
                  />
                  <div className="mt-3">
                    <Feedback a={a} />
                  </div>
                </Card>
              )}
            </div>
          );
        }}
      </Async>
      {davet && birimler.data && <InviteDrawer yetki={yetki} units={birimler.data.birimler} onClose={() => setDavet(false)} onDone={() => setTick((t) => t + 1)} />}
    </>
  );
}

function PersonRow({ p, canli, hafta, cihaz }: { p: ManagedEmployee; canli?: PresenceResponse["kisiler"][number]; hafta?: number; cihaz: { son: string | null } | null | undefined }) {
  const ad = p.ad_soyad ?? p.crm_personel_id;
  const izlenir = p.calisma_turu === "TAM_ZAMANLI";
  return (
    <tr {...tiklanirSatir(() => git("personel", { kisi: p.id }))}>
      <Td>
        <div className="flex items-center gap-2.5">
          <Avatar name={ad} size={32} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 font-medium">
              {ad}
              {p.genel_mudur && <Crown size={13} className="text-warning-ink" aria-label="Ekibin sahibi" />}
              {p.sirket_yoneticisi && <Badge tone="info" icon={<ShieldCheck size={12} />}>Yönetici</Badge>}
            </div>
            <div className="text-xs text-ink-2">{p.birim?.ad ?? "—"}</div>
          </div>
        </div>
      </Td>
      <Td label="Şu an">{canli ? <Badge tone={DURUM[canli.durum].tone} icon={DURUM[canli.durum].icon}>{DURUM[canli.durum].ad}</Badge> : <span className="text-ink-2">{izlenir ? "—" : "Takip edilmez"}</span>}</Td>
      <Td label="Geliş" className="tabular">{canli?.gelis ? saat(canli.gelis) : "—"}</Td>
      <Td label="Bu hafta" className="tabular whitespace-nowrap">{izlenir && hafta !== undefined ? sure(hafta) : "—"}</Td>
      <Td label="Bilgisayar" className="whitespace-nowrap text-ink-2">
        {!izlenir || cihaz === undefined ? "—" : cihaz ? (cihaz.son ? goreli(cihaz.son) : "Bağlandı") : <Badge tone="warning">Bağlı değil</Badge>}
      </Td>
    </tr>
  );
}

/** A new team: what is left before it is useful. Disappears when both are done. */
function FirstSteps({ tekKisi, bilgisayarVar, onInvite }: { tekKisi: boolean; bilgisayarVar: boolean; onInvite: () => void }) {
  if (!tekKisi && bilgisayarVar) return null;
  const adimlar = [
    { bitti: !tekKisi, ad: "Ekibini davet et", metin: "Kişinin EKYP'deki e-postasını yaz. Daveti EKYP'den SyncHUB'ı açınca görür; kabul edince ekibe girer.", git: onInvite, dugme: "Davet et" },
    { bitti: bilgisayarVar, ad: "Bilgisayarlar bağlansın", metin: "Herkes programı EKYP'deki Araçlar → SyncHUB'dan kurar ve kendi hesabıyla bağlar. Saatler o andan sonra görünür." },
  ];
  return (
    <Card title="Başlarken">
      <ul className="space-y-4">
        {adimlar.map((x) => (
          <li key={x.ad} className="flex items-start gap-3">
            {x.bitti ? <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-good-ink" aria-label="Tamam" /> : <Circle size={18} className="mt-0.5 shrink-0 text-axis" aria-label="Yapılacak" />}
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">{x.ad}</div>
              <p className="text-sm text-ink-2">{x.metin}</p>
            </div>
            {!x.bitti && x.git && <Button onClick={x.git}>{x.dugme}</Button>}
          </li>
        ))}
      </ul>
    </Card>
  );
}
