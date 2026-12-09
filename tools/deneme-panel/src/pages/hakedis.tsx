import type { MyPayoutsResponse, PaymentProfile, PaymentProfilesResponse, Payout, PayoutLine, PayoutPreviewResponse, PayoutRunResponse, PayoutRunsResponse } from "@gtts/api";
import { KUPA_PUANI_USD, SP_PRIMI_USD, ULKE_BELGELERI } from "@gtts/api";
import type { z } from "zod";
import { Calculator, ChevronDown, ChevronRight, Download, FileSpreadsheet, Lock, Pencil } from "lucide-react";
import { Fragment, useState, type FormEvent } from "react";
import { download, send, useApi } from "../api";
import { Async, Badge, Bilgi, Button, Card, Empty, Field, Input, Notice, PageHeader, RefreshButton, Segmented, Select, Stat, Table, Td, type Tone } from "../components/ui";
import { Feedback, useAction } from "../components/action";
import { tarihKisa, zamanDamgasi } from "../format";
import { CALISMA_TURU, can, type Yetkim } from "../manage";
import { hashParam } from "../nav";
import { para, saatMetni } from "./is";

type Profiles = z.infer<typeof PaymentProfilesResponse>;
type Preview = z.infer<typeof PayoutPreviewResponse>;
type Runs = z.infer<typeof PayoutRunsResponse>;
type Run = z.infer<typeof PayoutRunResponse>;
type Mine = z.infer<typeof MyPayoutsResponse>;
type Ulke = PaymentProfile["ulke"];

export const BELGE: Record<NonNullable<PaymentProfile["belge_turu"]>, string> = {
  E_SMM: "e-Serbest Meslek Makbuzu",
  E_ARSIV: "e-Arşiv / e-Fatura",
  REVERSE_CHARGE: "AB ters ibraz faturası",
  W8BEN: "W-8BEN ödeme dökümü",
  W9_1099NEC: "W-9 / 1099-NEC",
};
const ULKE: Record<Ulke, string> = { TR: "Türkiye", DE: "Almanya", US: "ABD" };
const KALEM: Record<PayoutLine["kalem"], string> = {
  SAAT: "Onaylı saat",
  STORY_POINT: "Story point primi",
  KUPA: "Kupa ödülü",
  ACIK_GOREV: "Açık Görev ödülü",
  BASARI_ODULU: "Başarı ödülü",
  SABIT_UCRET: "Sabit ücretli iş",
  KOMISYON: "Satış komisyonu",
  ILAN_PRIMI: "Satış ilanı primi",
};
const DURUM: Record<Payout["durum"], { ad: string; tone: Tone }> = {
  ODENECEK: { ad: "Ödenecek", tone: "good" },
  BORDRO: { ad: "Bordroya", tone: "info" },
  BEKLETILDI: { ad: "Bekletildi", tone: "warning" },
};
const NEDEN: Record<NonNullable<Payout["bekletme_nedeni"]>, string> = {
  ODEME_PROFILI_YOK: "ödeme profili yok",
  VERGI_KAYDI_YOK: "vergi kaydı doğrulanmadı",
  SAATLIK_UCRET_YOK: "saatlik ücret yok",
};
const ayAdi = (ay: string) => new Intl.DateTimeFormat("tr-TR", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${ay}-01T00:00:00Z`));
const miktarMetni = (k: PayoutLine) =>
  k.kalem === "SAAT" ? saatMetni(k.miktar * 60) : k.kalem === "STORY_POINT" ? `${k.miktar} SP` : k.kalem === "KUPA" ? `${k.miktar} puan` : "1";

function DurumRozeti({ h }: { h: Pick<Payout, "durum" | "bekletme_nedeni"> }) {
  return (
    <Badge tone={DURUM[h.durum].tone}>
      {DURUM[h.durum].ad}
      {h.bekletme_nedeni ? `: ${NEDEN[h.bekletme_nedeni]}` : ""}
    </Badge>
  );
}

function Kalemler({ kalemler, odeme }: { kalemler: PayoutLine[]; odeme?: string }) {
  return (
    <Table stack head={["Gün", "Kalem", "Açıklama", "Miktar", "Tutar", ...(odeme ? [`Ödeme (${odeme})`] : [])]}>
      {kalemler.map((k) => (
        <tr key={`${k.kalem}-${k.kaynak_id}`}>
          <Td>{tarihKisa(k.gun)}</Td>
          <Td>{KALEM[k.kalem]}</Td>
          <Td label="Açıklama" className="text-ink-2">{k.aciklama || "—"}</Td>
          <Td label="Miktar">{miktarMetni(k)}</Td>
          <Td label="Tutar" className="tabular-nums">{para(k.tutar, k.para_birimi)}</Td>
          {odeme && <Td label="Ödeme" className="font-medium tabular-nums">{k.odeme_tutari === null ? "—" : para(k.odeme_tutari, odeme)}</Td>}
        </tr>
      ))}
    </Table>
  );
}

/** Kişi başına hakediş tablosu; satıra tıklayınca kalemler açılır. */
function HakedisTablosu({ hakedisler }: { hakedisler: Payout[] }) {
  const [acik, setAcik] = useState<string | null>(null);
  if (!hakedisler.length) return <Empty title="Hakedişe girecek kalem yok" />;
  return (
    <Table head={["Kişi", "Tür", "Belge", "Durum", "Kalem", "Toplam"]}>
      {hakedisler.map((h) => {
        const k = `${h.calisan.employee_id}-${h.calisma_turu}`;
        return (
          <Fragment key={k}>
            <tr className="cursor-pointer hover:bg-ink/3" onClick={() => setAcik(acik === k ? null : k)}>
              <Td className="font-medium">
                <span className="inline-flex items-center gap-1">
                  {acik === k ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  {h.calisan.ad_soyad ?? h.crm_personel_id}
                </span>{" "}
                <span className="text-xs font-normal text-ink-2">{h.calisan.sehir}</span>
              </Td>
              <Td>{CALISMA_TURU[h.calisma_turu]}</Td>
              <Td className="text-ink-2">{h.belge_turu ? BELGE[h.belge_turu] : h.calisma_turu === "TAM_ZAMANLI" ? "Bordro" : "—"}</Td>
              <Td><DurumRozeti h={h} /></Td>
              <Td>{h.kalemler.length}</Td>
              <Td className="font-semibold tabular-nums">{para(h.toplam, h.para_birimi)}</Td>
            </tr>
            {acik === k && (
              <tr>
                <td colSpan={6} className="bg-ink/3 px-4 py-3">
                  <Kalemler kalemler={h.kalemler} odeme={h.para_birimi} />
                </td>
              </tr>
            )}
          </Fragment>
        );
      })}
    </Table>
  );
}

function Toplamlar({ toplamlar }: { toplamlar: Preview["toplamlar"] }) {
  const durum = (d: Payout["durum"]) => toplamlar.filter((t) => t.durum === d);
  const metin = (d: Payout["durum"]) => durum(d).map((t) => para(t.tutar, t.para_birimi)).join(" + ") || "—";
  const kisi = (d: Payout["durum"]) => durum(d).reduce((n, t) => n + t.kisi, 0);
  return (
    <div className="mb-4 grid gap-4 sm:grid-cols-3">
      <Stat
        label="Ödenecek (serbest uzman, fatura)"
        value={metin("ODENECEK")}
        hint={`${kisi("ODENECEK")} kişi`}
        bilgi="Ödeme profili, belge türü ve doğrulanmış vergi kaydı tam olan serbest uzman ve pazarlamacılar; her biri kendi ödeme para birimiyle. Toplu ödeme listesine yalnızca bunlar girer."
      />
      <Stat
        label="Bordroya (performans primi)"
        value={metin("BORDRO")}
        hint={`${kisi("BORDRO")} kişi`}
        bilgi="Tam zamanlıların story point primi, kupa ödülü ve Başarı ödülleri; maaşla birlikte bordrodan ödenir. Ödeme profili ya da vergi kaydı şartı yoktur."
      />
      <Stat
        label="Bekletilen"
        value={metin("BEKLETILDI")}
        hint={`${kisi("BEKLETILDI")} kişi; kalemleri sonraki aya devreder`}
        tone={kisi("BEKLETILDI") ? "warning" : undefined}
        bilgi="Ödeme profili yoksa, belge türü seçilmemiş ya da vergi kaydı doğrulanmamışsa ya da onaylı saati olup saatlik ücreti yoksa kişinin o ayki bütün kalemleri bekletilir. Eksik tamamlanınca kalemler sonraki ayın hakedişine kendiliğinden girer."
      />
    </div>
  );
}

// ───────────── Hakediş (muhasebe ve İK) ─────────────

type Sekme = "AY_SONU" | "AYLAR" | "PROFILLER";

export function HakedisPage({ yetki }: { yetki: Yetkim }) {
  const muhasebe = can(yetki, "MUHASEBE");
  const [sekme, setSekme] = useState<Sekme>(muhasebe ? "AY_SONU" : "AYLAR");
  return (
    <>
      <PageHeader
        title="Hakediş"
        description={`Ay sonu: onaylanan beyan saatleri (saatlik ücretle), story point primi (${SP_PRIMI_USD} USD/SP), kupa ödülü (100 kupa puanı = ${100 * KUPA_PUANI_USD} USD), teslimi onaylanan Açık Görev ödülleri ve Başarı Puanı ödülleri. Serbest uzman vergi kaydı doğrulanmadan ödenmez; tam zamanlının kalemleri bordroya performans primi olarak gider. Kesinleşen ay değişmez.`}
        bilgi={
          <>
            <p>
              Açıklamadakilere ek olarak teslimi onaylanan sabit ücretli işler, pazarlamacıların satış komisyonu ve satış ilanı primi de girer; sabit ücretli
              kartın saati ve story point primi ayrıca ödenmez.
            </p>
            <p>
              Aylar sırayla kesinleşir; ay bitmeden ve ayın Başarı Puanı kesinleşmeden kesinleştirilemez. Ay sonunu ve ödeme profillerini yalnızca muhasebe
              yönetir, İK görür; kimse kendi profilini düzenleyemez.
            </p>
          </>
        }
      />
      <div className="mb-4">
        <Segmented
          value={sekme}
          onChange={setSekme}
          options={[
            ...(muhasebe ? [{ value: "AY_SONU" as const, label: "Ay sonu" }] : []),
            { value: "AYLAR", label: "Kesinleşen aylar" },
            { value: "PROFILLER", label: "Ödeme profilleri" },
          ]}
        />
      </div>
      {sekme === "AY_SONU" && <AySonu />}
      {sekme === "AYLAR" && <Aylar muhasebe={muhasebe} />}
      {sekme === "PROFILLER" && <Profiller muhasebe={muhasebe} benim={yetki.employee_id} />}
    </>
  );
}

function AySonu() {
  const runs = useApi<Runs>("payouts/runs");
  return <Async state={runs}>{(r) => <AySonuFormu key={r.siradaki} siradaki={r.siradaki} onDone={runs.reload} />}</Async>;
}

function AySonuFormu({ siradaki, onDone }: { siradaki: string; onDone: () => void }) {
  const [f, setF] = useState({ ay: siradaki, kur_eur: "", kur_try: "" });
  const [sorgu, setSorgu] = useState<string | null>(null);
  const onizleme = useApi<Preview>(sorgu);
  const a = useAction();
  const sayi = (s: string) => Number(s.replace(",", "."));
  const gecerli = sayi(f.kur_eur) > 0 && sayi(f.kur_try) > 0;
  const hesapla = (e: FormEvent) => {
    e.preventDefault();
    if (gecerli) setSorgu(`payouts/preview?ay=${f.ay}&kur_eur=${sayi(f.kur_eur)}&kur_try=${sayi(f.kur_try)}`);
  };
  const guncel = sorgu === `payouts/preview?ay=${f.ay}&kur_eur=${sayi(f.kur_eur)}&kur_try=${sayi(f.kur_try)}`;
  return (
    <>
      <Card className="mb-6">
        <form onSubmit={hesapla} className="grid items-end gap-3 p-5 md:grid-cols-[11rem_10rem_10rem_1fr]">
          <Field label="Ay">
            <Input type="month" value={f.ay} onChange={(e) => e.target.value && setF({ ...f, ay: e.target.value })} />
          </Field>
          <Field label="1 USD = ? EUR">
            <Input inputMode="decimal" placeholder="Ör. 0,92" value={f.kur_eur} onChange={(e) => setF({ ...f, kur_eur: e.target.value })} />
          </Field>
          <Field label="1 USD = ? TRY">
            <Input inputMode="decimal" placeholder="Ör. 41,25" value={f.kur_try} onChange={(e) => setF({ ...f, kur_try: e.target.value })} />
          </Field>
          <div className="flex flex-wrap gap-2 md:justify-end">
            <Button type="submit" disabled={!gecerli}>
              <Calculator size={15} /> Hesapla
            </Button>
            <Button
              variant="primary"
              disabled={!guncel || !onizleme.data || onizleme.data.engel !== null || a.busy}
              onClick={() =>
                void a
                  .run(() => send("POST", "payouts/runs", { ay: f.ay, kur_eur: sayi(f.kur_eur), kur_try: sayi(f.kur_try) }), `${ayAdi(f.ay)} hakedişi kesinleşti; serbest uzmanlara bildirildi`)
                  .then((ok) => {
                    if (ok) {
                      setSorgu(null);
                      onDone();
                    }
                  })
              }
            >
              <Lock size={15} /> Kesinleştir
            </Button>
          </div>
        </form>
        <div className="px-5 pb-4">
          <Feedback a={a} />
        </div>
      </Card>
      {sorgu && (
        <Async state={onizleme}>
          {(d) => (
            <>
              {d.engel && (
                <div className="mb-4">
                  <Notice tone="info">Önizleme. Kesinleşmez: {d.engel}.</Notice>
                </div>
              )}
              <Toplamlar toplamlar={d.toplamlar} />
              <Card
                title={`${ayAdi(d.ay)} hakedişi (önizleme)`}
                bilgi="Önizleme kaydedilmez; satıra tıklayınca kişinin kalemleri açılır. Kesinleştir'e basınca liste bu kurlarla kaydedilir, bir daha değişmez ve serbest uzmanlarla pazarlamacılara bildirim gider."
              >
                <HakedisTablosu hakedisler={d.hakedisler} />
              </Card>
            </>
          )}
        </Async>
      )}
    </>
  );
}

function Aylar({ muhasebe }: { muhasebe: boolean }) {
  const runs = useApi<Runs>("payouts/runs");
  const [secili, setSecili] = useState<string | null>(hashParam("ay"));
  return (
    <Async state={runs}>
      {(r) =>
        r.aylar.length === 0 ? (
          <Card>
            <Empty title="Kesinleşen ay yok">Muhasebe ay sonunda kurları girip hakedişi kesinleştirir.</Empty>
          </Card>
        ) : (
          <div className="grid gap-6 lg:grid-cols-[18rem_1fr]">
            <Card title="Aylar">
              <ul className="divide-y divide-hairline text-sm">
                {r.aylar.map((m) => (
                  <li key={m.ay}>
                    <button
                      type="button"
                      onClick={() => setSecili(m.ay)}
                      className={`w-full px-1 py-2.5 text-left ${(secili ?? r.aylar[0]!.ay) === m.ay ? "font-semibold text-accent" : ""}`}
                    >
                      <div className="capitalize">{ayAdi(m.ay)}</div>
                      <div className="text-xs font-normal text-ink-2">
                        {m.toplamlar.filter((t) => t.durum === "ODENECEK").map((t) => para(t.tutar, t.para_birimi)).join(" + ") || "Ödenecek yok"}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </Card>
            <AyDetayi key={secili ?? r.aylar[0]!.ay} ay={secili ?? r.aylar[0]!.ay} muhasebe={muhasebe} />
          </div>
        )
      }
    </Async>
  );
}

function AyDetayi({ ay, muhasebe }: { ay: string; muhasebe: boolean }) {
  const state = useApi<Run>(`payouts/runs/${ay}`);
  const a = useAction();
  const indir = (tur: "KALEMLER" | "TOPLU_ODEME", format: "csv" | "xlsx") =>
    a.run(() => download(`payouts/runs/${ay}/export?tur=${tur}&format=${format}`, `hakedis-${ay}.${format}`));
  return (
    <Async state={state}>
      {(d) => (
        <div>
          <Toplamlar toplamlar={d.run.toplamlar} />
          <Card
            title={`${ayAdi(ay)} · 1 USD = ${d.run.kur_eur.toLocaleString("tr-TR")} EUR = ${d.run.kur_try.toLocaleString("tr-TR")} TRY`}
            bilgi={
              <>
                <p>Kesinleşen ay değişmez; tutarlar başlıktaki kurlarla çevrildi. Satıra tıklayınca kişinin kalemleri açılır.</p>
                {muhasebe && (
                  <p>
                    Toplu ödeme listesinde yalnızca ödenecek serbest uzman ve pazarlamacılar vardır; bordroya gidenler ve bekletilenler girmez. Her indirme
                    denetim kaydına yazılır.
                  </p>
                )}
              </>
            }
            action={
              muhasebe && (
                <div className="flex flex-wrap gap-2">
                  <Button onClick={() => void indir("KALEMLER", "xlsx")} disabled={a.busy}>
                    <FileSpreadsheet size={15} /> Kalemler (Excel)
                  </Button>
                  <Button onClick={() => void indir("KALEMLER", "csv")} disabled={a.busy}>
                    <Download size={15} /> CSV
                  </Button>
                  <Button variant="primary" onClick={() => void indir("TOPLU_ODEME", "csv")} disabled={a.busy}>
                    <Download size={15} /> Toplu ödeme listesi
                  </Button>
                </div>
              )
            }
          >
            <div className="mb-3 text-xs text-ink-2">
              {d.run.kesinlestiren.ad_soyad} kesinleştirdi · {zamanDamgasi(d.run.zaman)}
            </div>
            <Feedback a={a} />
            <HakedisTablosu hakedisler={d.hakedisler} />
          </Card>
        </div>
      )}
    </Async>
  );
}

function Profiller({ muhasebe, benim }: { muhasebe: boolean; benim: string }) {
  const state = useApi<Profiles>("payment-profiles");
  const [duzenlenen, setDuzenlenen] = useState<string | null>(null);
  // Belge sütununun açıklaması: ülkeye göre seçilebilen belgeler (Türkiye: … ya da …; Almanya: …).
  const belgeler = (Object.keys(ULKE) as Ulke[]).map((u) => `${ULKE[u]}: ${ULKE_BELGELERI[u].map((b) => BELGE[b]).join(" ya da ")}`).join("; ");
  return (
    <Async state={state}>
      {(d) => (
        <Card>
          <Table
            stack
            head={[
              "Kişi",
              "Tür",
              "Ülke",
              "Para birimi",
              <span className="inline-flex items-center gap-1">
                Saatlik ücret
                <Bilgi etiket="Saatlik ücret hakkında bilgi">
                  Yalnızca serbest uzmanda: onaylanan beyan saatine uygulanır, sabit ücretli kartların saati ayrıca ödenmez. Pazarlamacı saatle değil
                  komisyonla çalışır.
                </Bilgi>
              </span>,
              <span className="inline-flex items-center gap-1">
                Belge
                <Bilgi etiket="Belge hakkında bilgi">
                  Ülkeye göre seçilir. {belgeler}. Belge türü seçilmemiş serbest uzman ya da pazarlamacının hakedişi bekletilir.
                </Bilgi>
              </span>,
              "Vergi kaydı",
              "",
            ]}
          >
            {d.kisiler.map((k) => {
              const p = k.profil;
              // Serbest uzman ve pazarlamacı fatura keser (belge türü, vergi kaydı); saatlik ücret yalnızca serbest uzmanda.
              const serbest = k.calisma_turu !== "TAM_ZAMANLI";
              return (
                <Fragment key={k.calisan.employee_id}>
                  <tr>
                    <Td className="font-medium">
                      {k.calisan.ad_soyad ?? k.crm_personel_id} <span className="text-xs font-normal text-ink-2">{k.calisan.sehir}</span>
                      {!k.aktif && <Badge tone="neutral">Ayrıldı</Badge>}
                    </Td>
                    <Td label="Tür">{CALISMA_TURU[k.calisma_turu]}</Td>
                    <Td label="Ülke">{p ? ULKE[p.ulke] : "—"}</Td>
                    <Td label="Para birimi">{p?.para_birimi ?? "—"}</Td>
                    <Td label="Saatlik ücret" className="tabular-nums">{p?.saatlik_ucret ? para(p.saatlik_ucret, p.para_birimi) : "—"}</Td>
                    <Td label="Belge">{p?.belge_turu ? BELGE[p.belge_turu] : serbest ? "—" : "Bordro"}</Td>
                    <Td label="Vergi kaydı">
                      {!serbest ? (
                        <span className="text-ink-2">Bordro</span>
                      ) : p?.vergi_kaydi ? (
                        <Badge tone="good">Doğrulandı · {tarihKisa(p.vergi_kaydi.tarih)}</Badge>
                      ) : (
                        <Badge tone="warning">Doğrulanmadı: ödeme çıkmaz</Badge>
                      )}
                    </Td>
                    <Td>
                      {muhasebe && k.calisan.employee_id !== benim && (
                        <Button variant="ghost" onClick={() => setDuzenlenen(duzenlenen === k.calisan.employee_id ? null : k.calisan.employee_id)}>
                          <Pencil size={14} /> Düzenle
                        </Button>
                      )}
                    </Td>
                  </tr>
                  {duzenlenen === k.calisan.employee_id && (
                    <tr>
                      <td colSpan={8} className="bg-ink/3 px-4 py-4">
                        <ProfilFormu
                          id={k.calisan.employee_id}
                          serbest={serbest}
                          saatlik={k.calisma_turu === "SERBEST"}
                          profil={p}
                          onDone={() => {
                            setDuzenlenen(null);
                            state.reload();
                          }}
                        />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </Table>
        </Card>
      )}
    </Async>
  );
}

function ProfilFormu({ id, serbest, saatlik, profil, onDone }: { id: string; serbest: boolean; saatlik: boolean; profil: PaymentProfile | null; onDone: () => void }) {
  const [f, setF] = useState({
    ulke: profil?.ulke ?? ("TR" as Ulke),
    para_birimi: profil?.para_birimi ?? "USD",
    saatlik_ucret: profil?.saatlik_ucret ? String(profil.saatlik_ucret).replace(".", ",") : "",
    belge_turu: profil?.belge_turu ?? "",
    vergi: profil?.vergi_kaydi !== null && profil !== null,
  });
  const a = useAction();
  const belgeler = ULKE_BELGELERI[f.ulke];
  const kaydet = async (e: FormEvent) => {
    e.preventDefault();
    const ucret = f.saatlik_ucret.trim() ? Number(f.saatlik_ucret.replace(",", ".")) : null;
    const ok = await a.run(
      () =>
        send("PUT", `payment-profiles/${id}`, {
          ulke: f.ulke,
          para_birimi: f.para_birimi,
          saatlik_ucret: saatlik ? ucret : null,
          belge_turu: serbest && f.belge_turu ? f.belge_turu : null,
          vergi_kaydi_dogrulandi: serbest && f.vergi,
        }),
      "Ödeme profili kaydedildi",
    );
    if (ok) onDone();
  };
  return (
    <form onSubmit={kaydet} className="grid items-end gap-3 md:grid-cols-3 xl:grid-cols-6">
      <Field label="Ülke">
        <Select
          value={f.ulke}
          onChange={(v) => setF({ ...f, ulke: v as Ulke, belge_turu: "" })}
          options={(Object.keys(ULKE) as Ulke[]).map((u) => ({ value: u, label: ULKE[u] }))}
        />
      </Field>
      <Field label="Ödeme para birimi">
        <Select value={f.para_birimi} onChange={(v) => setF({ ...f, para_birimi: v as typeof f.para_birimi })} options={["USD", "EUR", "TRY"].map((p) => ({ value: p, label: p }))} />
      </Field>
      {serbest && (
        <>
          {saatlik && (
            <Field label={`Saatlik ücret (${f.para_birimi})`}>
              <Input inputMode="decimal" placeholder="Ör. 40" value={f.saatlik_ucret} onChange={(e) => setF({ ...f, saatlik_ucret: e.target.value })} />
            </Field>
          )}
          <Field label="Belge türü">
            <Select value={f.belge_turu} onChange={(v) => setF({ ...f, belge_turu: v as typeof f.belge_turu })} placeholder="Seç" options={belgeler.map((b) => ({ value: b, label: BELGE[b] }))} />
          </Field>
          <label className="flex items-center gap-2 pb-2 text-sm">
            <input type="checkbox" checked={f.vergi} onChange={(e) => setF({ ...f, vergi: e.target.checked })} /> Vergi kaydı doğrulandı
          </label>
        </>
      )}
      <div className="flex items-center gap-3 pb-0.5">
        <Button type="submit" variant="primary" disabled={a.busy}>
          Kaydet
        </Button>
        <Feedback a={a} />
      </div>
    </form>
  );
}

// ───────────── Hakedişim (kişi) ─────────────

export function HakedisimPage() {
  const state = useApi<Mine>("me/payouts");
  const [acik, setAcik] = useState<string | null>(hashParam("ay"));
  return (
    <>
      <PageHeader
        title="Hakedişim"
        description="Ödeme profilin, henüz hakedişe girmemiş kalemlerin ve kesinleşen aylık hakedişlerin. Ay bitince muhasebe hakedişi kesinleştirir; serbest uzman ya da pazarlamacıysan belgeni (fatura, makbuz) kesinleşen tutarla düzenlersin."
        bilgi="Ay sonunda o güne kadar ödenmemiş bütün kalemlerin hakedişe girer; her kalem bir kez ödenir. Serbest uzman ya da pazarlamacıysan hakedişin kesinleşince bildirim alırsın; bekletilirse nedeni bildirimde yazar."
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(d) => {
          const serbest = d.calisma_turu !== "TAM_ZAMANLI";
          const pazarlamaci = d.calisma_turu === "PAZARLAMACI";
          const p = d.profil;
          return (
            <>
              {serbest && !p?.vergi_kaydi && (
                <div className="mb-4">
                  <Notice tone="critical">
                    {p ? "Vergi kaydın (mükellefiyet) henüz muhasebece doğrulanmadı" : "Ödeme profilin henüz tanımlanmadı"}: doğrulanana kadar ödeme çıkmaz, kalemlerin sonraki aya devreder. Muhasebeyle görüş.
                  </Notice>
                </div>
              )}
              <div className="mb-6 grid gap-4 sm:grid-cols-3">
                <Stat
                  label="Ödeme"
                  value={p ? `${ULKE[p.ulke]} · ${p.para_birimi}` : "—"}
                  hint={serbest ? (p?.belge_turu ? BELGE[p.belge_turu] : "Belge türü yok") : "Bordro (performans primi)"}
                  bilgi="Ödeme profilini yalnızca muhasebe düzenler; bir değişiklik için muhasebeyle görüş. Başka para birimindeki kalemler ay sonunda ayın kuruyla bu para birimine çevrilir."
                />
                {pazarlamaci ? (
                  <Stat
                    label="Komisyon"
                    value="Tahsilatın yüzdesi"
                    hint="Oranlar Satabileceğim işler'de; para gelmeden komisyon doğmaz"
                    bilgi="Oran, satış onaylanırken katalogdaki orandan sabitlenir; katalog sonradan değişse de o satışta aynı kalır. Muhasebe her tahsilatı girdiğinde komisyonun tahsil gününe kalem olarak yazılır. Satış ilanından gelen satışta ilan primi ilk tahsilatla hakedişe girer."
                  />
                ) : (
                  <Stat
                    label="Saatlik ücret"
                    value={serbest && p?.saatlik_ucret ? para(p.saatlik_ucret, p.para_birimi) : "—"}
                    hint={serbest ? "Onaylanan beyan saatine uygulanır" : "Tam zamanlı: maaş bordrodan"}
                    bilgi={
                      serbest
                        ? "Sabit ücretli kartlarda saat ayrıca ödenmez; kartın ücreti teslimin onaylanınca hakedişine girer. Saatlik ücretin tanımlı değilken onaylı saatin varsa o ayki hakedişin bekletilir."
                        : undefined
                    }
                  />
                )}
                <Stat
                  label="Henüz hakedişe girmedi"
                  value={d.bekleyen.toplamlar.map((t) => para(t.tutar, t.para_birimi)).join(" + ") || "—"}
                  hint={`${d.bekleyen.kalemler.length} kalem; ay sonunda kesinleşir`}
                  bilgi="Bugüne kadar kazanılıp henüz ödenmemiş kalemlerinin, kendi para birimleriyle toplamı. Bekletilen bir aydan devreden kalemler de burada; İK bir kupayı gizlerse o kupa düşer."
                />
              </div>
              <div className="space-y-6">
                <Card
                  title="Bekleyen kalemler"
                  bilgi="Kalem kazanıldığı güne yazılır: beyan saatleri ve teslimler onaylandığı gün, komisyon tahsilat günü. Kart ve kupa kalemleri, gün herkes için kapanıp Başarı Puanı kesinleşince eklenir."
                >
                  {d.bekleyen.kalemler.length === 0 ? <Empty title="Bekleyen kalem yok" /> : <Kalemler kalemler={d.bekleyen.kalemler} />}
                </Card>
                <Card
                  title="Kesinleşen hakedişler"
                  bilgi={
                    <>
                      <p>Kesinleşen hakediş değişmez.</p>
                      <p>
                        Ödenecek: belgeni bu tutarla düzenlersin. Bordroya: maaşınla bordrodan ödenir. Bekletildi: nedeni rozette yazar; eksik tamamlanınca
                        kalemlerin sonraki ayın hakedişine girer.
                      </p>
                    </>
                  }
                >
                  {d.hakedisler.length === 0 ? (
                    <Empty title="Henüz kesinleşen hakediş yok" />
                  ) : (
                    <ul className="divide-y divide-hairline">
                      {d.hakedisler.map((h) => (
                        <li key={`${h.ay}-${h.calisma_turu}`} className="py-3">
                          <button type="button" className="flex w-full items-center justify-between gap-3 text-left" onClick={() => setAcik(acik === `${h.ay}-${h.calisma_turu}` ? null : `${h.ay}-${h.calisma_turu}`)}>
                            <span className="flex items-center gap-2 font-medium capitalize">
                              {acik === `${h.ay}-${h.calisma_turu}` ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                              {ayAdi(h.ay)} <DurumRozeti h={h} />
                            </span>
                            <span className="font-semibold tabular-nums">{para(h.toplam, h.para_birimi)}</span>
                          </button>
                          {acik === `${h.ay}-${h.calisma_turu}` && (
                            <div className="mt-3">
                              <div className="mb-2 text-xs text-ink-2">
                                Kur: 1 USD = {h.kur_eur.toLocaleString("tr-TR")} EUR = {h.kur_try.toLocaleString("tr-TR")} TRY
                                {h.durum === "ODENECEK" && h.belge_turu && ` · ${BELGE[h.belge_turu]} bu tutarla düzenlenir`}
                              </div>
                              <Kalemler kalemler={h.kalemler} odeme={h.para_birimi} />
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              </div>
            </>
          );
        }}
      </Async>
    </>
  );
}
