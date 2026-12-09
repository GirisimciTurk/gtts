import type { DemoDayResponse, DemoEntry, RecognitionPeopleResponse } from "@gtts/api";
import { DEMO_ONERI_SINIRI, DEMO_SAHNE, DEMO_SURE_DK } from "@gtts/api";
import type { z } from "zod";
import { ChevronLeft, ChevronRight, ExternalLink, Hand, Heart, Link2, Presentation, Trash2, Trophy, Video } from "lucide-react";
import { useState, type FormEvent } from "react";
import { send, useApi } from "../api";
import { Async, Badge, Button, Card, cx, Empty, Field, Input, Notice, PageHeader, RefreshButton, Select, Textarea, type Tone } from "../components/ui";
import { Feedback, useAction } from "../components/action";
import { tarihKisa } from "../format";
import type { Yetkim } from "../manage";
import { hashParam } from "../nav";

type Demo = z.infer<typeof DemoDayResponse>;
type People = z.infer<typeof RecognitionPeopleResponse>;

const DURUM: Record<Demo["durum"], { ad: string; tone: Tone }> = {
  ONERI: { ad: "Aday gösterme açık", tone: "info" },
  OYLAMA: { ad: "Alkış oylaması açık", tone: "good" },
  KAPANDI: { ad: "Kapandı", tone: "neutral" },
};
/** Tarayıcının saat diliminde gün ve saat (oturum başlığı kişinin kendi saatiyle yazılır). */
const yerelZaman = (iso: string) =>
  new Intl.DateTimeFormat("tr-TR", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
const saatte = (iso: string, timeZone?: string) =>
  new Intl.DateTimeFormat("tr-TR", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
const istanbulSaat = (iso: string) => saatte(iso, "Europe/Istanbul");
const kisiAdi = (k: { ad_soyad: string | null; sehir: string | null }) => [k.ad_soyad, k.sehir].filter(Boolean).join(" · ");

export function DemoDayPage({ yetki }: { yetki: Yetkim }) {
  const [hafta, setHafta] = useState<string | null>(hashParam("hafta"));
  const state = useApi<Demo>(`demo-day${hafta ? `?hafta=${hafta}` : ""}`);
  const [veri, setVeri] = useState<Demo | null>(null);
  // Değişiklik yanıtı güncel Demo Day'dir; yeniden yüklemeden gösterilir.
  const d = veri && veri.hafta === state.data?.hafta ? veri : state.data;
  return (
    <>
      <PageHeader
        title="Demo Day"
        description={`Her cuma 17:00 (İstanbul) ${DEMO_SURE_DK} dakikalık canlı oturum; kaydı sonra izlenir. Hafta içinde herkes bir işi aday gösterir (kişi başına ${DEMO_ONERI_SINIRI}), İK en iyi ${DEMO_SAHNE} işi sahneye alır, her biri 3 dakika sunulur. Oturum başlayınca alkış oylaması açılır ve pazar bitince kapanır: herkesin bir oyu var, kendi işine verilmez. Geçen haftanın en iyisi teşekkür eder.`}
        bilgi="Kendi işini ya da bir iş arkadaşının işini aday gösterebilirsin. Adayı gösteren, işin sahibi ya da İK oturum başlamadan geri çekebilir. Sahneyi ve oturum bağlantılarını yalnızca İK yönetir."
      >
        {d && (
          <div className="flex items-center gap-1">
            <Button variant="ghost" onClick={() => (setVeri(null), setHafta(d.onceki_hafta))} aria-label="Önceki hafta">
              <ChevronLeft size={16} />
            </Button>
            <span className="text-sm font-medium tabular-nums">{tarihKisa(d.hafta)} haftası</span>
            <Button variant="ghost" disabled={!d.sonraki_hafta} onClick={() => (setVeri(null), setHafta(d.sonraki_hafta))} aria-label="Sonraki hafta">
              <ChevronRight size={16} />
            </Button>
          </div>
        )}
        <RefreshButton onClick={() => (setVeri(null), state.reload())} loading={state.loading} />
      </PageHeader>
      <Async state={state}>{() => (d ? <DemoIcerik d={d} benim={yetki.employee_id} onChange={setVeri} /> : null)}</Async>
    </>
  );
}

function DemoIcerik({ d, benim, onChange }: { d: Demo; benim: string; onChange: (d: Demo) => void }) {
  const sahne = d.adaylar.filter((a) => a.sira !== null);
  const adaylar = d.adaylar.filter((a) => a.sira === null);
  const toplamOy = sahne.reduce((t, a) => t + (a.oy ?? 0), 0);
  return (
    <div className="space-y-6">
      {/* Hafta değişince form o haftanın bağlantılarıyla yeniden kurulur. */}
      <Oturum key={d.hafta} d={d} onChange={onChange} />
      {d.tesekkur.length > 0 && <Tesekkur d={d} onChange={onChange} />}
      <Card
        title={<span className="flex items-center gap-2"><Presentation size={16} /> Sahne</span>}
        bilgi="Oy sayıları oylama açılınca görünür; kimin kime oy verdiği görünmez. Oyunu oylama kapanana kadar başka bir işe verebilirsin. Oylama kapanınca en çok alkış alan iş Demo Day birincisi olur; eşitlikte hepsi."
      >
        {sahne.length === 0 ? (
          <Empty title="Sahne henüz kurulmadı">{d.durum === "ONERI" ? `İK oturumdan önce en fazla ${DEMO_SAHNE} işi sahneye alır.` : "Bu hafta sunum yapılmadı."}</Empty>
        ) : (
          <ol className="grid gap-4 lg:grid-cols-3">
            {sahne.map((a) => (
              <SahneKarti key={a.id} a={a} d={d} benim={benim} toplamOy={toplamOy} onChange={onChange} />
            ))}
          </ol>
        )}
      </Card>
      {(adaylar.length > 0 || d.durum === "ONERI") && (
        <Card title="Adaylar">
          {adaylar.length === 0 ? (
            <Empty title="Aday yok" />
          ) : (
            <ul className="divide-y divide-hairline">
              {adaylar.map((a) => (
                <AdaySatiri key={a.id} a={a} d={d} benim={benim} onChange={onChange} />
              ))}
            </ul>
          )}
        </Card>
      )}
      {d.durum === "ONERI" && !d.sonraki_hafta && <AdayGoster benim={benim} onChange={onChange} />}
    </div>
  );
}

function Oturum({ d, onChange }: { d: Demo; onChange: (d: Demo) => void }) {
  const [duzenle, setDuzenle] = useState(false);
  const [f, setF] = useState({ canli: d.canli_baglanti ?? "", kayit: d.kayit_baglanti ?? "" });
  const a = useAction();
  const kaydet = async (e: FormEvent) => {
    e.preventDefault();
    await a.run(async () => {
      onChange(await send<Demo>("PUT", "demo-day/session", { hafta: d.hafta, canli_baglanti: f.canli.trim() || null, kayit_baglanti: f.kayit.trim() || null }));
      setDuzenle(false);
    }, "Bağlantılar kaydedildi");
  };
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-4 p-5">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-lg font-semibold capitalize">{yerelZaman(d.baslangic)}</span>
            <Badge tone={DURUM[d.durum].tone}>{DURUM[d.durum].ad}</Badge>
          </div>
          <div className="mt-1 text-sm text-ink-2">
            İstanbul {istanbulSaat(d.baslangic)}–{istanbulSaat(d.bitis)}
            {saatte(d.baslangic) !== istanbulSaat(d.baslangic) && ` · senin saatinle ${saatte(d.baslangic)}–${saatte(d.bitis)}`}
            {d.durum !== "KAPANDI" && ` · oylama ${yerelZaman(new Date(new Date(d.kapanis).getTime() - 60_000).toISOString())} sonuna kadar`}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {d.canli_baglanti && d.durum !== "KAPANDI" && (
            <a href={d.canli_baglanti} target="_blank" rel="noreferrer noopener">
              <Button variant="primary">
                <Video size={15} /> Canlı oturuma katıl
              </Button>
            </a>
          )}
          {d.kayit_baglanti && (
            <a href={d.kayit_baglanti} target="_blank" rel="noreferrer noopener">
              <Button>
                <ExternalLink size={15} /> Kaydı izle
              </Button>
            </a>
          )}
          {d.yonetebilir && (
            <Button variant="ghost" onClick={() => setDuzenle(!duzenle)}>
              <Link2 size={14} /> Bağlantılar
            </Button>
          )}
        </div>
      </div>
      {duzenle && (
        <form onSubmit={kaydet} className="grid items-end gap-3 border-t border-hairline p-5 md:grid-cols-[1fr_1fr_auto]">
          <Field label="Canlı oturum bağlantısı">
            <Input placeholder="https://" value={f.canli} onChange={(e) => setF({ ...f, canli: e.target.value })} />
          </Field>
          <Field label="Kayıt bağlantısı">
            <Input placeholder="https://" value={f.kayit} onChange={(e) => setF({ ...f, kayit: e.target.value })} />
          </Field>
          <Button type="submit" variant="primary" disabled={a.busy}>
            Kaydet
          </Button>
        </form>
      )}
      <div className="px-5 pb-3">
        <Feedback a={a} />
      </div>
    </Card>
  );
}

function Tesekkur({ d, onChange }: { d: Demo; onChange: (d: Demo) => void }) {
  const [metin, setMetin] = useState("");
  const a = useAction();
  return (
    <Card
      title={<span className="flex items-center gap-2"><Heart size={16} /> Haftanın En İyisinden teşekkür</span>}
      bilgi="Notu, geçen hafta Başarı Puanıyla Haftanın En İyisi seçilen kişi yazar; eşitlikte seçilenlerin hepsi yazar. Not, oylama kapanana kadar değiştirilebilir."
    >
      <ul className="space-y-3">
        {d.tesekkur.map((t) => (
          <li key={t.calisan.employee_id} className="rounded-lg bg-accent/6 px-4 py-3">
            <div className="text-sm font-medium">
              {kisiAdi(t.calisan)} <span className="text-xs font-normal text-ink-2">· {tarihKisa(d.onceki_hafta)} haftasının en iyisi</span>
            </div>
            <p className="mt-1 text-sm whitespace-pre-line">{t.metin ?? <span className="text-ink-2">Teşekkür notu henüz yazılmadı.</span>}</p>
          </li>
        ))}
      </ul>
      {d.tesekkur_yazabilir && (
        <form
          className="mt-4 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void a.run(async () => {
              onChange(await send<Demo>("PUT", "demo-day/thanks", { metin }));
              setMetin("");
            }, "Teşekkür notun kaydedildi");
          }}
        >
          <Field label="Teşekkür notun (Demo Day'de gösterilir)">
            <Textarea rows={3} maxLength={500} value={metin} onChange={(e) => setMetin(e.target.value)} placeholder="Bu hafta kime, neden teşekkür etmek istersin?" />
          </Field>
          <div className="flex items-center gap-3">
            <Button type="submit" variant="primary" disabled={a.busy || metin.trim().length < 3}>
              Kaydet
            </Button>
            <Feedback a={a} />
          </div>
        </form>
      )}
    </Card>
  );
}

function SahneKarti({ a: e, d, benim, toplamOy, onChange }: { a: DemoEntry; d: Demo; benim: string; toplamOy: number; onChange: (d: Demo) => void }) {
  const a = useAction();
  const kazanan = d.kazananlar.includes(e.id);
  const oyum = d.oyum === e.id;
  const kendi = e.sahip.employee_id === benim;
  return (
    <li className={cx("flex flex-col rounded-xl p-4 ring-1 ring-black/10 dark:ring-white/15", kazanan && "bg-good/6 ring-2 ring-good")}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-semibold tracking-wide text-ink-2 uppercase">{e.sira}. sunum · 3 dk</span>
        {kazanan && <Badge tone="good" icon={<Trophy size={12} />}>Demo Day birincisi</Badge>}
      </div>
      <div className="font-semibold">{e.baslik}</div>
      <div className="text-sm text-ink-2">{kisiAdi(e.sahip)}</div>
      {e.aciklama && <p className="mt-2 text-sm whitespace-pre-line">{e.aciklama}</p>}
      {e.baglanti && (
        <a href={e.baglanti} target="_blank" rel="noreferrer noopener" className="mt-2 inline-flex items-center gap-1 text-sm text-accent hover:underline">
          <ExternalLink size={13} /> Bağlantı
        </a>
      )}
      <div className="mt-auto pt-4">
        {e.oy !== null && (
          <div className="mb-2">
            <div className="flex items-baseline justify-between text-sm">
              <span className="flex items-center gap-1">
                <Hand size={14} /> {e.oy} alkış
              </span>
              {oyum && <span className="text-xs text-accent">Oyun burada</span>}
            </div>
            <div className="mt-1 h-1.5 rounded-full bg-ink/8">
              <div className="h-1.5 rounded-full bg-accent" style={{ width: `${toplamOy ? Math.round((100 * e.oy) / toplamOy) : 0}%` }} />
            </div>
          </div>
        )}
        {d.durum === "OYLAMA" && !kendi && (
          <Button
            variant={oyum ? "primary" : "secondary"}
            disabled={a.busy || oyum}
            onClick={() => void a.run(async () => onChange(await send<Demo>("PUT", "demo-day/vote", { entry_id: e.id })))}
          >
            <Hand size={15} /> {oyum ? "Alkışladın" : d.oyum ? "Oyunu buraya ver" : "Alkışla"}
          </Button>
        )}
        {d.durum === "OYLAMA" && kendi && <span className="text-xs text-ink-2">Kendi işine oy veremezsin.</span>}
        {d.durum === "ONERI" && (
          <div className="flex flex-wrap items-center gap-2">
            {d.yonetebilir && <SahneSecimi e={e} onChange={onChange} />}
            {(kendi || e.oneren?.employee_id === benim || d.yonetebilir) && (
              <Button variant="ghost" disabled={a.busy} onClick={() => void a.run(async () => onChange(await send<Demo>("DELETE", `demo-day/entries/${e.id}`)))}>
                <Trash2 size={14} /> Geri çek
              </Button>
            )}
          </div>
        )}
        <Feedback a={a} />
      </div>
    </li>
  );
}

function SahneSecimi({ e, onChange }: { e: DemoEntry; onChange: (d: Demo) => void }) {
  const a = useAction();
  return (
    <div className="flex items-center gap-2">
      <div className="w-36">
        <Select
          value={e.sira === null ? "" : String(e.sira)}
          placeholder="Sahneye al"
          onChange={(v) =>
            void a.run(async () => onChange(await send<Demo>("PUT", `demo-day/entries/${e.id}/stage`, { sira: v === "" ? null : Number(v) })))
          }
          options={[
            ...Array.from({ length: DEMO_SAHNE }, (_, i) => ({ value: String(i + 1), label: `${i + 1}. sunum` })),
            ...(e.sira !== null ? [{ value: "", label: "Sahneden indir" }] : []),
          ]}
        />
      </div>
      <Feedback a={a} />
    </div>
  );
}

function AdaySatiri({ a: e, d, benim, onChange }: { a: DemoEntry; d: Demo; benim: string; onChange: (d: Demo) => void }) {
  const a = useAction();
  const cekebilir = d.durum === "ONERI" && (e.oneren?.employee_id === benim || e.sahip.employee_id === benim || d.yonetebilir);
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3">
      <div className="min-w-0">
        <div className="font-medium">
          {e.baslik} <span className="text-sm font-normal text-ink-2">· {kisiAdi(e.sahip)}</span>
        </div>
        {e.aciklama && <p className="text-sm text-ink-2">{e.aciklama}</p>}
        <div className="mt-0.5 flex flex-wrap gap-3 text-xs text-ink-2">
          {e.oneren && <span>Aday gösteren: {e.oneren.employee_id === benim ? "sen" : e.oneren.ad_soyad}</span>}
          {e.baglanti && (
            <a href={e.baglanti} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-accent hover:underline">
              <ExternalLink size={12} /> Bağlantı
            </a>
          )}
        </div>
      </div>
      <div className="flex items-center gap-2">
        {d.durum === "ONERI" && d.yonetebilir && <SahneSecimi e={e} onChange={onChange} />}
        {cekebilir && (
          <Button variant="ghost" disabled={a.busy} onClick={() => void a.run(async () => onChange(await send<Demo>("DELETE", `demo-day/entries/${e.id}`)))}>
            <Trash2 size={14} /> Geri çek
          </Button>
        )}
        <Feedback a={a} />
      </div>
    </li>
  );
}

function AdayGoster({ benim, onChange }: { benim: string; onChange: (d: Demo) => void }) {
  const people = useApi<People>("recognitions/people");
  const [f, setF] = useState({ sahip_id: benim, baslik: "", aciklama: "", baglanti: "" });
  const a = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await a.run(async () => {
      onChange(await send<Demo>("POST", "demo-day/entries", { ...f, baglanti: f.baglanti.trim() || null }));
      setF({ sahip_id: benim, baslik: "", aciklama: "", baglanti: "" });
    }, "Aday gösterildi");
  };
  return (
    <Card title="Bir iş aday göster">
      <form onSubmit={submit} className="grid gap-4 p-5 md:grid-cols-2">
        <Field label="Kimin işi">
          <Select
            value={f.sahip_id}
            onChange={(v) => setF({ ...f, sahip_id: v })}
            options={[
              { value: benim, label: "Kendi işim" },
              ...(people.data?.kisiler ?? []).map((p) => ({ value: p.employee_id, label: [p.ad_soyad, p.birim, p.sehir].filter(Boolean).join(" · ") })),
            ]}
          />
        </Field>
        <Field label="Başlık">
          <Input maxLength={120} value={f.baslik} onChange={(e) => setF({ ...f, baslik: e.target.value })} placeholder="Ör. Fatura PDF şablonu" />
        </Field>
        <Field label="Kısa açıklama (isteğe bağlı)" className="md:col-span-2">
          <Textarea rows={2} maxLength={1000} value={f.aciklama} onChange={(e) => setF({ ...f, aciklama: e.target.value })} placeholder="Ne yapıldı, neden önemli?" />
        </Field>
        <Field label="Bağlantı (isteğe bağlı)">
          <Input placeholder="https://" value={f.baglanti} onChange={(e) => setF({ ...f, baglanti: e.target.value })} />
        </Field>
        <div className="flex items-end gap-3">
          <Button type="submit" variant="primary" disabled={a.busy || f.baslik.trim().length < 3}>
            Aday göster
          </Button>
          <Feedback a={a} />
        </div>
        <div className="md:col-span-2">
          <Notice tone="info">Demo Day'de sunum yapmak gönüllüdür: sahneye alınan işin sahibine bildirim gider, istemezse oturumdan önce geri çeker.</Notice>
        </div>
      </form>
    </Card>
  );
}
