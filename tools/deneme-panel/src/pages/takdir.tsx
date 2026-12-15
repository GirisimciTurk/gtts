import type { Kupa, Recognition, RecognitionPeopleResponse, RecognitionsMeResponse, RecognitionsResponse } from "@gtts/api";
import { BP_KURALI, KUPA_PUANI_USD } from "@gtts/api";
import type { z } from "zod";
import { BookOpen, Handshake, Sparkles, Target, Trophy } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { api, send, useApi } from "../api";
import { Async, Avatar, Badge, Button, Card, cx, Empty, Field, Input, Notice, PageHeader, RefreshButton, Segmented, Select, Stat, Textarea } from "../components/ui";
import { Feedback, useAction } from "../components/action";
import { goreli } from "../format";
import { can, type Yetkim } from "../manage";
import { YildizRozeti } from "./basari";

type Feed = z.infer<typeof RecognitionsResponse>;
type Me = z.infer<typeof RecognitionsMeResponse>;
type People = z.infer<typeof RecognitionPeopleResponse>;

/** Names and icons of the cups. A cup from a colleague has no kind; the named ones come from the system. */
export const KUPA = {
  KUPA: { ad: "Kupa", icon: <Trophy size={14} /> },
  BILGELIK: { ad: "Bilgelik", icon: <BookOpen size={14} /> },
  MERAK: { ad: "Merak", icon: <Sparkles size={14} /> },
  SINERJI: { ad: "Sinerji", icon: <Handshake size={14} /> },
  ACIK_GOREV: { ad: "Açık Görev", icon: <Target size={14} /> },
} satisfies Record<Kupa, { ad: string; icon: ReactNode }>;

/** Same as KISI_KUPA_PUANLARI on the server (copied so the zod schemas stay out of the panel bundle). */
const PUANLAR = [10, 15, 20] as const;

function KupaRozeti({ kupa, puan }: { kupa: Kupa; puan: number }) {
  return (
    <Badge tone={kupa === "KUPA" ? "warning" : "info"} icon={KUPA[kupa].icon}>
      {kupa === "KUPA" ? "" : `${KUPA[kupa].ad} `}+{puan}
    </Badge>
  );
}

/** Kupa ve alkış: haftalık jetonlar, kupa verme, şirket içi akış. */
export function TakdirPage({ yetki }: { yetki: Yetkim }) {
  const me = useApi<Me>("recognitions/me");
  const [kapsam, setKapsam] = useState<"herkes" | "ben">("herkes");
  const ilk = useApi<Feed>(`recognitions?limit=30${kapsam === "ben" ? `&kisi=${yetki.employee_id}` : ""}`);
  const [ek, setEk] = useState<Recognition[]>([]);
  const [devam, setDevam] = useState<string | null>(null);
  const [yukleniyor, setYukleniyor] = useState(false);
  useEffect(() => {
    setEk([]);
    setDevam(ilk.data?.devam ?? null);
  }, [ilk.data]);
  const reload = () => {
    me.reload();
    ilk.reload();
  };
  const dahaFazla = async () => {
    if (!devam) return;
    setYukleniyor(true);
    try {
      const s = await api<Feed>(`recognitions?limit=30&once=${devam}${kapsam === "ben" ? `&kisi=${yetki.employee_id}` : ""}`);
      setEk((x) => [...x, ...s.kupalar]);
      setDevam(s.devam);
    } finally {
      setYukleniyor(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Kupa ve alkış"
        description="Haftada 5 takdir jetonun var: her biri bir iş arkadaşına gerekçeli bir kupa. Kupalar şirket içinde herkese görünür; pazartesi yenilenir."
        bilgi={
          <>
            <p>
              Veren yerine SyncHUB yazan kupaları sistem verir: Soru Sor'da seçilen yanıt (Bilgelik), Merak sorusuna yanıt, Kahve Ruleti (Sinerji) ve teslim
              edilen Açık Görev.
            </p>
            <p>
              İK uygunsuz bir kupayı gerekçesiyle gizleyebilir: gizlenen kupa toplamlardan düşer, verenin jetonu geri gelmez. Gerekçeyi veren ve alan görür.
            </p>
          </>
        }
      >
        <RefreshButton onClick={reload} loading={me.loading || ilk.loading} />
      </PageHeader>
      <YildizRozeti />
      <Async state={me} skeleton={<div className="h-28" />}>
        {(m) => (
          <div className="mb-4 grid gap-3 sm:grid-cols-3">
            <Stat
              label="Bu haftaki jetonların"
              value={
                <span className="flex items-center gap-1" aria-label={`${m.kalan_jeton} / ${m.haftalik_jeton}`}>
                  {Array.from({ length: m.haftalik_jeton }, (_, i) => (
                    <Trophy key={i} size={20} className={i < m.kalan_jeton ? "text-warning-ink" : "text-ink-2/30"} />
                  ))}
                </span>
              }
              hint={m.kalan_jeton ? `${m.kalan_jeton} jeton kaldı · bir kişiye haftada en fazla ${m.kisi_basi_haftalik}` : "Bu haftakileri harcadın; pazartesi yenilenir"}
              bilgi="Hafta kendi saat diliminle pazartesi başlar. Harcanmayan jeton sonraki haftaya geçmez."
            />
            <Stat
              label="Aldığım kupalar"
              value={`${m.aldiklarim.toplam.adet} kupa · ${m.aldiklarim.toplam.puan} puan`}
              hint={`Bu ay ${m.aldiklarim.bu_ay.adet} kupa, ${m.aldiklarim.bu_ay.puan} puan`}
              bilgi={
                <>
                  <p>
                    Puan, kupaların kendi puanlarının toplamıdır; Başarı Puanı (BP) değildir. Her kupa ayrıca Başarı Puanına +{BP_KURALI.kupa} BP,
                    Bilgelik Kupası ise +{BP_KURALI.bilgelik} BP ekler.
                  </p>
                  <p>Kupa puanı ay sonu hakedişine kupa ödülü olarak girer: 100 puan = {100 * KUPA_PUANI_USD} USD.</p>
                </>
              }
            />
            <div className="flex flex-wrap content-start gap-1.5 rounded-xl bg-surface p-4 ring-1 ring-black/5 shadow-sm dark:ring-white/10">
              <div className="w-full text-xs font-medium text-ink-2">Aldıkların</div>
              {(Object.keys(KUPA) as Kupa[])
                .filter((k) => m.aldiklarim.kupa_basina[k] > 0)
                .map((k) => (
                  <Badge key={k} tone="neutral" icon={KUPA[k].icon}>
                    {KUPA[k].ad} × {m.aldiklarim.kupa_basina[k]}
                  </Badge>
                ))}
              {m.aldiklarim.toplam.adet === 0 && <span className="text-sm text-ink-2">Henüz kupa yok</span>}
            </div>
          </div>
        )}
      </Async>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <KupaVer me={me.data} onDone={reload} />
        <section>
          <div className="mb-3">
            <Segmented
              value={kapsam}
              onChange={setKapsam}
              options={[
                { value: "herkes", label: "Herkes" },
                { value: "ben", label: "Benim aldıklarım ve verdiklerim" },
              ]}
            />
          </div>
          <Async state={ilk}>
            {(d) => {
              const list = [...d.kupalar, ...ek];
              if (list.length === 0) return <Empty title="Henüz kupa yok" />;
              return (
                <div className="space-y-3">
                  {list.map((k) => (
                    <KupaKarti key={k.id} k={k} ik={can(yetki, "IK")} onHidden={reload} />
                  ))}
                  {devam && (
                    <div className="flex justify-center">
                      <Button onClick={() => void dahaFazla()} disabled={yukleniyor}>
                        {yukleniyor ? "Yükleniyor…" : "Daha eski kupalar"}
                      </Button>
                    </div>
                  )}
                </div>
              );
            }}
          </Async>
        </section>
      </div>
    </>
  );
}

function KupaVer({ me, onDone }: { me: Me | null; onDone: () => void }) {
  const people = useApi<People>("recognitions/people");
  const [alan, setAlan] = useState("");
  const [puan, setPuan] = useState<(typeof PUANLAR)[number]>(10);
  const [mesaj, setMesaj] = useState("");
  const a = useAction();
  const verilen = useMemo(() => new Map((me?.bu_hafta_verilen ?? []).map((v) => [v.employee_id, v.adet])), [me]);
  const kisiDolu = alan !== "" && (verilen.get(alan) ?? 0) >= (me?.kisi_basi_haftalik ?? 2);
  const jetonYok = me !== null && me.kalan_jeton === 0;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await a.run(async () => {
      await send("POST", "recognitions", { alan_id: alan, puan, mesaj });
      setMesaj("");
      setAlan("");
      onDone();
    }, "Kupa gönderildi");
  };
  return (
    <Card title="Kupa ver">
      <form onSubmit={submit} className="space-y-4 p-5">
        <Field label="Kime">
          <Select
            value={alan}
            onChange={setAlan}
            placeholder="Kişi seç"
            options={(people.data?.kisiler ?? []).map((p) => ({
              value: p.employee_id,
              label: [p.ad_soyad, p.birim, p.sehir].filter(Boolean).join(" · "),
            }))}
          />
        </Field>
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium">Kaç puan</legend>
          <div className="grid grid-cols-3 gap-2">
            {PUANLAR.map((p) => (
              <label
                key={p}
                className={cx(
                  "flex cursor-pointer items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium tabular-nums ring-1 ring-black/10 dark:ring-white/15",
                  puan === p && "bg-accent/8 ring-2 ring-accent",
                )}
              >
                <input type="radio" name="puan" checked={puan === p} onChange={() => setPuan(p)} />+{p}
              </label>
            ))}
          </div>
        </fieldset>
        <Field label="Neden" hint={`Ne yaptı, neye yaradı. En az 10 karakter; herkes görür. ${mesaj.trim().length}/500`}>
          <Textarea rows={3} maxLength={500} required value={mesaj} onChange={(e) => setMesaj(e.target.value)} />
        </Field>
        {kisiDolu && <Notice tone="info">Bu kişiye bu hafta {me?.kisi_basi_haftalik} kupa verdin; başka birini seç.</Notice>}
        {jetonYok && <Notice tone="info">Bu haftaki jetonlarını harcadın; pazartesi yenilenir.</Notice>}
        <Feedback a={a} />
        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={a.busy || !alan || mesaj.trim().length < 10 || kisiDolu || jetonYok}>
            {a.busy ? "Gönderiliyor…" : "Kupayı gönder"}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function KupaKarti({ k, ik, onHidden }: { k: Recognition; ik: boolean; onHidden: () => void }) {
  const [gizle, setGizle] = useState(false);
  const [gerekce, setGerekce] = useState("");
  const a = useAction();
  const veren = k.veren ? (k.veren.ad_soyad ?? "—") : "SyncHUB";
  const alan = k.alan.ad_soyad ?? "—";
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await a.run(async () => {
      await send("POST", `recognitions/${k.id}/hide`, { gerekce });
      onHidden();
    });
  };
  return (
    <article className={cx("rounded-xl bg-surface p-4 ring-1 ring-black/5 shadow-sm dark:ring-white/10", k.gizlendi && "opacity-70")}>
      <div className="flex items-start gap-3">
        <Avatar name={alan} size={36} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium">{alan}</span>
            {k.alan.sehir && <span className="text-xs text-ink-2">{k.alan.sehir}</span>}
            <KupaRozeti kupa={k.kupa} puan={k.puan} />
          </div>
          <p className="mt-1.5 text-sm whitespace-pre-line">{k.mesaj}</p>
          <div className="mt-1.5 text-xs text-ink-2">
            {veren}
            {k.veren?.sehir ? ` (${k.veren.sehir})` : ""} · <time dateTime={k.zaman}>{goreli(k.zaman)}</time>
          </div>
          {k.gizlendi && (
            <div className="mt-2">
              <Notice tone="critical">İK gizledi: {k.gizlendi.gerekce}</Notice>
            </div>
          )}
          {ik && !k.gizlendi && !gizle && (
            <button type="button" className="mt-2 text-xs text-ink-2 underline-offset-2 hover:text-critical-ink hover:underline" onClick={() => setGizle(true)}>
              Gizle
            </button>
          )}
          {gizle && !k.gizlendi && (
            <form onSubmit={submit} className="mt-3 space-y-2">
              <Field label="Gizleme gerekçesi" hint="En az 10 karakter. Veren ve alan görür; denetim kaydına yazılır. Geri alınmaz.">
                <Input required minLength={10} maxLength={500} value={gerekce} onChange={(e) => setGerekce(e.target.value)} autoFocus />
              </Field>
              <Feedback a={a} />
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setGizle(false)}>
                  Vazgeç
                </Button>
                <Button type="submit" variant="primary" disabled={a.busy || gerekce.trim().length < 10}>
                  Gizle
                </Button>
              </div>
            </form>
          )}
        </div>
      </div>
    </article>
  );
}
