import type {
  CustomersResponse,
  ListingsResponse,
  MarketingListing,
  MarketersResponse,
  MarketingCustomer,
  MarketingSale,
  MyCustomersResponse,
  MyOfferingsResponse,
  MySalesResponse,
  SalesOffering,
  SalesOfferingsResponse,
  SalesResponse,
} from "@gtts/api";
import { MUSTERI_KORUMA_GUN, PARA_BIRIMLERI } from "@gtts/api";
import type { z } from "zod";
import { Pencil, Trash2 } from "lucide-react";
import { Fragment, useState, type FormEvent } from "react";
import { send, useApi, type Loaded } from "../api";
import {
  Async,
  Badge,
  Bilgi,
  Button,
  Card,
  ChipToggle,
  Empty,
  Field,
  Input,
  Notice,
  PageHeader,
  RefreshButton,
  Segmented,
  Select,
  Table,
  Tabs,
  Td,
  Textarea,
  type Tone,
} from "../components/ui";
import { Feedback, useAction } from "../components/action";
import { tarihKisa } from "../format";
import { hashParam } from "../nav";
import { bugun } from "../format";
import { can, type Yetkim } from "../manage";
import { para } from "./is";

/**
 * Dış pazarlamacı (kullanıcı kararı, 9 Aralık 2026). Pazarlamacı şirket dışından satış getirir, tahsilatın yüzdesi kadar
 * komisyon alır. Pazarlamacının alanı (Satabileceğim işler) ve PAZARLAMA yetkisinin ekranı (Yönetim → Pazarlama).
 */

type Katalog = z.infer<typeof SalesOfferingsResponse>;
type Pazarlamacilar = z.infer<typeof MarketersResponse>;
type Islerim = z.infer<typeof MyOfferingsResponse>;
type Musterilerim = z.infer<typeof MyCustomersResponse>;
type Satislarim = z.infer<typeof MySalesResponse>;
type Satislar = z.infer<typeof SalesResponse>;
type Musteriler = z.infer<typeof CustomersResponse>;
type Ilanlar = z.infer<typeof ListingsResponse>;

const SATIS_DURUMU: Record<MarketingSale["durum"], { ad: string; tone: Tone }> = {
  BEKLIYOR: { ad: "Onay bekliyor", tone: "warning" },
  ONAYLANDI: { ad: "Onaylandı", tone: "good" },
  REDDEDILDI: { ad: "Reddedildi", tone: "critical" },
  IPTAL: { ad: "İptal", tone: "neutral" },
};
const IS_DURUMU = { ACIK: "İş sürüyor", TAMAMLANDI: "İş tamamlandı", IPTAL: "İş iptal edildi" } as const;
const tarih = (iso: string) => new Date(iso).toLocaleDateString("tr-TR", { day: "numeric", month: "short", year: "numeric" });
const PARA_SECENEK = PARA_BIRIMLERI.map((p) => ({ value: p, label: p }));

function KorumaRozeti({ m }: { m: Pick<MarketingCustomer, "korunuyor" | "koruma_bitis"> }) {
  return m.korunuyor ? <Badge tone="good">{tarih(m.koruma_bitis)} tarihine kadar</Badge> : <Badge tone="neutral">Koruma bitti</Badge>;
}

/** Müşteri tablolarındaki "Satış" sütununun başlığı: yalnızca onaylanmış satışlar sayılır. */
function SatisBasligi() {
  return (
    <span className="inline-flex items-center gap-1">
      Satış <Bilgi etiket="Satış sayısı hakkında bilgi">Onaylanmış satışların sayısı; onay bekleyen, reddedilen ve iptal edilen satışlar sayılmaz.</Bilgi>
    </span>
  );
}

/** Komisyon oranı Türkçe yazımla: %12,5. */
export const oranMetni = (n: number) => `%${n.toLocaleString("tr-TR", { maximumFractionDigits: 2 })}`;
const sayi = (v: string) => Number(v.replace(",", "."));

// ───────────── Pazarlamacı: Satabileceğim işler ─────────────

export function SatisIslerimPage() {
  const state = useApi<Islerim>("marketing/me/offerings");
  return (
    <>
      <PageHeader
        title="Satabileceğim işler"
        description="Şirketin sana açtığı işler ve komisyon oranların. Komisyon müşterinin ödediği tutarın yüzdesidir: tahsilat yapıldıkça doğar ve aylık hakedişine girer; para gelmeden komisyon doğmaz."
        bilgi={
          <>
            <p>
              Burada yalnızca seninle eşlenmiş ve satışta olan işler görünür. Yönetici bir işi satıştan kaldırırsa iş listenden düşer ve o işe yeni satış
              bildiremezsin. Yeni bir işle eşlendiğinde bildirim alırsın.
            </p>
            <p>Oran, satış onaylandığı anda satışa kilitlenir: sonradan değişse de onaylanmış satışının oranı değişmez.</p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(d) =>
          d.isler.length === 0 ? (
            <Card>
              <Empty title="Henüz sana açılmış iş yok">Pazarlama yöneticin seni bir işle eşleyince burada görünür ve bildirim alırsın.</Empty>
            </Card>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {d.isler.map((i) => (
                <Card key={i.id}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-semibold">{i.ad}</div>
                      <div className="mt-0.5 text-xs text-ink-2">
                        {i.birim ? `İşi yapan: ${i.birim}` : "İşi yapan birim belirlenmedi"} · {tarihKisa(i.eslesme.slice(0, 10))} tarihinden beri
                      </div>
                    </div>
                    <Badge tone="good">{oranMetni(i.komisyon_orani)} komisyon</Badge>
                  </div>
                  {i.aciklama && <p className="mt-3 text-sm whitespace-pre-line text-ink-2">{i.aciklama}</p>}
                </Card>
              ))}
            </div>
          )
        }
      </Async>
    </>
  );
}

// ───────────── Pazarlamacı: Müşterilerim ─────────────

export function MusterilerimPage() {
  const state = useApi<Musterilerim>("marketing/me/customers");
  const [duzenlenen, setDuzenlenen] = useState<string | null>(null);
  return (
    <>
      <PageHeader
        title="Müşterilerim"
        description={`Müşteriyi ilk kaydeden pazarlamacı ${MUSTERI_KORUMA_GUN} gün korunur: bu sürede başka pazarlamacı aynı müşteriyi (ünvan, vergi numarası ya da alan adıyla) kaydedemez. Onaylanan her satış korumayı onaydan itibaren ${MUSTERI_KORUMA_GUN} gün uzatır.`}
        bilgi={
          <>
            <p>
              Ünvan karşılaştırılırken büyük-küçük harf, Türkçe harfler, noktalama ve “Ltd. Şti.” gibi şirket ekleri fark yaratmaz: “ABC Yazılım Ltd. Şti.” ile
              “abc yazilim” aynı müşteridir.
            </p>
            <p>
              Başka bir pazarlamacının korumasındaki müşteri kaydedilmez; kimin müşterisi olduğu söylenmez. Ünvan, vergi numarası ve alan adı kayıttan sonra
              değişmez; yalnızca yetkili, iletişim ve notlar düzenlenir.
            </p>
            <p>
              Koruma bitince müşteri listende kalır ve satış bildirebilirsin; ama bu arada başka bir pazarlamacı onu kaydederse, onun koruması sürdükçe
              bildiremezsin.
            </p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Card className="mb-6" title="Müşteri kaydet">
        <MusteriFormu onDone={state.reload} />
      </Card>
      <Async state={state}>
        {(d) => (
          <Card>
            {d.musteriler.length === 0 ? (
              <Empty title="Henüz müşteri kaydetmedin">Görüştüğün firmayı yukarıdan kaydet; koruma kayıt anında başlar.</Empty>
            ) : (
              <Table stack head={["Müşteri", "Yetkili ve iletişim", "Koruma", <SatisBasligi />, ""]}>
                {d.musteriler.map((m) => (
                  <Fragment key={m.id}>
                    <tr>
                      <Td className="font-medium">
                        {m.unvan}
                        <div className="text-xs font-normal text-ink-2">{[m.vergi_no && `VKN ${m.vergi_no}`, m.alan_adi].filter(Boolean).join(" · ")}</div>
                      </Td>
                      <Td label="Yetkili ve iletişim">
                        {[m.yetkili, m.iletisim].filter(Boolean).join(" · ") || <span className="text-ink-2">—</span>}
                        {m.notlar && <div className="line-clamp-2 max-w-sm text-xs text-ink-2">{m.notlar}</div>}
                      </Td>
                      <Td label="Koruma"><KorumaRozeti m={m} /></Td>
                      <Td label="Satış" className="tabular-nums">{m.satis_sayisi}</Td>
                      <Td className="w-8">
                        <button type="button" aria-label={`${m.unvan} düzenle`} className="text-ink-2 hover:text-ink" onClick={() => setDuzenlenen(duzenlenen === m.id ? null : m.id)}>
                          <Pencil size={14} />
                        </button>
                      </Td>
                    </tr>
                    {duzenlenen === m.id && (
                      <tr>
                        <td colSpan={5} className="bg-ink/3 px-4 py-4">
                          <MusteriFormu
                            m={m}
                            onDone={() => {
                              setDuzenlenen(null);
                              state.reload();
                            }}
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </Table>
            )}
          </Card>
        )}
      </Async>
    </>
  );
}

/** Yeni müşteri (m yoksa) ya da iletişim bilgilerinin düzenlenmesi (ünvan, vergi no ve alan adı korumanın dayanağıdır, değişmez). */
function MusteriFormu({ m, onDone }: { m?: MarketingCustomer; onDone: () => void }) {
  const bos = { unvan: "", vergi_no: "", alan_adi: "", yetkili: "", iletisim: "", notlar: "" };
  const [f, setF] = useState(m ? { ...bos, yetkili: m.yetkili, iletisim: m.iletisim, notlar: m.notlar } : bos);
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const a = useAction();
  const kaydet = async (e: FormEvent) => {
    e.preventDefault();
    if (m) {
      if (await a.run(() => send("PATCH", `marketing/me/customers/${m.id}`, { yetkili: f.yetkili, iletisim: f.iletisim, notlar: f.notlar }))) onDone();
      return;
    }
    const ok = await a.run(
      () => send("POST", "marketing/me/customers", { ...f, vergi_no: f.vergi_no || null, alan_adi: f.alan_adi || null }),
      `Müşteri kaydedildi; ${MUSTERI_KORUMA_GUN} günlük koruma başladı`,
    );
    if (ok) {
      setF(bos);
      onDone();
    }
  };
  return (
    <form onSubmit={kaydet} className="space-y-4">
      {!m && (
        <div className="grid gap-3 md:grid-cols-3">
          <Field label="Ünvan">
            <Input required minLength={2} maxLength={200} placeholder="Ör. ABC Yazılım Ltd. Şti." value={f.unvan} onChange={(e) => set({ unvan: e.target.value })} />
          </Field>
          <Field label="Vergi numarası" hint="İsteğe bağlı; korumayı güçlendirir.">
            <Input maxLength={30} value={f.vergi_no} onChange={(e) => set({ vergi_no: e.target.value })} />
          </Field>
          <Field label="Web sitesi ya da alan adı" hint="İsteğe bağlı.">
            <Input maxLength={200} placeholder="ornek.com.tr" value={f.alan_adi} onChange={(e) => set({ alan_adi: e.target.value })} />
          </Field>
        </div>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="Yetkili">
          <Input maxLength={120} value={f.yetkili} onChange={(e) => set({ yetkili: e.target.value })} />
        </Field>
        <Field label="İletişim" hint="Telefon ya da e-posta.">
          <Input maxLength={200} value={f.iletisim} onChange={(e) => set({ iletisim: e.target.value })} />
        </Field>
      </div>
      <Field label="Notlar">
        <Textarea rows={2} maxLength={2000} value={f.notlar} onChange={(e) => set({ notlar: e.target.value })} />
      </Field>
      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={a.busy}>
          {m ? "Kaydet" : "Müşteriyi kaydet"}
        </Button>
        <Feedback a={a} />
      </div>
    </form>
  );
}

// ───────────── Pazarlamacı: Satışlarım ─────────────

export function SatislarimPage() {
  const state = useApi<Satislarim>("marketing/me/sales");
  return (
    <>
      <PageHeader
        title="Satışlarım"
        description="Kendi müşterine, satabileceğin bir iş için satış bildir. Pazarlama yöneticisi onaylayınca komisyon oranı satışa kilitlenir ve iş, yapacak ekibe bağlanır; işin durumunu buradan izlersin. Komisyon müşteri ödedikçe doğar."
        bilgi={
          <>
            <p>
              Onay bekleyen satışı geri çekebilirsin; karar verilen satış geri çekilmez. Satış onaylanınca müşterinin koruması onay anından itibaren{" "}
              {MUSTERI_KORUMA_GUN} gün uzar.
            </p>
            <p>
              Muhasebe her tahsilatı girdiğinde komisyonun tahsilat × kilitli oran olarak hesaplanır ve sana bildirim gelir. Komisyon, tahsil tarihinin
              ayının hakedişine girer; o ay kesinleşmişse bir sonraki aya geçer.
            </p>
            <p>Onaylanmış satışı pazarlama yöneticisi gerekçe yazarak iptal edebilir; tahsilatı olan satış iptal edilmez.</p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Card className="mb-6" title="Satış bildir">
        <SatisFormu onDone={state.reload} />
      </Card>
      <Async state={state}>
        {(d) => (
          <Card>
            {d.satislar.length === 0 ? (
              <Empty title="Henüz satış bildirmedin" />
            ) : (
              <Table stack head={["Müşteri ve iş", "Bedel", "Komisyon", "Tahsilat", "Durum", "İşi yapan", ""]}>
                {d.satislar.map((s) => (
                  <tr key={s.id}>
                    <Td className="font-medium">
                      {s.musteri.unvan}
                      <div className="text-xs font-normal text-ink-2">
                        {s.is.ad} · {tarih(s.zaman)}
                        {s.ilan && ` · ilan: ${s.ilan.baslik}`}
                      </div>
                    </Td>
                    <Td label="Bedel" className="tabular-nums">{para(s.tutar, s.para_birimi)}</Td>
                    <Td label="Komisyon" className="tabular-nums">
                      {oranMetni(s.komisyon_orani)}
                      {s.durum === "BEKLIYOR" && <div className="text-xs text-ink-2">onayda kilitlenir</div>}
                    </Td>
                    <Td label="Tahsilat" className="tabular-nums">
                      {s.tahsil_edilen > 0 ? (
                        <>
                          {para(s.tahsil_edilen, s.para_birimi)}
                          <div className="text-xs text-good-ink">Komisyon {para(s.komisyon, s.para_birimi)}</div>
                        </>
                      ) : (
                        <span className="text-ink-2">—</span>
                      )}
                    </Td>
                    <Td label="Durum">
                      <Badge tone={SATIS_DURUMU[s.durum].tone}>{SATIS_DURUMU[s.durum].ad}</Badge>
                      {s.karar_notu && <div className="mt-1 max-w-xs text-xs text-ink-2">{s.karar_notu}</div>}
                    </Td>
                    <Td label="İşi yapan">
                      {s.birim ?? <span className="text-ink-2">—</span>}
                      {s.is_durumu && <div className="text-xs text-ink-2">{IS_DURUMU[s.is_durumu]}</div>}
                      {s.durum === "ONAYLANDI" && !s.is_durumu && <div className="text-xs text-ink-2">Ekip planlıyor</div>}
                    </Td>
                    <Td className="whitespace-nowrap">{s.durum === "BEKLIYOR" && <GeriCek id={s.id} onDone={state.reload} />}</Td>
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

function GeriCek({ id, onDone }: { id: string; onDone: () => void }) {
  const a = useAction();
  return (
    <>
      <Button disabled={a.busy} onClick={() => void a.run(() => send("POST", `marketing/me/sales/${id}/withdraw`)).then((ok) => ok && onDone())}>
        Geri çek
      </Button>
      {a.error && <div className="mt-1 text-xs text-critical-ink">{a.error}</div>}
    </>
  );
}

function SatisFormu({ onDone }: { onDone: () => void }) {
  const musteriler = useApi<Musterilerim>("marketing/me/customers");
  const isler = useApi<Islerim>("marketing/me/offerings");
  const ilanlar = useApi<Ilanlar>("marketing/me/listings");
  const benimIlanlar = (ilanlar.data?.ilanlar ?? []).filter((l) => l.benim && l.durum === "ALINDI");
  const bos = { musteri_id: "", is_id: "", tutar: "", para_birimi: "TRY", aciklama: "", ilan_id: "" };
  const [f, setF] = useState(bos);
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const a = useAction();
  const kaydet = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await a.run(
      () =>
        send("POST", "marketing/me/sales", {
          musteri_id: f.musteri_id,
          is_id: f.is_id,
          tutar: sayi(f.tutar),
          para_birimi: f.para_birimi,
          aciklama: f.aciklama,
          ilan_id: f.ilan_id || null,
        }),
      "Satış bildirildi; pazarlama yöneticisinin onayını bekliyor",
    );
    if (ok) {
      setF(bos);
      onDone();
      musteriler.reload();
      ilanlar.reload();
    }
  };
  const m = musteriler.data?.musteriler ?? [];
  const i = isler.data?.isler ?? [];
  if (musteriler.data && !m.length) return <Notice tone="info">Satış bildirmek için önce Müşterilerim'den müşterini kaydet.</Notice>;
  if (isler.data && !i.length) return <Notice tone="info">Henüz satabileceğin iş yok: pazarlama yöneticin seni bir işle eşleyince bildirebilirsin.</Notice>;
  const secIlan = (v: string) => {
    const l = benimIlanlar.find((x) => x.id === v);
    set({ ilan_id: v, ...(l?.musteri_id ? { musteri_id: l.musteri_id } : {}), ...(l?.is ? { is_id: l.is.id } : {}) });
  };
  return (
    <form onSubmit={kaydet} className="space-y-4">
      {benimIlanlar.length > 0 && (
        <div className="max-w-md">
          <Field label="Üstlendiğin ilan (isteğe bağlı)" hint="Seçersen müşteri ve iş ilandan gelir; ilan primi ilk tahsilatla hakedişine girer.">
            <Select value={f.ilan_id} onChange={secIlan} placeholder="İlansız satış" options={benimIlanlar.map((l) => ({ value: l.id, label: l.baslik }))} />
          </Field>
        </div>
      )}
      <div className="grid gap-3 md:grid-cols-[1fr_1fr_14rem]">
        <Field label="Müşteri">
          <Select value={f.musteri_id} onChange={(v) => set({ musteri_id: v })} placeholder="Seç" options={m.map((x) => ({ value: x.id, label: x.korunuyor ? x.unvan : `${x.unvan} (koruma bitti)` }))} />
        </Field>
        <Field label="İş">
          <Select value={f.is_id} onChange={(v) => set({ is_id: v })} placeholder="Seç" options={i.map((x) => ({ value: x.id, label: `${x.ad} · ${oranMetni(x.komisyon_orani)}` }))} />
        </Field>
        <Field label="Anlaşılan bedel">
          <div className="flex gap-1.5">
            <Input required inputMode="decimal" placeholder="Ör. 120000" value={f.tutar} onChange={(e) => set({ tutar: e.target.value })} />
            <div className="w-24 shrink-0">
              <Select value={f.para_birimi} onChange={(v) => set({ para_birimi: v })} options={PARA_SECENEK} />
            </div>
          </div>
        </Field>
      </div>
      <Field label="Açıklama" hint="Kapsam, teslim beklentisi, ödeme planı.">
        <Textarea rows={2} maxLength={2000} value={f.aciklama} onChange={(e) => set({ aciklama: e.target.value })} />
      </Field>
      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={a.busy || !f.musteri_id || !f.is_id || !(sayi(f.tutar) > 0)}>
          Satışı bildir
        </Button>
        <Feedback a={a} />
      </div>
    </form>
  );
}

// ───────────── Yönetim → Pazarlama (PAZARLAMA yetkisi) ─────────────

type Sekme = "satislar" | "ilanlar" | "katalog" | "pazarlamacilar" | "musteriler";
const SEKMELER: Sekme[] = ["satislar", "ilanlar", "katalog", "pazarlamacilar", "musteriler"];

export function PazarlamaPage({ yetki }: { yetki: Yetkim }) {
  const yonetir = can(yetki, "PAZARLAMA");
  const muhasebe = can(yetki, "MUHASEBE");
  const ilk = hashParam("sekme") as Sekme | null;
  const [sekme, setSekme] = useState<Sekme>(yonetir && ilk && SEKMELER.includes(ilk) ? ilk : "satislar");
  const katalog = useApi<Katalog>(yonetir ? "marketing/offerings" : null);
  return (
    <>
      <PageHeader
        title="Pazarlama"
        description="Dış pazarlamacıların satabileceği işler ve komisyon oranları. Komisyon tahsilatın yüzdesidir; oran değişikliği yalnızca sonraki satışları etkiler. Pazarlamacıyı Personel → Yeni kişi'den çalışma türü Pazarlamacı seçerek ekle, sonra burada işlere eşle."
        bilgi={
          <>
            <p>
              Satışlar sekmesini pazarlama ve muhasebe yetkisi olanlar görür; ilan, katalog, pazarlamacı ve müşteri sekmeleri yalnızca pazarlama yetkisiyle
              açılır.
            </p>
            <p>
              Satışı pazarlama yetkisi olan onaylar ya da reddeder. Onaylanan satış işi yapacak birime bağlanır ve birim yöneticisine bildirim gider; yönetici
              Görevler'de kart açarken satışı seçerek işi planlar.
            </p>
            <p>Tahsilatı yalnızca muhasebe girer; komisyon her tahsilatla doğar.</p>
          </>
        }
      >
        <RefreshButton onClick={katalog.reload} loading={katalog.loading} />
      </PageHeader>
      <Tabs<Sekme>
        value={sekme}
        onChange={setSekme}
        tabs={[
          { value: "satislar", label: "Satışlar" },
          { value: "ilanlar", label: "İlanlar", hidden: !yonetir },
          { value: "katalog", label: "İş kataloğu", hidden: !yonetir },
          { value: "pazarlamacilar", label: "Pazarlamacılar", hidden: !yonetir },
          { value: "musteriler", label: "Müşteriler", hidden: !yonetir },
        ]}
      />
      {sekme === "satislar" && <SatislarSekmesi birimler={katalog.data?.birimler ?? []} yonetir={yonetir} muhasebe={muhasebe} />}
      {sekme === "ilanlar" && <IlanlarSekmesi isler={katalog.data?.isler ?? []} />}
      {sekme === "katalog" && <KatalogSekmesi state={katalog} />}
      {sekme === "pazarlamacilar" && <PazarlamacilarSekmesi katalog={katalog} />}
      {sekme === "musteriler" && <MusterilerSekmesi />}
    </>
  );
}

function KatalogSekmesi({ state }: { state: Loaded<Katalog> }) {
  const [duzenlenen, setDuzenlenen] = useState<string | null>(null);
  return (
    <Async state={state}>
      {(d) => (
        <div className="space-y-6">
          <Card
            title="Kataloğa iş ekle"
            bilgi={
              <>
                <p>Katalogda aynı adla iki iş olamaz; yalnızca büyük-küçük harfi farklı adlar da aynı sayılır.</p>
                <p>
                  Oran, satış onaylandığı anda satışa kilitlenir. Oranı değiştirirsen onaylanmış satışlar etkilenmez; onay bekleyen satış onay anındaki oranı
                  alır.
                </p>
                <p>Satıştan kaldırılan iş pazarlamacıların listesinden düşer ve ona yeni pazarlamacı eşlenmez; mevcut eşleşmeler kalır.</p>
              </>
            }
          >
            <IsFormu birimler={d.birimler} onDone={state.reload} />
          </Card>
          <Card>
            {d.isler.length === 0 ? (
              <Empty title="Katalog boş">Pazarlamacıların satabileceği ilk işi yukarıdan ekle.</Empty>
            ) : (
              <Table
                stack
                head={[
                  "İş",
                  "Komisyon",
                  <span className="inline-flex items-center gap-1">
                    İşi yapan birim{" "}
                    <Bilgi etiket="İşi yapan birim hakkında bilgi">
                      Satış onaylanırken başka bir birim seçilmezse iş bu birime bağlanır ve birimin yöneticisine bildirim gider.
                    </Bilgi>
                  </span>,
                  "Pazarlamacılar",
                  "Durum",
                  "",
                ]}
              >
                {d.isler.map((i) => (
                  <Fragment key={i.id}>
                    <tr>
                      <Td className="font-medium">
                        {i.ad}
                        {i.aciklama && <div className="line-clamp-2 max-w-md text-xs font-normal text-ink-2">{i.aciklama}</div>}
                      </Td>
                      <Td label="Komisyon" className="tabular-nums">{oranMetni(i.komisyon_orani)}</Td>
                      <Td label="İşi yapan birim">{i.birim?.ad ?? <span className="text-ink-2">—</span>}</Td>
                      <Td label="Pazarlamacılar">
                        {i.pazarlamacilar.length ? i.pazarlamacilar.map((p) => p.ad_soyad ?? "?").join(", ") : <span className="text-ink-2">Eşlenmedi</span>}
                      </Td>
                      <Td label="Durum">{i.aktif ? <Badge tone="good">Satışta</Badge> : <Badge tone="neutral">Pasif</Badge>}</Td>
                      <Td className="w-8">
                        <button type="button" aria-label={`${i.ad} düzenle`} className="text-ink-2 hover:text-ink" onClick={() => setDuzenlenen(duzenlenen === i.id ? null : i.id)}>
                          <Pencil size={14} />
                        </button>
                      </Td>
                    </tr>
                    {duzenlenen === i.id && (
                      <tr>
                        <td colSpan={6} className="bg-ink/3 px-4 py-4">
                          <IsFormu
                            is={i}
                            birimler={d.birimler}
                            onDone={() => {
                              setDuzenlenen(null);
                              state.reload();
                            }}
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </Table>
            )}
          </Card>
        </div>
      )}
    </Async>
  );
}

/** Yeni iş (is yoksa) ya da düzenleme; düzenlemede yalnızca değişen alanlar gönderilir. */
function IsFormu({ is, birimler, onDone }: { is?: SalesOffering; birimler: Katalog["birimler"]; onDone: () => void }) {
  const bos = { ad: "", aciklama: "", oran: "", birim_id: "", aktif: true };
  const ilk = is ? { ad: is.ad, aciklama: is.aciklama, oran: String(is.komisyon_orani).replace(".", ","), birim_id: is.birim?.id ?? "", aktif: is.aktif } : bos;
  const [f, setF] = useState(ilk);
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const a = useAction();
  const kaydet = async (e: FormEvent) => {
    e.preventDefault();
    const birim_id = f.birim_id || null;
    if (!is) {
      const ok = await a.run(
        () => send("POST", "marketing/offerings", { ad: f.ad, aciklama: f.aciklama, komisyon_orani: sayi(f.oran), birim_id }),
        "İş kataloğa eklendi; şimdi Pazarlamacılar sekmesinden eşleyebilirsin",
      );
      if (ok) {
        setF(bos);
        onDone();
      }
      return;
    }
    const govde: Record<string, unknown> = {};
    if (f.ad !== is.ad) govde.ad = f.ad;
    if (f.aciklama !== is.aciklama) govde.aciklama = f.aciklama;
    if (sayi(f.oran) !== is.komisyon_orani) govde.komisyon_orani = sayi(f.oran);
    if (birim_id !== (is.birim?.id ?? null)) govde.birim_id = birim_id;
    if (f.aktif !== is.aktif) govde.aktif = f.aktif;
    if (Object.keys(govde).length === 0) return onDone();
    if (await a.run(() => send("PATCH", `marketing/offerings/${is.id}`, govde))) onDone();
  };
  return (
    <form onSubmit={kaydet} className="space-y-4">
      <div className="grid gap-3 md:grid-cols-3">
        <Field label="İş adı">
          <Input required minLength={3} maxLength={120} placeholder="Ör. Kurumsal web sitesi" value={f.ad} onChange={(e) => set({ ad: e.target.value })} />
        </Field>
        <Field label="Komisyon (tahsilatın %)" hint="Ör. 10 ya da 12,5">
          <Input required inputMode="decimal" placeholder="10" value={f.oran} onChange={(e) => set({ oran: e.target.value })} />
        </Field>
        <Field label="İşi yapan birim" hint="Satış onaylanınca bu birime bağlanır.">
          <Select value={f.birim_id} onChange={(v) => set({ birim_id: v })} placeholder="Belirtilmedi" options={birimler.map((b) => ({ value: b.id, label: b.ad }))} />
        </Field>
      </div>
      <Field label="Tanıtım" hint="Pazarlamacı müşteriye anlatırken kullanır: kapsam, süre, fiyat aralığı.">
        <Textarea rows={3} maxLength={4000} value={f.aciklama} onChange={(e) => set({ aciklama: e.target.value })} />
      </Field>
      {is && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={f.aktif} onChange={(e) => set({ aktif: e.target.checked })} />
          Satışta (pasif iş pazarlamacıların listesinden düşer, yeni satış bildirilemez)
        </label>
      )}
      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={a.busy}>
          {is ? "Kaydet" : "Ekle"}
        </Button>
        <Feedback a={a} />
      </div>
    </form>
  );
}

function PazarlamacilarSekmesi({ katalog }: { katalog: Loaded<Katalog> }) {
  const state = useApi<Pazarlamacilar>("marketing/marketers");
  return (
    <Async state={state}>
      {(d) =>
        d.pazarlamacilar.length === 0 ? (
          <Card>
            <Empty title="Henüz pazarlamacı yok">Personel → Yeni kişi'den çalışma türü Pazarlamacı seçerek ekle; panele e-posta ve şifreyle girer.</Empty>
          </Card>
        ) : (
          <div className="space-y-4">
            {!katalog.data?.isler.some((i) => i.aktif) && <Notice tone="info">Katalogda satışta iş yok: önce İş kataloğu sekmesinden iş ekle.</Notice>}
            {d.pazarlamacilar.map((m) => (
              <Eslestirme key={m.calisan.employee_id} m={m} isler={katalog.data?.isler ?? []} onDone={() => (state.reload(), katalog.reload())} />
            ))}
          </div>
        )
      }
    </Async>
  );
}

function Eslestirme({ m, isler, onDone }: { m: Pazarlamacilar["pazarlamacilar"][number]; isler: SalesOffering[]; onDone: () => void }) {
  const mevcut = m.isler.map((i) => i.id);
  const [secili, setSecili] = useState<string[]>(mevcut);
  const a = useAction();
  // Satıştaki işler ve kişinin zaten eşlendiği pasif işler (pasif işe yeni eşleşme yapılmaz).
  const secenekler = isler.filter((i) => i.aktif || mevcut.includes(i.id)).map((i) => ({ value: i.id, label: i.aktif ? `${i.ad} · ${oranMetni(i.komisyon_orani)}` : `${i.ad} (pasif)` }));
  const degisti = [...secili].sort().join() !== [...mevcut].sort().join();
  const kaydet = () => void a.run(() => send("PUT", `marketing/marketers/${m.calisan.employee_id}/offerings`, { is_idleri: secili }), "Eşleşmeler kaydedildi").then((ok) => ok && onDone());
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="font-semibold">{m.calisan.ad_soyad ?? m.crm_personel_id}</div>
          <div className="text-xs text-ink-2">{[m.eposta, m.calisan.sehir].filter(Boolean).join(" · ")}</div>
        </div>
        <Badge tone={mevcut.length ? "info" : "neutral"}>{mevcut.length ? `${mevcut.length} iş` : "Eşlenmedi"}</Badge>
      </div>
      <div className="mt-4">{secenekler.length ? <ChipToggle options={secenekler} value={secili} onChange={setSecili} /> : <span className="text-sm text-ink-2">Satışta iş yok</span>}</div>
      <div className="mt-4 flex items-center gap-3">
        <Button variant="primary" disabled={!degisti || a.busy} onClick={kaydet}>
          Kaydet
        </Button>
        {degisti && <span className="text-xs text-ink-2">Yeni eklenen işler için pazarlamacıya bildirim gider.</span>}
        <Feedback a={a} />
      </div>
    </Card>
  );
}

function SatislarSekmesi({ birimler, yonetir, muhasebe }: { birimler: Katalog["birimler"]; yonetir: boolean; muhasebe: boolean }) {
  // Pazarlama yöneticisi önce onay bekleyenleri, muhasebe tahsilat girilecek onaylı satışları görür.
  const [filtre, setFiltre] = useState<"BEKLIYOR" | "ONAYLANDI" | "HEPSI">(yonetir ? "BEKLIYOR" : "ONAYLANDI");
  const state = useApi<Satislar>(filtre === "HEPSI" ? "marketing/sales" : `marketing/sales?durum=${filtre}`);
  return (
    <>
      <div className="mb-4">
        <Segmented
          value={filtre}
          onChange={setFiltre}
          options={[
            ...(yonetir ? [{ value: "BEKLIYOR" as const, label: "Onay bekleyenler" }] : []),
            { value: "ONAYLANDI", label: "Onaylı" },
            { value: "HEPSI", label: "Tümü" },
          ]}
        />
      </div>
      <Async state={state}>
        {(d) =>
          d.satislar.length === 0 ? (
            <Card>
              <Empty title={filtre === "BEKLIYOR" ? "Onay bekleyen satış yok" : filtre === "ONAYLANDI" ? "Onaylı satış yok" : "Henüz satış yok"} />
            </Card>
          ) : (
            <div className="space-y-4">
              {d.satislar.map((s) => (
                <SatisKarti key={s.id} s={s} birimler={birimler} yonetir={yonetir} muhasebe={muhasebe} onDone={state.reload} />
              ))}
            </div>
          )
        }
      </Async>
    </>
  );
}

function SatisKarti({ s, birimler, yonetir, muhasebe, onDone }: { s: MarketingSale; birimler: Katalog["birimler"]; yonetir: boolean; muhasebe: boolean; onDone: () => void }) {
  const [mod, setMod] = useState<null | "onay" | "red" | "iptal">(null);
  const [birim, setBirim] = useState("");
  const [not, setNot] = useState("");
  const a = useAction();
  const gonder = async (e: FormEvent) => {
    e.preventDefault();
    const yol = mod === "onay" ? "approve" : mod === "red" ? "reject" : "cancel";
    const govde = mod === "onay" ? { ...(birim ? { birim_id: birim } : {}), not } : { not };
    if (await a.run(() => send("POST", `marketing/sales/${s.id}/${yol}`, govde))) {
      setMod(null);
      setNot("");
      onDone();
    }
  };
  const durum = SATIS_DURUMU[s.durum];
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="font-semibold">
            {s.musteri.unvan} — {s.is.ad}
          </div>
          <div className="mt-0.5 text-xs text-ink-2">
            {s.pazarlamaci.ad_soyad ?? "?"} · {tarih(s.zaman)} · {[s.musteri.yetkili, s.musteri.iletisim].filter(Boolean).join(" · ")}
            {s.ilan && ` · ilan: ${s.ilan.baslik}`}
          </div>
        </div>
        <Badge tone={durum.tone}>{durum.ad}</Badge>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
        <Badge tone="neutral">{para(s.tutar, s.para_birimi)}</Badge>
        <Badge tone="info">
          {oranMetni(s.komisyon_orani)} komisyon{s.durum === "BEKLIYOR" ? " (güncel oran)" : ""}
        </Badge>
        {s.birim && <span className="text-xs text-ink-2">Birim: {s.birim.ad}</span>}
        {s.gorev && (
          <span className="text-xs text-ink-2">
            Kart: {s.gorev.baslik} · {s.gorev.atanan.ad_soyad} · {IS_DURUMU[s.gorev.durum]}
          </span>
        )}
        {s.durum === "ONAYLANDI" && !s.gorev && <span className="text-xs text-ink-2">Görev kartı henüz bağlanmadı</span>}
      </div>
      {s.aciklama && <p className="mt-3 text-sm whitespace-pre-line text-ink-2">{s.aciklama}</p>}
      {s.karar && (
        <p className="mt-2 text-xs text-ink-2">
          Karar: {s.karar.veren.ad_soyad} · {tarih(s.karar.zaman)}
          {s.karar.not && ` · ${s.karar.not}`}
        </p>
      )}
      {(s.tahsilatlar.length > 0 || (muhasebe && s.durum === "ONAYLANDI")) && <Tahsilatlar s={s} muhasebe={muhasebe} onDone={onDone} />}
      {!yonetir ? null : mod === null ? (
        <div className="mt-4 flex gap-2">
          {s.durum === "BEKLIYOR" && (
            <>
              <Button variant="primary" onClick={() => setMod("onay")}>
                Onayla
              </Button>
              <Button onClick={() => setMod("red")}>Reddet</Button>
            </>
          )}
          {s.durum === "ONAYLANDI" && s.tahsilatlar.length === 0 && <Button onClick={() => setMod("iptal")}>İptal et</Button>}
        </div>
      ) : (
        <form onSubmit={gonder} className="mt-4 grid items-end gap-3 md:grid-cols-[16rem_1fr_auto_auto]">
          {mod === "onay" ? (
            <Field label="İşi yapacak birim">
              <Select value={birim} onChange={setBirim} placeholder="Katalogdaki birim" options={birimler.map((b) => ({ value: b.id, label: b.ad }))} />
            </Field>
          ) : (
            <div />
          )}
          <Field label={mod === "onay" ? "Not (isteğe bağlı)" : "Gerekçe"}>
            <Input required={mod !== "onay"} minLength={mod === "onay" ? undefined : 3} maxLength={1000} value={not} onChange={(e) => setNot(e.target.value)} />
          </Field>
          <Button type="submit" variant="primary" disabled={a.busy}>
            {mod === "onay" ? "Onayla" : mod === "red" ? "Reddet" : "İptal et"}
          </Button>
          <Button onClick={() => (setMod(null), a.clear())}>Vazgeç</Button>
        </form>
      )}
      <div className="mt-2">
        <Feedback a={a} />
      </div>
    </Card>
  );
}

function MusterilerSekmesi() {
  const state = useApi<Musteriler>("marketing/customers");
  return (
    <Async state={state}>
      {(d) => (
        <Card>
          {d.musteriler.length === 0 ? (
            <Empty title="Pazarlamacılar henüz müşteri kaydetmedi" />
          ) : (
            <Table
              stack
              head={[
                "Müşteri",
                "Pazarlamacı",
                "Yetkili ve iletişim",
                <span className="inline-flex items-center gap-1">
                  Koruma{" "}
                  <Bilgi etiket="Müşteri koruması hakkında bilgi">
                    Müşteriyi ilk kaydeden pazarlamacı {MUSTERI_KORUMA_GUN} gün korunur; onaylanan her satış korumayı onaydan itibaren {MUSTERI_KORUMA_GUN} gün
                    uzatır. Koruma sürerken başka pazarlamacı aynı müşteriyi kaydedemez, onun aday olarak yer aldığı ilanı da üstlenemez. Koruma bitince
                    müşteriyi başka bir pazarlamacı kaydedebilir.
                  </Bilgi>
                </span>,
                <SatisBasligi />,
              ]}
            >
              {d.musteriler.map((m) => (
                <tr key={m.id}>
                  <Td className="font-medium">
                    {m.unvan}
                    <div className="text-xs font-normal text-ink-2">{[m.vergi_no && `VKN ${m.vergi_no}`, m.alan_adi, `kayıt ${tarih(m.zaman)}`].filter(Boolean).join(" · ")}</div>
                  </Td>
                  <Td label="Pazarlamacı">{m.pazarlamaci.ad_soyad ?? "?"}</Td>
                  <Td label="Yetkili ve iletişim">{[m.yetkili, m.iletisim].filter(Boolean).join(" · ") || <span className="text-ink-2">—</span>}</Td>
                  <Td label="Koruma"><KorumaRozeti m={m} /></Td>
                  <Td label="Satış" className="tabular-nums">{m.satis_sayisi}</Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      )}
    </Async>
  );
}

/** Satışın tahsilatları; muhasebe onaylı satışa tahsilat girer ve ödenmemiş yanlış kaydı siler. */
function Tahsilatlar({ s, muhasebe, onDone }: { s: MarketingSale; muhasebe: boolean; onDone: () => void }) {
  const [f, setF] = useState({ tutar: "", tarih: bugun(), aciklama: "" });
  const a = useAction();
  const kalan = Math.round((s.tutar - s.tahsil_edilen) * 100) / 100;
  const gir = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await a.run(
      () => send("POST", `marketing/sales/${s.id}/collections`, { tutar: sayi(f.tutar), tahsil_tarihi: f.tarih, aciklama: f.aciklama }),
      "Tahsilat girildi; komisyon ay sonu hakedişine girer",
    );
    if (ok) {
      setF({ ...f, tutar: "", aciklama: "" });
      onDone();
    }
  };
  const sil = (id: string) => void a.run(() => send("DELETE", `marketing/collections/${id}`), "Tahsilat silindi").then((ok) => ok && onDone());
  return (
    <section className="mt-4 border-t border-hairline pt-4">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <div className="flex items-center gap-1.5">
          <h3 className="font-semibold">Tahsilat</h3>
          <Bilgi etiket="Tahsilat hakkında bilgi">
            <p>Tahsilat satışın para biriminde girilir; tahsilatlar toplamı satış bedelini aşamaz, tahsil tarihi ileri bir gün olamaz.</p>
            <p>Komisyon = tahsilat × satışın kilitli oranı. Hakedişte ödenmiş tahsilat silinemez; tahsilatı olan satış iptal edilemez.</p>
          </Bilgi>
        </div>
        <span className="text-ink-2">
          {para(s.tahsil_edilen, s.para_birimi)} / {para(s.tutar, s.para_birimi)} · komisyon {para(s.komisyon, s.para_birimi)}
        </span>
      </div>
      {s.tahsilatlar.length > 0 && (
        <ul className="mb-3 divide-y divide-hairline text-sm">
          {s.tahsilatlar.map((t) => (
            <li key={t.id} className="flex items-center justify-between gap-3 py-1.5">
              <span>
                <span className="tabular-nums">{para(t.tutar, t.para_birimi)}</span> · {tarih(t.tahsil_tarihi)}
                {t.aciklama && <span className="text-ink-2"> · {t.aciklama}</span>}
              </span>
              <span className="flex items-center gap-2 text-xs text-ink-2">
                komisyon {para(t.komisyon, t.para_birimi)}
                {t.odendi ? (
                  <Badge tone="good">Ödendi</Badge>
                ) : (
                  muhasebe && (
                    <button type="button" aria-label="Tahsilatı sil" className="text-ink-2 hover:text-critical-ink" disabled={a.busy} onClick={() => sil(t.id)}>
                      <Trash2 size={14} />
                    </button>
                  )
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {muhasebe && s.durum === "ONAYLANDI" && kalan > 0 && (
        <form onSubmit={gir} className="grid items-end gap-3 md:grid-cols-[12rem_11rem_1fr_auto]">
          <Field label={`Tutar (${s.para_birimi})`} hint={`Kalan ${para(kalan, s.para_birimi)}`}>
            <Input required inputMode="decimal" value={f.tutar} onChange={(e) => setF({ ...f, tutar: e.target.value })} />
          </Field>
          <Field label="Tahsil tarihi">
            <Input type="date" required max={bugun()} value={f.tarih} onChange={(e) => setF({ ...f, tarih: e.target.value })} />
          </Field>
          <Field label="Açıklama">
            <Input maxLength={500} placeholder="Ör. havale, 1. taksit" value={f.aciklama} onChange={(e) => setF({ ...f, aciklama: e.target.value })} />
          </Field>
          <Button type="submit" variant="primary" disabled={a.busy || !(sayi(f.tutar) > 0)}>
            Tahsilat gir
          </Button>
        </form>
      )}
      <div className="mt-2">
        <Feedback a={a} />
      </div>
    </section>
  );
}

// ───────────── Satış ilanları ─────────────

const ILAN_DURUMU: Record<MarketingListing["durum"], { ad: string; tone: Tone }> = {
  ACIK: { ad: "Açık", tone: "info" },
  ALINDI: { ad: "Üstlenildi", tone: "warning" },
  SATILDI: { ad: "Satıldı", tone: "good" },
  KAPANDI: { ad: "Kapandı", tone: "neutral" },
};

function IlanOzeti({ l }: { l: MarketingListing }) {
  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="font-semibold">{l.baslik}</div>
          <div className="mt-0.5 text-xs text-ink-2">
            {l.is ? `${l.is.ad} · ${oranMetni(l.is.komisyon_orani)} komisyon` : "Herhangi bir iş"} · {tarih(l.zaman)}
            {l.son_tarih && ` · son tarih ${tarih(l.son_tarih)}`}
          </div>
        </div>
        <Badge tone={l.suresi_gecti && l.durum === "ACIK" ? "neutral" : ILAN_DURUMU[l.durum].tone}>
          {l.suresi_gecti && l.durum === "ACIK" ? "Süresi geçti" : ILAN_DURUMU[l.durum].ad}
        </Badge>
      </div>
      {l.aciklama && <p className="mt-3 text-sm whitespace-pre-line text-ink-2">{l.aciklama}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
        {l.prim && <Badge tone="good">İlan primi {para(l.prim.tutar, l.prim.para_birimi)}</Badge>}
        {l.aday ? (
          <span className="text-xs text-ink-2">
            Aday: <span className="font-medium text-ink">{l.aday.unvan}</span>
            {[l.aday.yetkili, l.aday.iletisim].filter(Boolean).map((x) => ` · ${x}`)}
          </span>
        ) : (
          l.aday_var && <span className="text-xs text-ink-2">Müşteri adayı var: bilgileri üstlenince görünür</span>
        )}
        {l.alan && !l.benim && <span className="text-xs text-ink-2">Üstlenen: {l.alan.ad_soyad}</span>}
        {l.satis && <span className="text-xs text-ink-2">Satış: {SATIS_DURUMU[l.satis.durum].ad}</span>}
      </div>
    </>
  );
}

export function IlanlarPage() {
  const state = useApi<Ilanlar>("marketing/me/listings");
  return (
    <>
      <PageHeader
        title="Satış ilanları"
        description="Şirketin pazarlamacılara açtığı müşteri adayları ve satılması istenen işler. İlanı ilk üstlenen alır; adayın bilgileri üstlenince görünür ve aday senin müşterin olarak 90 gün korunur. Satışı Satışlarım'dan ilanı seçerek bildir; ilan primi satışın ilk tahsilatıyla hakedişine girer."
        bilgi={
          <>
            <p>
              Bir işe bağlı ilanı yalnızca o işle eşlenmiş pazarlamacılar görür. Son tarihi geçen ilan ve adayı başka bir pazarlamacının korumasında olan ilan
              üstlenilemez.
            </p>
            <p>
              Onay bekleyen satışın yoksa ilandan vazgeçebilirsin: ilan yeniden açılır, ilanla gelen ve satışı olmayan müşterinin koruması biter. Yönetici
              ilanı kapatırsa müşterin kayıtlı kalır, koruması sürer.
            </p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(d) =>
          d.ilanlar.length === 0 ? (
            <Card>
              <Empty title="Şu an sana açık ilan yok">Pazarlama yöneticisi yeni bir ilan yayımlayınca bildirim alırsın.</Empty>
            </Card>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {d.ilanlar.map((l) => (
                <IlanKarti key={l.id} l={l} onDone={state.reload} />
              ))}
            </div>
          )
        }
      </Async>
    </>
  );
}

function IlanKarti({ l, onDone }: { l: MarketingListing; onDone: () => void }) {
  const a = useAction();
  const yap = (yol: "claim" | "release", ok: string) => void a.run(() => send("POST", `marketing/me/listings/${l.id}/${yol}`), ok).then((r) => r && onDone());
  return (
    <Card>
      <IlanOzeti l={l} />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {l.durum === "ACIK" && !l.suresi_gecti && (
          <Button variant="primary" disabled={a.busy} onClick={() => yap("claim", "İlan senin; Satışlarım'dan satışı bu ilanla bildir")}>
            Üstlen
          </Button>
        )}
        {l.benim && l.durum === "ALINDI" && (
          <Button disabled={a.busy} onClick={() => yap("release", "İlandan vazgeçtin; ilan yeniden açıldı")}>
            Vazgeç
          </Button>
        )}
      </div>
      <div className="mt-2">
        <Feedback a={a} />
      </div>
    </Card>
  );
}

function IlanlarSekmesi({ isler }: { isler: SalesOffering[] }) {
  const state = useApi<Ilanlar>("marketing/listings");
  return (
    <div className="space-y-6">
      <Card
        title="Satış ilanı yayımla"
        bilgi={
          <>
            <p>Yayımlanınca bildirim gider: işe bağlı ilanda yalnızca o işe eşlenmiş pazarlamacılara, işe bağlı olmayan ilanda bütün pazarlamacılara.</p>
            <p>
              İlanı ilk üstlenen alır. Müşteri adayı girdiysen aday, üstlenenin müşterisi olarak {MUSTERI_KORUMA_GUN} gün korunur ve bilgilerini yalnızca o
              görür.
            </p>
            <p>Satılan ilan kapatılamaz. Açık ya da üstlenilmiş ilanı kapatırsan üstlenen müşterisini korur ve ona bildirim gider.</p>
          </>
        }
      >
        <IlanFormu isler={isler} onDone={state.reload} />
      </Card>
      <Async state={state}>
        {(d) =>
          d.ilanlar.length === 0 ? (
            <Card>
              <Empty title="Henüz ilan yok" />
            </Card>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {d.ilanlar.map((l) => (
                <YonetimIlanKarti key={l.id} l={l} onDone={state.reload} />
              ))}
            </div>
          )
        }
      </Async>
    </div>
  );
}

function YonetimIlanKarti({ l, onDone }: { l: MarketingListing; onDone: () => void }) {
  const a = useAction();
  return (
    <Card>
      <IlanOzeti l={l} />
      {(l.durum === "ACIK" || l.durum === "ALINDI") && (
        <div className="mt-4">
          <Button disabled={a.busy} onClick={() => void a.run(() => send("POST", `marketing/listings/${l.id}/close`)).then((r) => r && onDone())}>
            İlanı kapat
          </Button>
        </div>
      )}
      <div className="mt-2">
        <Feedback a={a} />
      </div>
    </Card>
  );
}

function IlanFormu({ isler, onDone }: { isler: SalesOffering[]; onDone: () => void }) {
  const bos = { baslik: "", aciklama: "", is_id: "", unvan: "", yetkili: "", iletisim: "", prim: "", prim_pb: "TRY", son_tarih: "" };
  const [f, setF] = useState(bos);
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const a = useAction();
  const kaydet = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await a.run(
      () =>
        send("POST", "marketing/listings", {
          baslik: f.baslik,
          aciklama: f.aciklama,
          is_id: f.is_id || null,
          aday: f.unvan ? { unvan: f.unvan, yetkili: f.yetkili, iletisim: f.iletisim } : null,
          prim: f.prim ? { tutar: sayi(f.prim), para_birimi: f.prim_pb } : null,
          son_tarih: f.son_tarih || null,
        }),
      "İlan yayımlandı; uygun pazarlamacılara bildirim gitti",
    );
    if (ok) {
      setF(bos);
      onDone();
    }
  };
  return (
    <form onSubmit={kaydet} className="space-y-4">
      <div className="grid gap-3 md:grid-cols-3">
        <Field label="Başlık" className="md:col-span-2">
          <Input required minLength={3} maxLength={200} placeholder="Ör. İzmir'de bir otel web sitesi istiyor" value={f.baslik} onChange={(e) => set({ baslik: e.target.value })} />
        </Field>
        <Field label="İş" hint="Seçilirse yalnızca bu işe eşlenen pazarlamacılar görür.">
          <Select value={f.is_id} onChange={(v) => set({ is_id: v })} placeholder="Herhangi bir iş" options={isler.filter((i) => i.aktif).map((i) => ({ value: i.id, label: i.ad }))} />
        </Field>
      </div>
      <Field label="Açıklama">
        <Textarea rows={2} maxLength={4000} value={f.aciklama} onChange={(e) => set({ aciklama: e.target.value })} />
      </Field>
      <div className="grid gap-3 md:grid-cols-3">
        <Field label="Müşteri adayı (ünvan)" hint="İsteğe bağlı; yalnızca üstlenen görür.">
          <Input maxLength={200} value={f.unvan} onChange={(e) => set({ unvan: e.target.value })} />
        </Field>
        <Field label="Adayın yetkilisi">
          <Input maxLength={120} disabled={!f.unvan} value={f.yetkili} onChange={(e) => set({ yetkili: e.target.value })} />
        </Field>
        <Field label="Adayın iletişimi">
          <Input maxLength={200} disabled={!f.unvan} value={f.iletisim} onChange={(e) => set({ iletisim: e.target.value })} />
        </Field>
      </div>
      <div className="grid gap-3 md:grid-cols-[16rem_12rem]">
        <Field label="İlan primi (isteğe bağlı)" hint="Satışın ilk tahsilatıyla hakedişe girer.">
          <div className="flex gap-1.5">
            <Input inputMode="decimal" placeholder="—" value={f.prim} onChange={(e) => set({ prim: e.target.value })} />
            <div className="w-24 shrink-0">
              <Select value={f.prim_pb} onChange={(v) => set({ prim_pb: v })} options={PARA_SECENEK} />
            </div>
          </div>
        </Field>
        <Field label="Son tarih">
          <Input type="date" min={bugun()} value={f.son_tarih} onChange={(e) => set({ son_tarih: e.target.value })} />
        </Field>
      </div>
      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={a.busy}>
          Yayımla
        </Button>
        <Feedback a={a} />
      </div>
    </form>
  );
}
