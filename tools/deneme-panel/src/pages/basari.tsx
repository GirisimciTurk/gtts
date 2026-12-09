import type { AchievementEntry, Award, AwardsResponse, HallResponse, Kademe, MyAchievementsResponse } from "@gtts/api";
import { BP_KURALI, GUNUN_YILDIZI_ODULU, KADEMELER, MVP_ODULU } from "@gtts/api";
import type { z } from "zod";
import { ChevronLeft, ChevronRight, Crown, Gem, Medal, Star } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useApi } from "../api";
import { Async, Badge, Button, Card, cx, Empty, PageHeader, RefreshButton, Stat, Table, Td, type Tone } from "../components/ui";
import { tarihKisa, yerelTarih } from "../format";
import { git, hashParam } from "../nav";
import { para, saatMetni } from "./is";
import { KUPA } from "./takdir";

type Mine = z.infer<typeof MyAchievementsResponse>;
type Hall = z.infer<typeof HallResponse>;
type Awards = z.infer<typeof AwardsResponse>;

export const KADEME: Record<Kademe, { ad: string; tone: Tone; icon: ReactNode }> = {
  BRONZ: { ad: "Bronz", tone: "warning", icon: <Medal size={13} /> },
  GUMUS: { ad: "Gümüş", tone: "neutral", icon: <Medal size={13} /> },
  ALTIN: { ad: "Altın", tone: "warning", icon: <Crown size={13} /> },
  SUPERNOVA: { ad: "Süpernova VIP", tone: "info", icon: <Gem size={13} /> },
};
const ODUL: Record<Award["tur"], string> = { GUNUN_YILDIZI: "Günün Yıldızı", HAFTANIN_MVP: "Haftanın En İyisi", AYLIK_KADEME: "Aylık kademe" };
const ODEME: Record<Award["odeme_turu"], string> = { PERFORMANS_PRIMI: "Performans primi (bordro)", SUCCESS_FEE: "Success fee (fatura)" };
const KALEM: Record<AchievementEntry["tur"], string> = { MESAI: "Çalışma saati", BEYAN: "Onaylı beyan", KART: "Tamamlanan kart", KUPA: "Kupa", BILGELIK: "Bilgelik yanıtı" };

const ayEkle = (ay: string, n: number) => {
  const [y, m] = ay.split("-").map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};
const ayAdi = (ay: string) => new Intl.DateTimeFormat("tr-TR", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${ay}-01T00:00:00Z`));
const donemMetni = (o: Award) => (o.tur === "AYLIK_KADEME" ? ayAdi(o.donem.slice(0, 7)) : o.tur === "HAFTANIN_MVP" ? `${tarihKisa(o.donem)} haftası` : tarihKisa(o.donem));
const ekHak = (o: Award) =>
  [o.izin_gun ? `${o.izin_gun} gün ücretli izin` : null, o.egitim_butcesi ? "Eğitim bütçesi" : null].filter(Boolean).join(", ") || "—";

function AyGezgini({ ay, buAy, onChange }: { ay: string; buAy: string; onChange: (ay: string) => void }) {
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2">
      <Button variant="ghost" onClick={() => onChange(ayEkle(ay, -1))}>
        <ChevronLeft size={15} /> Önceki ay
      </Button>
      <div className="min-w-36 text-center font-medium capitalize">{ayAdi(ay)}</div>
      <Button variant="ghost" disabled={ay >= buAy} onClick={() => onChange(ayEkle(ay, 1))}>
        Sonraki ay <ChevronRight size={15} />
      </Button>
    </div>
  );
}

/** Kademe çubuğu: ayın BP'si ve 600 / 900 / 1.200 / 1.500 eşikleri. */
function KademeCubugu({ bp }: { bp: number }) {
  const ust = KADEMELER.at(-1)!.esik * 1.1;
  const yuzde = (n: number) => `${Math.min(100, (n / ust) * 100)}%`;
  return (
    <div className="pt-1 pb-6">
      <div className="relative h-2.5 rounded-full bg-ink/8">
        <div className="h-full rounded-full bg-accent" style={{ width: yuzde(bp) }} />
        {KADEMELER.map((k) => (
          <div key={k.kod} className="absolute top-0 h-2.5" style={{ left: yuzde(k.esik) }}>
            <div className={cx("h-full w-0.5", bp >= k.esik ? "bg-surface" : "bg-ink/25")} />
            <div className="absolute top-4 -translate-x-1/2 text-center text-[11px] leading-tight whitespace-nowrap text-ink-2">
              {KADEME[k.kod].ad}
              <br />
              {k.esik.toLocaleString("tr-TR")} BP
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ───────────── Başarı Puanı (kişi) ─────────────

export function BasariPage() {
  const [ay, setAy] = useState<string | null>(hashParam("ay"));
  const state = useApi<Mine>(`me/achievements${ay ? `?ay=${ay}` : ""}`);
  const hall = useApi<Hall>("achievements/hall");
  return (
    <>
      <PageHeader
        title="Başarı Puanı"
        description="Onaylı çalışma saatin, tamamlanan kartların, kupaların ve bilgelik yanıtlarından gelen Birleşik Başarı Puanı (BP). Gün herkes için kapanınca kesinleşir; Günün Yıldızı, Haftanın En İyisi ve aylık kademe kesinleşen puanla belirlenir."
        bilgi={
          <>
            <p>
              Puanın kaynaklarından anlık hesaplanır; gün senin saat diliminle sayılır. Her kaynak (kart, beyan, kupa) bir kez sayılır; kesinleşen kalem ve ödül
              bir daha değişmez.
            </p>
            <p>Günün Yıldızı, Haftanın En İyisi ya da bir kademe kazandığında bildirim alırsın.</p>
          </>
        }
      >
        <RefreshButton
          onClick={() => {
            state.reload();
            hall.reload();
          }}
          loading={state.loading || hall.loading}
        />
      </PageHeader>
      <YildizRozeti />
      <Async state={state}>
        {(d) => {
          const sonraki = d.sonraki;
          const odulToplami = d.oduller.reduce((t, o) => t + o.tutar, 0);
          return (
            <>
              <AyGezgini ay={d.ay} buAy={d.bu_ay} onChange={setAy} />
              <div className="mb-4 grid gap-4 sm:grid-cols-3">
                <Stat
                  label={d.ay === d.bu_ay ? "Bu ay" : "Ay toplamı"}
                  value={`${d.toplam_bp.toLocaleString("tr-TR")} BP`}
                  hint={d.toplam_bp === d.kesin_bp ? "Hepsi kesinleşti" : `${d.kesin_bp.toLocaleString("tr-TR")} BP kesinleşti; gerisi gün kapanınca`}
                  bilgi="Kesinleşmemiş günler dahil anlık toplam. Kesinleşmemiş kalem gün kapanana kadar değişebilir: kupa gizlenirse ya da kart yeniden açılırsa düşer."
                />
                <Stat
                  label="Kademe"
                  value={d.kademe ? <Badge tone={KADEME[d.kademe].tone} icon={KADEME[d.kademe].icon}>{KADEME[d.kademe].ad}</Badge> : "—"}
                  hint={sonraki ? `${KADEME[sonraki.kademe].ad} için ${sonraki.kalan.toLocaleString("tr-TR")} BP daha` : "En yüksek kademe"}
                  bilgi={
                    <>
                      <p>
                        Şu ana kadarki puanınla ulaştığın kademe. Ödül, ayın son günü kesinleşince kesinleşen puanla verilir; yalnızca ulaştığın en yüksek
                        kademenin ödülü ödenir.
                      </p>
                      <p>Kademeden gelen ücretli izin günleri yıllık izin bakiyene kendiliğinden eklenir.</p>
                    </>
                  }
                />
                <Stat
                  label="Bu ayın ödülleri"
                  value={para(odulToplami, "USD")}
                  hint={`${d.oduller.length} ödül`}
                  bilgi="Ödüller USD'dir ve ay sonu hakedişine Başarı ödülü kalemi olarak girer; başka bir para birimiyle ödeniyorsan ayın kuruyla çevrilir."
                />
              </div>
              <Card className="mb-6 px-5 pt-4">
                <KademeCubugu bp={d.toplam_bp} />
              </Card>
              <div className="grid gap-6 xl:grid-cols-[1fr_24rem]">
                <div className="space-y-6">
                  <Card
                    title="Günlük döküm"
                    bilgi="Katkı, saat kalemleri hariç günün puanıdır (kart, kupa, bilgelik). Günün Yıldızı katkıyla seçilir; eşitlikte toplam BP'ye bakılır, o da eşitse hepsi kazanır. O gün kimsenin katkısı yoksa yıldız seçilmez."
                  >
                    <GunlukDokum d={d} />
                  </Card>
                  <Card
                    title="Kalemler"
                    bilgi="Saat kalemlerinde küsurat atılır: her tam yarım saat 1 BP eder. Onaylanan beyan onaylandığı güne, kart tamamlandığı güne yazılır. Serbest uzmanın kartı ancak teslimi onaylanınca sayılır."
                  >
                    {d.kalemler.length === 0 ? (
                      <Empty title="Bu ay kalem yok" />
                    ) : (
                      <Table stack head={["Gün", "Kalem", "Kaynak", "Miktar", "BP"]}>
                        {[...d.kalemler].reverse().map((k, i) => (
                          <tr key={`${k.gun}-${k.tur}-${i}`}>
                            <Td>{tarihKisa(k.gun)}</Td>
                            <Td>{KALEM[k.tur]}</Td>
                            <Td label="Kaynak" className="text-ink-2">
                              {k.tur === "KUPA" && k.aciklama ? (KUPA[k.aciklama as keyof typeof KUPA]?.ad ?? k.aciklama) : (k.aciklama ?? "—")}
                            </Td>
                            <Td label="Miktar">{k.tur === "MESAI" || k.tur === "BEYAN" ? saatMetni(k.miktar) : k.tur === "KART" ? `${k.miktar} SP` : "1"}</Td>
                            <Td label="BP" className="font-medium tabular-nums">
                              +{k.bp} {!k.kesin && <Badge tone="neutral">kesinleşmedi</Badge>}
                            </Td>
                          </tr>
                        ))}
                      </Table>
                    )}
                  </Card>
                </div>
                <div className="space-y-6">
                  <Card title="Ödüllerin">
                    {d.oduller.length === 0 ? (
                      <Empty title="Bu ay ödül yok">Günün Yıldızı, Haftanın En İyisi ve kademe dönem kesinleşince yazılır.</Empty>
                    ) : (
                      <ul className="divide-y divide-hairline text-sm">
                        {d.oduller.map((o) => (
                          <li key={o.id} className="flex items-center justify-between gap-3 py-2.5">
                            <div>
                              <div className="font-medium">
                                {o.kademe ? `${KADEME[o.kademe].ad} Kademe` : ODUL[o.tur]} · {donemMetni(o)}
                              </div>
                              <div className="text-xs text-ink-2">
                                {o.bp.toLocaleString("tr-TR")} BP · {ODEME[o.odeme_turu]}
                                {ekHak(o) !== "—" && ` · ${ekHak(o)}`}
                              </div>
                            </div>
                            <div className="font-semibold tabular-nums">{para(o.tutar, o.para_birimi)}</div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </Card>
                  <Async state={hall} skeleton={<div className="h-40" />}>
                    {(h) => <OnurListesi h={h} />}
                  </Async>
                  <Kurallar />
                </div>
              </div>
            </>
          );
        }}
      </Async>
    </>
  );
}

function GunlukDokum({ d }: { d: Mine }) {
  if (d.gunler.length === 0) return <Empty title="Bu ay puan yok">Çalışma saatin, kartların ve kupaların burada günlere dağılır.</Empty>;
  const kalem = (gun: string, turler: AchievementEntry["tur"][]) =>
    d.kalemler.filter((k) => k.gun === gun && turler.includes(k.tur)).reduce((t, k) => t + k.bp, 0);
  const goster = (n: number) => (n ? `+${n}` : "—");
  return (
    <Table stack head={["Gün", "Saat", "Kart", "Kupa", "Bilgelik", "Katkı", "BP"]}>
      {[...d.gunler].reverse().map((g) => (
        <tr key={g.gun}>
          <Td className="font-medium">{tarihKisa(g.gun)}</Td>
          <Td label="Saat">{goster(kalem(g.gun, ["MESAI", "BEYAN"]))}</Td>
          <Td label="Kart">{goster(kalem(g.gun, ["KART"]))}</Td>
          <Td label="Kupa">{goster(kalem(g.gun, ["KUPA"]))}</Td>
          <Td label="Bilgelik">{goster(kalem(g.gun, ["BILGELIK"]))}</Td>
          <Td label="Katkı">{g.katki}</Td>
          <Td label="BP" className="font-semibold tabular-nums">
            {g.bp} {!g.kesin && <Badge tone="neutral">kesinleşmedi</Badge>}
          </Td>
        </tr>
      ))}
    </Table>
  );
}

function OnurListesi({ h }: { h: Hall }) {
  const gunler = [...new Set(h.yildizlar.map((o) => o.donem))];
  const haftalar = [...new Set(h.mvpler.map((o) => o.donem))];
  const kisiler = (liste: Award[], donem: string) =>
    liste
      .filter((o) => o.donem === donem)
      .map((o) => `${o.calisan.ad_soyad ?? "—"}${o.calisan.sehir ? ` (${o.calisan.sehir})` : ""}`)
      .join(", ");
  return (
    <Card title="Onur listesi" bilgi="Şirket içinde herkes görür. Günün Yıldızı gün kesinleşince, Haftanın En İyisi pazar günü kesinleşince seçilir.">
      {h.son_gun === null ? (
        <Empty title="Henüz kesinleşen gün yok">İlk gün herkes için kapanınca Günün Yıldızı seçilir.</Empty>
      ) : (
        <div className="space-y-4 text-sm">
          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-ink-2">
              <Star size={13} /> Günün Yıldızı (son 14 gün)
            </div>
            {gunler.length === 0 ? (
              <div className="text-ink-2">Yok</div>
            ) : (
              <ul className="space-y-1">
                {gunler.map((g) => (
                  <li key={g} className="flex justify-between gap-3">
                    <span className="text-ink-2">{tarihKisa(g)}</span>
                    <span className="text-right font-medium">{kisiler(h.yildizlar, g)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-ink-2">
              <Crown size={13} /> Haftanın En İyisi (son 8 hafta)
            </div>
            {haftalar.length === 0 ? (
              <div className="text-ink-2">Yok</div>
            ) : (
              <ul className="space-y-1">
                {haftalar.map((w) => (
                  <li key={w} className="flex justify-between gap-3">
                    <span className="text-ink-2">{tarihKisa(w)} haftası</span>
                    <span className="text-right font-medium">{kisiler(h.mvpler, w)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

function Kurallar() {
  return (
    <Card title="Nasıl hesaplanır">
      <ul className="space-y-1.5 text-sm">
        <li>Onaylı çalışma saati: <b>+{BP_KURALI.saat} BP/saat</b> (tam zamanlıda kapanan günün net çalışması, serbest uzmanda onaylanan beyan)</li>
        <li>Tamamlanan görev kartı: <b>+{BP_KURALI.story_point} BP/story point</b></li>
        <li>Alınan kupa: <b>+{BP_KURALI.kupa} BP</b></li>
        <li>Soru Sor'da kabul edilen yanıt (Bilgelik): <b>+{BP_KURALI.bilgelik} BP</b></li>
      </ul>
      <ul className="mt-3 space-y-1.5 border-t border-hairline pt-3 text-xs text-ink-2">
        <li>Günün Yıldızı: günün katkısı (saat hariç BP) en yüksek olan; {para(GUNUN_YILDIZI_ODULU, "USD")}.</li>
        <li>Haftanın En İyisi: pazartesi–pazar toplam BP'si en yüksek olan; {para(MVP_ODULU, "USD")} ve Demo Day'de teşekkür.</li>
        <li>
          Aylık kademe:{" "}
          {KADEMELER.map((k) => `${KADEME[k.kod].ad} ${k.esik.toLocaleString("tr-TR")}+ → ${para(k.tutar, "USD")}`).join(" · ")}. Gümüşte 1, Süpernovada 2 gün
          ücretli izin, Altında eğitim bütçesi (yalnızca tam zamanlı).
        </li>
        <li>Eşitlikte eşit olanların hepsi kazanır. Tam zamanlıya bordroda performans primi, serbest uzmana faturasında başarıya bağlı ek hizmet bedeli.</li>
      </ul>
    </Card>
  );
}

/** Ana ekran rozeti: son kesinleşen günün yıldızı ya da son haftanın en iyisiysen tebrik. */
export function YildizRozeti() {
  const hall = useApi<Hall>("achievements/hall");
  const r = hall.data?.rozet;
  if (!r || (!r.yildiz && !r.mvp)) return null;
  return (
    <button
      type="button"
      onClick={() => git("basari")}
      className="mb-4 flex w-full items-center gap-3 rounded-xl bg-warning/12 px-4 py-3 text-left text-sm text-warning-ink ring-1 ring-warning/25 hover:bg-warning/18"
    >
      {r.mvp ? <Crown size={18} /> : <Star size={18} />}
      <span>
        <b>Tebrikler!</b>{" "}
        {[r.yildiz && `${tarihKisa(r.yildiz)} günün yıldızı sensin`, r.mvp && `${tarihKisa(r.mvp)} haftasının en iyisi sensin`].filter(Boolean).join("; ")}.
        Başarı Puanını gör.
      </span>
    </button>
  );
}

// ───────────── Başarı ödülleri (İK ve muhasebe) ─────────────

export function OdullerPage() {
  // Ay şirket takvimiyle (İstanbul): UTC ayı gece yarısından sonraki üç saatte bir önceki aydır.
  const [ay, setAy] = useState<string>(() => hashParam("ay") ?? yerelTarih(Date.now()).slice(0, 7));
  const state = useApi<Awards>(`achievements/awards?ay=${ay}`);
  const buAy = yerelTarih(Date.now()).slice(0, 7);
  return (
    <>
      <PageHeader
        title="Başarı ödülleri"
        description="Bir ayın Günün Yıldızı, Haftanın En İyisi ve aylık kademe ödülleri. Tam zamanlıya bordroda performans primi, serbest uzmana faturasında başarıya bağlı ek hizmet bedeli olarak ödenir; hakedişin girdisidir."
        bilgi={
          <>
            <p>Yalnızca İK ve muhasebe görür. Haftanın En İyisi, haftasının başladığı (pazartesi) ayda listelenir.</p>
            <p>
              Pazarlamacılar Başarı Puanı ödüllerine katılmaz. Ücretli izin ve eğitim bütçesi yalnızca tam zamanlıya verilir; izin günleri kişinin yıllık izin
              bakiyesine kendiliğinden eklenir.
            </p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <AyGezgini ay={ay} buAy={buAy} onChange={setAy} />
      <Async state={state}>
        {(d) => (
          <>
            <div className="mb-4 grid gap-4 sm:grid-cols-3">
              <Stat label="Toplam" value={para(d.toplam, "USD")} hint={`${d.oduller.length} ödül`} />
              <Stat
                label="Performans primi"
                value={para(d.oduller.filter((o) => o.odeme_turu === "PERFORMANS_PRIMI").reduce((t, o) => t + o.tutar, 0), "USD")}
                hint="Tam zamanlı, bordro"
              />
              <Stat
                label="Success fee"
                value={para(d.oduller.filter((o) => o.odeme_turu === "SUCCESS_FEE").reduce((t, o) => t + o.tutar, 0), "USD")}
                hint="Serbest uzman, fatura"
              />
            </div>
            <Card>
              {d.oduller.length === 0 ? (
                <Empty title="Bu ay ödül yok" />
              ) : (
                <Table stack head={["Dönem", "Ödül", "Kişi", "BP", "Tutar", "Ödeme", "Ek hak"]}>
                  {d.oduller.map((o) => (
                    <tr key={o.id}>
                      <Td>{donemMetni(o)}</Td>
                      <Td label="Ödül">
                        {o.kademe ? <Badge tone={KADEME[o.kademe].tone} icon={KADEME[o.kademe].icon}>{KADEME[o.kademe].ad}</Badge> : ODUL[o.tur]}
                      </Td>
                      <Td label="Kişi" className="font-medium">
                        {o.calisan.ad_soyad ?? "—"} <span className="text-xs font-normal text-ink-2">{o.calisan.sehir}</span>
                      </Td>
                      <Td label="BP" className="tabular-nums">{o.bp.toLocaleString("tr-TR")}</Td>
                      <Td label="Tutar" className="font-semibold tabular-nums">{para(o.tutar, o.para_birimi)}</Td>
                      <Td label="Ödeme">{ODEME[o.odeme_turu]}</Td>
                      <Td label="Ek hak" className="text-ink-2">{ekHak(o)}</Td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
          </>
        )}
      </Async>
    </>
  );
}
