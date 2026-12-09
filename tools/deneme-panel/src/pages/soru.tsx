import type { Answer, MerakCurrent, Question, QuestionCreated, QuestionDetail, QuestionsMineResponse, QuestionsResponse } from "@gtts/api";
import { BP_KURALI } from "@gtts/api";
import type { z } from "zod";
import { BookOpen, Copy, EyeOff, MessageCircleQuestion, Sparkles } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, send, useApi } from "../api";
import { Async, Avatar, Badge, Bilgi, Button, Card, cx, Drawer, Empty, Field, Input, Notice, PageHeader, RefreshButton, Segmented, Textarea } from "../components/ui";
import { Feedback, useAction } from "../components/action";
import { goreli, tarihKisa } from "../format";
import { can, type Yetkim } from "../manage";
import { hashParam } from "../nav";

type Feed = z.infer<typeof QuestionsResponse>;
type Detail = z.infer<typeof QuestionDetail>;
type Created = z.infer<typeof QuestionCreated>;
type Mine = z.infer<typeof QuestionsMineResponse>;
type Merak = z.infer<typeof MerakCurrent>;
type Sekme = "hepsi" | "yanitsiz" | "benim" | "anonim" | "merak";
type Anahtar = { id: string; anahtar: string };

/**
 * Anonim sorularımın anahtarları yalnızca bu tarayıcıda, kişiye ayrı tutulur: sunucu soranı bilmez, soruyu
 * sahiplenmenin (yanıtları görmek, yanıt seçmek) tek yolu anahtardır.
 */
function useAnahtarlar(employeeId: string) {
  const depo = `gtts.soru-anahtarlari.${employeeId}`;
  const oku = useCallback((): Anahtar[] => {
    try {
      const v = JSON.parse(localStorage.getItem(depo) ?? "[]") as unknown;
      return Array.isArray(v) ? (v as Anahtar[]).filter((a) => typeof a?.id === "string" && typeof a?.anahtar === "string") : [];
    } catch {
      return [];
    }
  }, [depo]);
  const [liste, setListe] = useState<Anahtar[]>(oku);
  const ekle = (a: Anahtar) => {
    const yeni = [a, ...oku().filter((x) => x.id !== a.id)];
    localStorage.setItem(depo, JSON.stringify(yeni));
    setListe(yeni);
  };
  return { liste, ekle, anahtarOf: (id: string) => liste.find((a) => a.id === id)?.anahtar };
}

/** Soru Sor: adıyla ya da anonim soru, yanıtlar, Bilgelik Kupası; Haftanın Merak Sorusu. */
export function SoruPage({ yetki }: { yetki: Yetkim }) {
  const ik = can(yetki, "IK");
  const anahtarlar = useAnahtarlar(yetki.employee_id);
  const [sekme, setSekme] = useState<Sekme>("hepsi");
  const [acik, setAcik] = useState<string | null>(() => hashParam("soru"));
  const [tik, setTik] = useState(0);
  const yenile = () => setTik((t) => t + 1);
  const merak = useApi<Merak>(`questions/merak?t=${tik}`);

  return (
    <>
      <PageHeader
        title="Soru Sor"
        description="Aptalca soru yoktur, sorulmamış soru vardır. Adınla ya da anonim sor; en aydınlatıcı yanıtı seçtiğinde yanıtlayana Bilgelik Kupası (+15) gider."
        bilgi={
          <>
            <p>
              Adınla sorduğun soruya yanıt gelince bildirim alırsın. Bir soruda yanıt bir kez seçilir; kendi yanıtın seçilemez. Bilgelik Kupası ayrıca
              yanıtlayanın Başarı Puanına +{BP_KURALI.bilgelik} BP ekler.
            </p>
            <p>İK uygunsuz bir soruyu ya da yanıtı gerekçesiyle gizleyebilir; gizlenen soru yanıtlanamaz.</p>
          </>
        }
      >
        <RefreshButton onClick={yenile} loading={merak.loading} />
      </PageHeader>
      <Async state={merak} skeleton={<div className="h-24" />}>
        {(m) => (m.soru ? <MerakKarti m={m} onOpen={() => setAcik(m.soru!.id)} /> : ik ? <div className="mb-4"><Notice tone="info">Bu hafta Merak sorusu yok. Merak soruları sekmesinden yayımlayabilirsin.</Notice></div> : null)}
      </Async>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <SoruSor
          onAsked={(c) => {
            if (c.anahtar) anahtarlar.ekle({ id: c.soru.id, anahtar: c.anahtar });
            yenile();
          }}
        />
        <section>
          <div className="mb-3 overflow-x-auto">
            <Segmented
              value={sekme}
              onChange={setSekme}
              options={[
                { value: "hepsi", label: "Hepsi" },
                { value: "yanitsiz", label: "Yanıtsız" },
                { value: "benim", label: "Adımla sorduklarım" },
                { value: "anonim", label: "Anonim sorularım" },
                ...(ik ? [{ value: "merak" as const, label: "Merak soruları" }] : []),
              ]}
            />
          </div>
          {sekme === "anonim" ? (
            <AnonimSorularim anahtarlar={anahtarlar} tik={tik} onOpen={setAcik} />
          ) : sekme === "merak" ? (
            <MerakYonetimi tik={tik} onOpen={setAcik} onDone={yenile} />
          ) : (
            <SoruListesi key={`${sekme}-${tik}`} yol={`questions?durum=${sekme}`} onOpen={setAcik} />
          )}
        </section>
      </div>
      <Drawer open={acik !== null} onClose={() => setAcik(null)} title="Soru">
        {acik && <SoruDetayi id={acik} ik={ik} anahtar={anahtarlar.anahtarOf(acik)} onChange={yenile} />}
      </Drawer>
    </>
  );
}

function MerakKarti({ m, onOpen }: { m: Merak; onOpen: () => void }) {
  const s = m.soru!;
  return (
    <div className="mb-4 rounded-xl bg-accent/8 p-4 ring-1 ring-accent/30">
      <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-accent">
        <Sparkles size={14} /> Haftanın Merak Sorusu · {tarihKisa(m.hafta)} haftası · dört şehre açık
        <Bilgi etiket="Haftanın Merak Sorusu hakkında bilgi">
          Merak sorusunu İK yayımlar; haftasının pazartesi günü İstanbul saatiyle açılır. Hafta içindeki ilk yanıtın Merak Kupası (+{m.puan}) getirir; sonraki
          yanıtlar ve hafta bittikten sonra yazılanlar puan getirmez. Merak sorusunda en iyi yanıt seçilmez.
        </Bilgi>
      </div>
      <div className="mt-1.5 text-base font-semibold">{s.baslik}</div>
      {s.metin && <p className="mt-1 text-sm whitespace-pre-line text-ink-2">{s.metin}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="primary" onClick={onOpen}>
          {m.katildin ? "Yanıtları gör" : "Katıl"}
        </Button>
        {m.katildin ? <Badge tone="good">Katıldın · +{m.puan} Merak</Badge> : <Badge tone="info">Bu hafta yanıtlayana +{m.puan} Merak</Badge>}
        <span className="text-xs text-ink-2">{s.yanit_sayisi} yanıt</span>
      </div>
    </div>
  );
}

function SoruSor({ onAsked }: { onAsked: (c: Created) => void }) {
  const [baslik, setBaslik] = useState("");
  const [metin, setMetin] = useState("");
  const [anonim, setAnonim] = useState(false);
  const [anahtar, setAnahtar] = useState<string | null>(null);
  const a = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setAnahtar(null);
    await a.run(async () => {
      const c = await send<Created>("POST", "questions", { baslik, metin, anonim });
      setBaslik("");
      setMetin("");
      setAnahtar(c.anahtar);
      onAsked(c);
    }, anonim ? undefined : "Soru yayında");
  };
  return (
    <Card title="Soru sor">
      <form onSubmit={submit} className="space-y-4 p-5">
        <Field label="Soru" hint={`En az 5 karakter. ${baslik.trim().length}/200`}>
          <Input required minLength={5} maxLength={200} value={baslik} onChange={(e) => setBaslik(e.target.value)} />
        </Field>
        <Field label="Ayrıntı" hint="İsteğe bağlı: ne denedin, nerede takıldın">
          <Textarea rows={4} maxLength={4000} value={metin} onChange={(e) => setMetin(e.target.value)} />
        </Field>
        <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-3 py-2 ring-1 ring-black/10 dark:ring-white/15">
          <input type="checkbox" className="mt-1" checked={anonim} onChange={(e) => setAnonim(e.target.checked)} />
          <span>
            <span className="flex items-center gap-1.5 text-sm font-medium">
              <EyeOff size={14} /> Anonim sor
            </span>
            <span className="block text-xs text-ink-2">
              Adın, kullanıcı numaran ve IP adresin kaydedilmez; sistem yöneticileri ve İK de göremez. Sana bir anahtar verilir: yanıtları onunla
              görür, en iyisini seçersin.
            </span>
          </span>
        </label>
        {anahtar && (
          <Notice tone="good">
            <div className="space-y-2">
              <div>Anonim sorun yayında. Bu tarayıcı anahtarını hatırlıyor; başka bir cihazdan sahiplenmek için sakla:</div>
              <code className="block rounded bg-page px-2 py-1 font-mono text-xs break-all">{anahtar}</code>
              <Button onClick={() => void navigator.clipboard.writeText(anahtar)}>
                <Copy size={14} /> Kopyala
              </Button>
            </div>
          </Notice>
        )}
        <Feedback a={a} />
        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={a.busy || baslik.trim().length < 5}>
            {a.busy ? "Gönderiliyor…" : anonim ? "Anonim sor" : "Sor"}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function SoruListesi({ yol, onOpen }: { yol: string; onOpen: (id: string) => void }) {
  const ilk = useApi<Feed>(`${yol}&limit=30`);
  const [ek, setEk] = useState<Question[]>([]);
  const [devam, setDevam] = useState<string | null>(null);
  const [yukleniyor, setYukleniyor] = useState(false);
  useEffect(() => {
    setEk([]);
    setDevam(ilk.data?.devam ?? null);
  }, [ilk.data]);
  const dahaFazla = async () => {
    if (!devam) return;
    setYukleniyor(true);
    try {
      const s = await api<Feed>(`${yol}&limit=30&once=${devam}`);
      setEk((x) => [...x, ...s.sorular]);
      setDevam(s.devam);
    } finally {
      setYukleniyor(false);
    }
  };
  return (
    <Async state={ilk}>
      {(d) => {
        const list = [...d.sorular, ...ek];
        if (list.length === 0) return <Empty title="Burada henüz soru yok">İlk soruyu sen sor.</Empty>;
        return (
          <div className="space-y-2">
            {list.map((q) => (
              <SoruSatiri key={q.id} q={q} onOpen={() => onOpen(q.id)} />
            ))}
            {devam && (
              <div className="flex justify-center">
                <Button onClick={() => void dahaFazla()} disabled={yukleniyor}>
                  {yukleniyor ? "Yükleniyor…" : "Daha eski sorular"}
                </Button>
              </div>
            )}
          </div>
        );
      }}
    </Async>
  );
}

function SoruSatiri({ q, onOpen }: { q: Question; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cx("block w-full rounded-xl bg-surface p-4 text-left ring-1 ring-black/5 shadow-sm hover:ring-accent/40 dark:ring-white/10", q.gizlendi && "opacity-70")}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{q.baslik}</span>
        {q.cozuldu && (
          <Badge tone="good" icon={<BookOpen size={12} />}>
            Yanıt seçildi
          </Badge>
        )}
        {q.gizlendi && <Badge tone="critical">Gizlendi</Badge>}
      </div>
      <div className="mt-1 text-xs text-ink-2">
        {q.tur === "MERAK" ? `Merak sorusu · ${q.hafta ? tarihKisa(q.hafta) : ""} haftası` : q.anonim ? "Anonim" : (q.soran?.ad_soyad ?? "—")}
        {q.tur === "SORU" && q.soran?.sehir && !q.anonim ? ` (${q.soran.sehir})` : ""} · <time dateTime={q.zaman}>{goreli(q.zaman)}</time> · {q.yanit_sayisi} yanıt
      </div>
    </button>
  );
}

function AnonimSorularim({ anahtarlar, tik, onOpen }: { anahtarlar: ReturnType<typeof useAnahtarlar>; tik: number; onOpen: (id: string) => void }) {
  const [veri, setVeri] = useState<Mine | null>(null);
  const [yeni, setYeni] = useState("");
  const a = useAction();
  const keys = anahtarlar.liste.map((k) => k.anahtar);
  const anahtarJson = JSON.stringify(keys);
  useEffect(() => {
    let iptal = false;
    const k = JSON.parse(anahtarJson) as string[];
    if (k.length === 0) {
      setVeri({ sorular: [] });
      return;
    }
    send<Mine>("POST", "questions/mine", { anahtarlar: k }).then(
      (v) => !iptal && setVeri(v),
      () => !iptal && setVeri({ sorular: [] }),
    );
    return () => {
      iptal = true;
    };
  }, [anahtarJson, tik]);
  const ekle = async (e: FormEvent) => {
    e.preventDefault();
    await a.run(async () => {
      const v = await send<Mine>("POST", "questions/mine", { anahtarlar: [yeni.trim()] });
      const s = v.sorular[0];
      if (!s) throw new Error("Bu anahtarla bir soru bulunamadı");
      anahtarlar.ekle({ id: s.id, anahtar: s.anahtar });
      setYeni("");
    }, "Soru eklendi");
  };
  return (
    <div className="space-y-3">
      <Notice tone="info">
        Anonim soruların yalnızca bu tarayıcıda, anahtarlarıyla tutulur; sunucu sorunun kimin olduğunu bilmez. Yanıt gelince bildirim gitmez, buradan
        bakarsın.
      </Notice>
      {veri === null ? (
        <div className="h-24" />
      ) : veri.sorular.length === 0 ? (
        <Empty title="Anonim sorun yok" />
      ) : (
        <div className="space-y-2">
          {veri.sorular.map((q) => (
            <div key={q.id}>
              <SoruSatiri q={q} onOpen={() => onOpen(q.id)} />
              {q.gizlendi && <div className="mt-1 text-xs text-critical-ink">İK gizledi: {q.gizlendi.gerekce}</div>}
            </div>
          ))}
        </div>
      )}
      <form onSubmit={ekle} className="flex flex-wrap items-end gap-2">
        <Field label="Başka cihazda aldığın anahtarı ekle" className="min-w-64 flex-1">
          <Input value={yeni} onChange={(e) => setYeni(e.target.value)} minLength={20} maxLength={100} />
        </Field>
        <Button type="submit" disabled={a.busy || yeni.trim().length < 20}>
          Ekle
        </Button>
      </form>
      <Feedback a={a} />
    </div>
  );
}

function MerakYonetimi({ tik, onOpen, onDone }: { tik: number; onOpen: (id: string) => void; onDone: () => void }) {
  const [baslik, setBaslik] = useState("");
  const [metin, setMetin] = useState("");
  const [hafta, setHafta] = useState(sonrakiPazartesi);
  const a = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await a.run(async () => {
      await send("POST", "questions/merak", { baslik, metin, hafta });
      setBaslik("");
      setMetin("");
      onDone();
    }, "Merak sorusu kaydedildi; haftası gelince herkese açılır");
  };
  return (
    <div className="space-y-4">
      <Card
        title="Merak sorusu yayımla"
        bilgi="Her haftaya tek Merak sorusu yayımlanır; geçmiş bir haftaya yayımlanmaz. Haftası gelene kadar soruyu yalnızca İK görür."
      >
        <form onSubmit={submit} className="space-y-4 p-5">
          <Field label="Soru">
            <Input required minLength={5} maxLength={200} value={baslik} onChange={(e) => setBaslik(e.target.value)} />
          </Field>
          <Field label="Ayrıntı" hint="İsteğe bağlı">
            <Textarea rows={2} maxLength={4000} value={metin} onChange={(e) => setMetin(e.target.value)} />
          </Field>
          <Field label="Hafta (pazartesi)" hint="O haftanın pazartesi günü İstanbul saatiyle herkese açılır; hafta içinde yanıtlayan +10 Merak alır.">
            <Input type="date" required value={hafta} onChange={(e) => setHafta(e.target.value)} />
          </Field>
          <Feedback a={a} />
          <div className="flex justify-end">
            <Button type="submit" variant="primary" disabled={a.busy || baslik.trim().length < 5}>
              Yayımla
            </Button>
          </div>
        </form>
      </Card>
      <SoruListesi key={tik} yol="questions?tur=MERAK" onOpen={onOpen} />
    </div>
  );
}

/** Takvimde sonraki pazartesi (bugün pazartesiyse bugün). */
function sonrakiPazartesi(): string {
  const d = new Date();
  d.setDate(d.getDate() + ((8 - d.getDay()) % 7));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function SoruDetayi({ id, ik, anahtar, onChange }: { id: string; ik: boolean; anahtar: string | undefined; onChange: () => void }) {
  const [tik, setTik] = useState(0);
  const d = useApi<Detail>(`questions/${id}?t=${tik}`);
  const [metin, setMetin] = useState("");
  const [kazanc, setKazanc] = useState<number | null>(null);
  const a = useAction();
  const yenile = () => {
    setTik((t) => t + 1);
    onChange();
  };
  const yanitla = async (e: FormEvent) => {
    e.preventDefault();
    setKazanc(null);
    await a.run(async () => {
      const r = await send<Answer & { merak_puani: number | null }>("POST", `questions/${id}/answers`, { metin });
      setMetin("");
      setKazanc(r.merak_puani);
      yenile();
    }, "Yanıtın yayında");
  };
  const sec = (yanitId: string) =>
    a.run(async () => {
      await send("POST", `questions/${id}/accept`, { yanit_id: yanitId, ...(anahtar ? { anahtar } : {}) });
      yenile();
    }, "Yanıt seçildi; yazana Bilgelik Kupası gitti");

  return (
    <Async state={d}>
      {({ soru, yanitlar }) => {
        const sahibi = soru.tur === "SORU" && (soru.benim || anahtar !== undefined);
        const katildin = soru.tur === "MERAK" && yanitlar.some((y) => y.benim);
        const secebilir = sahibi && !soru.cozuldu && !soru.gizlendi;
        return (
          <div className="space-y-4">
            <div>
              {soru.tur === "MERAK" && (
                <div className="mb-1 flex items-center gap-1.5 text-xs font-medium text-accent">
                  <Sparkles size={14} /> Haftanın Merak Sorusu · {soru.hafta ? tarihKisa(soru.hafta) : ""} haftası
                </div>
              )}
              <h3 className="text-base font-semibold">{soru.baslik}</h3>
              {soru.metin && <p className="mt-1 text-sm whitespace-pre-line">{soru.metin}</p>}
              <div className="mt-1.5 text-xs text-ink-2">
                {soru.anonim ? "Anonim" : (soru.soran?.ad_soyad ?? "—")} · <time dateTime={soru.zaman}>{goreli(soru.zaman)}</time>
                {anahtar && " · anonim sorun"}
              </div>
              {soru.gizlendi && (
                <div className="mt-2">
                  <Notice tone="critical">İK gizledi: {soru.gizlendi.gerekce}</Notice>
                </div>
              )}
              {ik && !soru.gizlendi && <Gizle yol={`questions/${id}/hide`} ad="soruyu" onDone={yenile} />}
            </div>
            {secebilir && yanitlar.some((y) => !y.benim && !y.gizlendi) && (
              <Notice tone="info">En aydınlatıcı yanıtı seç: yazana Bilgelik Kupası (+15) gider. Bir kez seçilir.</Notice>
            )}
            <div className="space-y-3">
              {yanitlar.length === 0 && <div className="text-sm text-ink-2">Henüz yanıt yok.</div>}
              {yanitlar.map((y) => (
                <div key={y.id} className={cx("rounded-lg p-3 ring-1 ring-black/10 dark:ring-white/15", y.secildi && "bg-good/8 ring-good/40", y.gizlendi && "opacity-70")}>
                  <div className="flex items-start gap-2.5">
                    <Avatar name={y.yazan.ad_soyad ?? "—"} size={28} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span className="font-medium">{y.yazan.ad_soyad ?? "—"}</span>
                        {y.yazan.sehir && <span className="text-xs text-ink-2">{y.yazan.sehir}</span>}
                        {y.secildi && (
                          <Badge tone="good" icon={<BookOpen size={12} />}>
                            Seçilen yanıt · Bilgelik +15
                          </Badge>
                        )}
                        <time className="text-xs text-ink-2" dateTime={y.zaman}>
                          {goreli(y.zaman)}
                        </time>
                      </div>
                      <p className="mt-1 text-sm whitespace-pre-line">{y.metin}</p>
                      {y.gizlendi && <div className="mt-1 text-xs text-critical-ink">İK gizledi: {y.gizlendi.gerekce}</div>}
                      <div className="mt-1 flex flex-wrap gap-3">
                        {secebilir && !y.benim && !y.gizlendi && (
                          <button type="button" className="text-xs font-medium text-accent hover:underline" disabled={a.busy} onClick={() => void sec(y.id)}>
                            Bu yanıtı seç
                          </button>
                        )}
                        {ik && !y.gizlendi && <Gizle yol={`questions/answers/${y.id}/hide`} ad="yanıtı" onDone={yenile} />}
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
            {!soru.gizlendi && (
              <form onSubmit={yanitla} className="space-y-2">
                <Field
                  label="Yanıtın"
                  hint={
                    anahtar
                      ? "Bu soruyu anonim sordun: yanıtın adınla görünür."
                      : soru.tur === "MERAK" && !katildin
                        ? "Haftası içinde ilk yanıtında +10 Merak alırsın."
                        : "Yanıtlar adınla görünür."
                  }
                >
                  <Textarea rows={3} maxLength={4000} required value={metin} onChange={(e) => setMetin(e.target.value)} />
                </Field>
                <Feedback a={a} />
                {kazanc !== null && (
                  <Notice tone="good">
                    <span className="flex items-center gap-1.5">
                      <Sparkles size={14} /> +{kazanc} Merak Puanı kazandın
                    </span>
                  </Notice>
                )}
                <div className="flex justify-end">
                  <Button type="submit" variant="primary" disabled={a.busy || metin.trim().length < 2}>
                    <MessageCircleQuestion size={14} /> Yanıtla
                  </Button>
                </div>
              </form>
            )}
            {soru.gizlendi && <Feedback a={a} />}
          </div>
        );
      }}
    </Async>
  );
}

function Gizle({ yol, ad, onDone }: { yol: string; ad: string; onDone: () => void }) {
  const [acik, setAcik] = useState(false);
  const [gerekce, setGerekce] = useState("");
  const a = useAction();
  if (!acik) {
    return (
      <button type="button" className="text-xs text-ink-2 underline-offset-2 hover:text-critical-ink hover:underline" onClick={() => setAcik(true)}>
        Gizle
      </button>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await a.run(async () => {
      await send("POST", yol, { gerekce });
      onDone();
    });
  };
  return (
    <form onSubmit={submit} className="mt-2 w-full space-y-2">
      <Field label={`${ad[0]!.toUpperCase()}${ad.slice(1)} gizleme gerekçesi`} hint="En az 10 karakter. Yazan görür; denetim kaydına yazılır. Geri alınmaz.">
        <Input required minLength={10} maxLength={500} value={gerekce} onChange={(e) => setGerekce(e.target.value)} autoFocus />
      </Field>
      <Feedback a={a} />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={() => setAcik(false)}>
          Vazgeç
        </Button>
        <Button type="submit" variant="primary" disabled={a.busy || gerekce.trim().length < 10}>
          Gizle
        </Button>
      </div>
    </form>
  );
}
