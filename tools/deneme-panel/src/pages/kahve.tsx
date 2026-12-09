import type { CoffeeMatch, CoffeeStatsResponse, MyCoffeeResponse } from "@gtts/api";
import { BP_KURALI, KAHVE_EK_GUN, KAHVE_TEKRAR_HAFTA } from "@gtts/api";
import { Check, Coffee, LogIn, LogOut } from "lucide-react";
import { send, useApi } from "../api";
import { Async, Avatar, Badge, Button, Card, Empty, Notice, PageHeader, RefreshButton, Stat, Table, Td } from "../components/ui";
import { Feedback, useAction } from "../components/action";
import { SehirSeridi } from "../components/cities";
import { tarihKisa } from "../format";
import { can, type Yetkim } from "../manage";
import { CAKISMA, saatDilimde, yerelAn } from "../sehirler";

/** Eşleşme haftasının çarşambasında Altın Çakışma Penceresi, kişinin saatiyle. */
function pencere(hafta: string, saatDilimi: string): string {
  const gun = new Date(Date.parse(`${hafta}T00:00:00Z`) + 2 * 86_400_000).toISOString().slice(0, 10);
  const bas = yerelAn(gun, CAKISMA.baslangic, CAKISMA.saat_dilimi);
  const bit = yerelAn(gun, CAKISMA.bitis, CAKISMA.saat_dilimi);
  return `${saatDilimde(bas, saatDilimi)}–${saatDilimde(bit, saatDilimi)}`;
}

function Eslesme({ m, onDone }: { m: CoffeeMatch; onDone: () => void }) {
  const a = useAction();
  const suresiGecti = new Date() >= new Date(m.son_zaman);
  return (
    <div>
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {m.uyeler.map((u, i) => (
          <li key={u.employee_id} className="flex items-center gap-3 rounded-lg bg-ink/[0.03] px-3 py-2.5">
            <Avatar name={u.ad_soyad ?? "?"} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">
                {u.ad_soyad} {i === 0 && <span className="text-xs font-normal text-ink-2">(sen)</span>}
              </div>
              <div className="text-xs text-ink-2">
                {u.sehir} · şu an {saatDilimde(new Date(), u.saat_dilimi)} · pencere {pencere(m.hafta, u.saat_dilimi)}
              </div>
            </div>
            {u.gorustu ? <Badge tone="good">Görüştü</Badge> : <Badge tone="neutral">Bekleniyor</Badge>}
          </li>
        ))}
      </ul>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        {m.tamamlandi ? (
          <Badge tone="good">Tamamlandı: +10 Sinerji Kupası verildi</Badge>
        ) : m.gorustum ? (
          <span className="text-sm text-ink-2">Görüştük dedin; öbür üyeler de deyince her birinize +10 Sinerji Kupası.</span>
        ) : suresiGecti ? (
          <span className="text-sm text-ink-2">Süresi geçti.</span>
        ) : (
          <Button variant="primary" disabled={a.busy} onClick={() => void a.run(() => send("POST", `coffee/matches/${m.id}/done`)).then((ok) => ok && onDone())}>
            <Check size={15} /> Görüştük
          </Button>
        )}
        {!m.tamamlandi && !suresiGecti && <span className="text-xs text-ink-2">Son gün: {tarihKisa(new Date(new Date(m.son_zaman).getTime() - 1).toISOString().slice(0, 10))}</span>}
        <Feedback a={a} />
      </div>
    </div>
  );
}

export function KahvePage({ yetki }: { yetki: Yetkim }) {
  const state = useApi<MyCoffeeResponse>("coffee/me");
  const a = useAction();
  const katil = (katil: boolean) =>
    a.run(() => send("PUT", "coffee/optin", { katil }), katil ? "Kahve Ruleti'ne katıldın" : "Kahve Ruleti'nden ayrıldın").then((ok) => ok && state.reload());
  return (
    <>
      <PageHeader
        title="Kahve Ruleti"
        description={`Gönüllü: katılırsan her pazartesi (İstanbul) başka bir şehirden biriyle 15 dakikalık tanışma sohbeti için eşleşirsin. Saati birlikte seçersiniz; Altın Çakışma Penceresi önerilir. Görüşünce "Görüştük" de; herkes deyince her birinize +10 Sinerji Kupası. Görüşme eşleşme haftası ve sonraki ${KAHVE_EK_GUN} gün içinde işaretlenir.`}
        bilgi={
          <>
            <p>
              Eşleşmede önce farklı şehir, sonra son {KAHVE_TEKRAR_HAFTA} haftada eşleşmediğin biri, sonra farklı saat dilimi gözetilir. Katılımcı sayısı
              tekse bir grup üç kişi olur.
            </p>
            <p>O hafta içinde şirketten ayrılacak olanlar eşleşmeye girmez. Ruletten ayrılmak var olan eşleşmeni silmez.</p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <SehirSeridi />
      <Async state={state}>
        {(d) => {
          const buHafta = d.eslesmeler.find((m) => m.hafta === d.hafta);
          const gecmis = d.eslesmeler.filter((m) => m.hafta !== d.hafta);
          return (
            <div className="space-y-6">
              <div className="grid gap-4 sm:grid-cols-3">
                <Stat label="Katılım" value={d.katiliyor ? "Katılıyorsun" : "Katılmıyorsun"} hint={d.katiliyor ? "Her pazartesi eşleşirsin" : "İstediğin zaman katılabilirsin"} />
                <Stat label="Eşleşme" value={String(d.eslesmeler.length)} hint="Son 8 hafta" />
                <Stat
                  label="Sinerji puanın"
                  value={String(d.sinerji_puani)}
                  hint="Tamamlanan her kahve +10"
                  bilgi={`Aldığın Sinerji Kupalarının toplam puanı; İK'nın gizlediği kupa sayılmaz. Her kupa ayrıca Başarı Puanına +${BP_KURALI.kupa} BP ekler ve ay sonu hakedişine kupa ödülü olarak girer.`}
                />
              </div>
              <Card
                title={<span className="flex items-center gap-2"><Coffee size={16} /> {tarihKisa(d.hafta)} haftası</span>}
                bilgi="Grubun herkesi Görüştük deyince eşleşme tamamlanır ve Görüştük diyen herkes Sinerji Kupası alır. Gruptan biri şirketten ayrılırsa en az iki kişinin Görüştük demesi yeter. Kupa akışında kiminle görüştüğün yazmaz."
                action={
                  d.katiliyor ? (
                    <Button variant="ghost" disabled={a.busy} onClick={() => void katil(false)}>
                      <LogOut size={14} /> Ayrıl
                    </Button>
                  ) : (
                    <Button variant="primary" disabled={a.busy} onClick={() => void katil(true)}>
                      <LogIn size={14} /> Katıl
                    </Button>
                  )
                }
              >
                <div className="mb-3">
                  <Feedback a={a} />
                </div>
                {buHafta ? (
                  <Eslesme m={buHafta} onDone={state.reload} />
                ) : (
                  <Empty title={d.katiliyor ? (d.bu_hafta_eslesti ? "Bu hafta eşleşmen yok" : "Bu haftanın eşleşmesi birazdan yapılır") : "Bu hafta katılmıyorsun"}>
                    {d.katiliyor
                      ? d.bu_hafta_eslesti
                        ? "Katılımın bu haftanın eşleşmesinden sonra geldi ya da eşleşecek kimse kalmadı; sonraki pazartesi eşleşirsin."
                        : "Eşleşince bildirim alırsın."
                      : "Katılırsan sonraki eşleşmede yer alırsın. Katılmak isteğe bağlıdır."}
                  </Empty>
                )}
              </Card>
              {gecmis.length > 0 && (
                <Card title="Önceki eşleşmeler">
                  <div className="space-y-6">
                    {gecmis.map((m) => (
                      <div key={m.id}>
                        <div className="mb-2 text-sm font-medium">{tarihKisa(m.hafta)} haftası</div>
                        <Eslesme m={m} onDone={state.reload} />
                      </div>
                    ))}
                  </div>
                </Card>
              )}
              {can(yetki, "IK") && <Istatistik />}
            </div>
          );
        }}
      </Async>
    </>
  );
}

function Istatistik() {
  const state = useApi<CoffeeStatsResponse>("coffee/stats");
  return (
    <Card
      title="Katılım (İK)"
      bilgi="Katılımcı, o pazartesi eşleşmeye giren kişi sayısıdır; o hafta içinde şirketten ayrılacak olanlar girmez. Tamamlanan, Sinerji Kupası verilen eşleşmelerdir. Son 8 hafta gösterilir."
    >
      <Async state={state}>
        {(d) =>
          d.haftalar.length === 0 ? (
            <Empty title="Henüz eşleşme yapılmadı">{d.katilimci} kişi katılıyor.</Empty>
          ) : (
            <>
              <div className="mb-3">
                <Notice tone="info">Şu an {d.katilimci} kişi katılıyor. Kimin kimle görüştüğü yalnızca eşleşenlere görünür.</Notice>
              </div>
              <Table stack head={["Hafta", "Katılımcı", "Eşleşme", "Tamamlanan"]}>
                {d.haftalar.map((h) => (
                  <tr key={h.hafta}>
                    <Td>{tarihKisa(h.hafta)}</Td>
                    <Td label="Katılımcı">{h.katilimci}</Td>
                    <Td label="Eşleşme">{h.eslesme}</Td>
                    <Td label="Tamamlanan">
                      {h.tamamlanan} {h.eslesme > 0 && <span className="text-ink-2">(%{Math.round((100 * h.tamamlanan) / h.eslesme)})</span>}
                    </Td>
                  </tr>
                ))}
              </Table>
            </>
          )
        }
      </Async>
    </Card>
  );
}
