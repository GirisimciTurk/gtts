import type { Kupa, Recognition, RecognitionPeopleResponse, RecognitionsMeResponse, RecognitionsResponse } from "@gtts/api";
import { BP_KURALI, KUPA_PUANI_USD } from "@gtts/api";
import type { z } from "zod";
import { BookOpen, Handshake, LifeBuoy, Lightbulb, Sparkles, Target, Trophy, Wrench } from "lucide-react";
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
type KisiKupa = Extract<Kupa, "SORUN_COZME" | "INOVASYON" | "KRIZ">;

/** Kupa adları, puanları ve simgeleri (sunucudaki KUPA_PUANI ile aynı; zod şemaları panele girmesin diye kopya). */
export const KUPA = {
  SORUN_COZME: { ad: "Sorun Çözme", puan: 10, icon: <Wrench size={14} />, aciklama: "Bir sorunu çözdü, birinin işini açtı" },
  INOVASYON: { ad: "İnovasyon", puan: 15, icon: <Lightbulb size={14} />, aciklama: "Yeni bir yol, araç ya da fikir getirdi" },
  KRIZ: { ad: "Kriz Kurtarma", puan: 25, icon: <LifeBuoy size={14} />, aciklama: "Acil bir durumda işi kurtardı" },
  BILGELIK: { ad: "Bilgelik", puan: 15, icon: <BookOpen size={14} />, aciklama: "Soru Sor'da aydınlatıcı yanıt" },
  MERAK: { ad: "Merak", puan: 10, icon: <Sparkles size={14} />, aciklama: "Haftanın Merak Sorusuna katıldı" },
  SINERJI: { ad: "Sinerji", puan: 10, icon: <Handshake size={14} />, aciklama: "Kahve eşleştiricide tanıştı" },
  ACIK_GOREV: { ad: "Açık Görev", puan: 20, icon: <Target size={14} />, aciklama: "Açık Görev Pazarından üstlendiği işi teslim etti" },
} satisfies Record<Kupa, { ad: string; puan: number; icon: ReactNode; aciklama: string }>;

const KISI_KUPALARI: KisiKupa[] = ["SORUN_COZME", "INOVASYON", "KRIZ"];

export function KupaRozeti({ kupa }: { kupa: Kupa }) {
  const k = KUPA[kupa];
  return (
    <Badge tone={kupa === "KRIZ" ? "warning" : kupa === "INOVASYON" ? "good" : "info"} icon={k.icon}>
      {k.ad} +{k.puan}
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
              <div className="w-full text-xs font-medium text-ink-2">Kupa türüne göre</div>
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
  const [kupa, setKupa] = useState<KisiKupa>("SORUN_COZME");
  const [mesaj, setMesaj] = useState("");
  const a = useAction();
  const verilen = useMemo(() => new Map((me?.bu_hafta_verilen ?? []).map((v) => [v.employee_id, v.adet])), [me]);
  const kisiDolu = alan !== "" && (verilen.get(alan) ?? 0) >= (me?.kisi_basi_haftalik ?? 2);
  const jetonYok = me !== null && me.kalan_jeton === 0;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await a.run(async () => {
      await send("POST", "recognitions", { alan_id: alan, kupa, mesaj });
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
        <fieldset className="space-y-2">
          <legend className="mb-1.5 text-sm font-medium">Kupa</legend>
          {KISI_KUPALARI.map((k) => (
            <label
              key={k}
              className={cx(
                "flex cursor-pointer items-start gap-2.5 rounded-lg px-3 py-2 ring-1 ring-black/10 dark:ring-white/15",
                kupa === k && "bg-accent/8 ring-2 ring-accent",
              )}
            >
              <input type="radio" name="kupa" className="mt-1" checked={kupa === k} onChange={() => setKupa(k)} />
              <span>
                <span className="flex items-center gap-1.5 text-sm font-medium">
                  {KUPA[k].icon} {KUPA[k].ad} <span className="text-ink-2">+{KUPA[k].puan}</span>
                </span>
                <span className="block text-xs text-ink-2">{KUPA[k].aciklama}</span>
              </span>
            </label>
          ))}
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
            <KupaRozeti kupa={k.kupa} />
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
