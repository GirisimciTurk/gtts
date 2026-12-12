import type { BountiesResponse, Bounty, MyDeclarationsResponse, SabitUcret, WorkDeclaration } from "@gtts/api";
import { BP_KURALI, SP_PRIMI_USD, STORY_POINTS } from "@gtts/api";
import type { z } from "zod";
import { Ban, ChevronLeft, ChevronRight, FileClock, Hand, PackageCheck, Pencil, Send, Store, Trash2, Undo2 } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { send, useApi } from "../api";
import { Async, Badge, Button, Card, Empty, Field, Input, Notice, PageHeader, RefreshButton, Segmented, Select, Stat, Table, Td, Textarea, type Tone } from "../components/ui";
import { Feedback, useAction } from "../components/action";
import { gunEkle, tarihKisa, zamanDamgasi } from "../format";
import { pazarlamaciMi, serbestMi, type Yetkim } from "../manage";
import { git, hashParam } from "../nav";

type Mine = z.infer<typeof MyDeclarationsResponse>;
type Bounties = z.infer<typeof BountiesResponse>;
type Liste = "ACIK" | "BENIM" | "YAYIMLADIGIM" | "HEPSI";

export const BEYAN_DURUMU: Record<WorkDeclaration["durum"], { ad: string; tone: Tone }> = {
  TASLAK: { ad: "Taslak", tone: "neutral" },
  BEKLIYOR: { ad: "Onay bekliyor", tone: "info" },
  ONAYLANDI: { ad: "Onaylandı", tone: "good" },
  REDDEDILDI: { ad: "Reddedildi", tone: "critical" },
};
const ILAN_DURUMU: Record<Bounty["durum"], { ad: string; tone: Tone }> = {
  ACIK: { ad: "Açık", tone: "info" },
  ALINDI: { ad: "Üstlenildi", tone: "warning" },
  TESLIM_BEKLIYOR: { ad: "Teslim onay bekliyor", tone: "warning" },
  TAMAMLANDI: { ad: "Tamamlandı", tone: "good" },
  IPTAL: { ad: "İptal edildi", tone: "neutral" },
};

export const saatMetni = (dk: number) => `${(Math.round((dk / 60) * 100) / 100).toLocaleString("tr-TR")} sa`;
export const para = (tutar: number, birim: string) => new Intl.NumberFormat("tr-TR", { style: "currency", currency: birim }).format(tutar);
export function SpRozeti({ sp }: { sp: number | null }): ReactNode {
  return sp === null ? null : <Badge tone="info">{sp} SP</Badge>;
}
/** Kartın sabit ücreti (iş başına ücret): teslim onaylanınca hakedişe girer. */
export function UcretRozeti({ u }: { u: SabitUcret | null }): ReactNode {
  return u === null ? null : <Badge tone="good">Sabit ücret {para(u.tutar, u.para_birimi)}</Badge>;
}

// ───────────── İş beyanım (serbest uzman) ─────────────

export function BeyanPage() {
  const [hafta, setHafta] = useState<string | null>(hashParam("hafta"));
  const state = useApi<Mine>(`me/declarations${hafta ? `?hafta=${hafta}` : ""}`);
  const [duzenlenen, setDuzenlenen] = useState<WorkDeclaration | null>(null);
  const gonder = useAction();
  return (
    <>
      <PageHeader
        title="İş beyanım"
        description="Görev kartlarına çalıştığın süreyi ve teslim ettiğin işi beyan et. İzleme yok, beyan esastır; kart yoksa ödeme yok. Hafta gönderilince Pod Liderinin (Açık Görev kartında ilanı yayımlayanın) onayına düşer; onaylanan beyan hakedişine girer."
        bilgi={
          <>
            <p>
              Beyan bu haftaya ve önceki dört haftaya yazılır. Bir karta haftada tek beyan olur; aynı karta yeniden yazarsan onaylanmamış beyan güncellenir.
            </p>
            <p>Onaylanan saat, çalıştığın haftaya değil onaylandığı güne yazılır ve o ayın hakedişine girer.</p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(d) => {
          const taslak = d.beyanlar.filter((b) => b.durum === "TASLAK").length;
          const toplam = d.beyanlar.reduce((n, b) => n + b.dakika, 0);
          return (
            <>
              <div className="mb-4 flex flex-wrap items-center gap-2">
                <Button variant="ghost" onClick={() => { setDuzenlenen(null); setHafta(gunEkle(d.hafta, -7)); }}>
                  <ChevronLeft size={15} /> Önceki
                </Button>
                <div className="min-w-40 text-center font-medium">{tarihKisa(d.hafta)} haftası</div>
                <Button variant="ghost" disabled={d.hafta >= d.bu_hafta} onClick={() => { setDuzenlenen(null); setHafta(gunEkle(d.hafta, 7)); }}>
                  Sonraki <ChevronRight size={15} />
                </Button>
                {!d.yazilabilir && <Badge tone="neutral">Bu haftaya beyan yazılmaz</Badge>}
              </div>
              <div className="mb-6 grid gap-4 sm:grid-cols-3">
                <Stat label="Beyan edilen süre" value={saatMetni(toplam)} hint={`${d.beyanlar.length} kart`} />
                <Stat
                  label="Teslim"
                  value={d.beyanlar.filter((b) => b.teslim).length}
                  hint="Teslim beyanı fikri mülkiyet devri onayı ister"
                  bilgi={`Onaylanan teslim kartı tamamlar; story point'i Başarı Puanına (SP başına ${BP_KURALI.story_point} BP) ve hakedişine (SP başına ${SP_PRIMI_USD} USD) girer. Sabit ücretli kartta story point primi yerine kartın ücreti ödenir. Teslimi onaylanan karta yeni beyan yazılmaz.`}
                />
                <Stat
                  label="Onaylanan"
                  value={saatMetni(d.beyanlar.filter((b) => b.durum === "ONAYLANDI").reduce((n, b) => n + b.dakika, 0))}
                  bilgi={`Onaylanan saat saatlik ücretinle hakedişine, saat başına ${BP_KURALI.saat} BP olarak Başarı Puanına girer. Sabit ücretli kartın saati kayıt içindir, ayrıca ödenmez.`}
                />
              </div>
              <div className="grid gap-6 lg:grid-cols-[22rem_1fr]">
                {d.yazilabilir ? (
                  <BeyanFormu
                    key={`${d.hafta}-${duzenlenen?.id ?? "yeni"}`}
                    veri={d}
                    duzenlenen={duzenlenen}
                    onDone={() => {
                      setDuzenlenen(null);
                      state.reload();
                    }}
                  />
                ) : (
                  <Card>
                    <Empty title="Bu haftaya beyan yazılmaz">Beyan bu haftaya ve önceki dört haftaya yazılır.</Empty>
                  </Card>
                )}
                <div className="space-y-4">
                  <Card
                    title="Beyanlar"
                    bilgi="Taslaklar Haftayı gönder'e basana kadar onaya gitmez. Gönderilen ya da reddedilen beyanı düzenlersen taslağa döner; yeniden göndermelisin. Ret gerekçesi bildirimle gelir; onaylanan beyan düzenlenemez, silinemez."
                    action={
                      taslak > 0 && (
                        <Button
                          variant="primary"
                          disabled={gonder.busy}
                          onClick={() =>
                            void gonder
                              .run(() => send("POST", "me/declarations/submit", { hafta: d.hafta }), `${taslak} beyan Pod Liderinin onayına gönderildi`)
                              .then((ok) => ok && state.reload())
                          }
                        >
                          <Send size={14} /> Haftayı gönder
                        </Button>
                      )
                    }
                  >
                    {d.beyanlar.length === 0 ? (
                      <Empty title="Bu hafta beyan yok">Soldan bir kart seç, süreyi ya da teslimi yaz.</Empty>
                    ) : (
                      <Table stack head={["Kart", "Süre", "Teslim", "Durum", ""]}>
                        {d.beyanlar.map((b) => (
                          <BeyanSatiri key={b.id} b={b} onEdit={() => setDuzenlenen(b)} onChanged={state.reload} />
                        ))}
                      </Table>
                    )}
                    <div className="mt-3">
                      <Feedback a={gonder} />
                    </div>
                  </Card>
                </div>
              </div>
            </>
          );
        }}
      </Async>
    </>
  );
}

function BeyanSatiri({ b, onEdit, onChanged }: { b: WorkDeclaration; onEdit: () => void; onChanged: () => void }) {
  const a = useAction();
  const durum = BEYAN_DURUMU[b.durum];
  return (
    <tr>
      <Td className="font-medium">
        <div className="flex flex-wrap items-center gap-1.5">
          {b.gorev.baslik} <SpRozeti sp={b.story_point ?? b.gorev.story_point} /> <UcretRozeti u={b.sabit_ucret ?? b.gorev.sabit_ucret} />
          {b.gorev.acik_gorev_id && <Badge tone="warning">Açık görev</Badge>}
        </div>
        {b.not_metni && <div className="mt-0.5 text-xs font-normal text-ink-2">{b.not_metni}</div>}
      </Td>
      <Td label="Süre" className="tabular whitespace-nowrap">{b.dakika ? saatMetni(b.dakika) : "—"}</Td>
      <Td label="Teslim">{b.teslim ? <Badge tone="good">Teslim</Badge> : "—"}</Td>
      <Td label="Durum">
        <Badge tone={durum.tone}>{durum.ad}</Badge>
        {b.red_gerekcesi && (
          <div className="mt-1 max-w-64 text-xs text-critical-ink">
            {b.karar_veren?.ad_soyad}: {b.red_gerekcesi}
          </div>
        )}
      </Td>
      <Td className="text-right whitespace-nowrap">
        {b.durum !== "ONAYLANDI" && (
          <>
            <Button variant="ghost" onClick={onEdit}>
              <Pencil size={14} /> Düzenle
            </Button>
            <Button variant="ghost" disabled={a.busy} onClick={() => void a.run(() => send("DELETE", `me/declarations/${b.id}`)).then((ok) => ok && onChanged())}>
              <Trash2 size={14} /> Sil
            </Button>
          </>
        )}
        {a.error && <div className="text-xs text-critical-ink">{a.error}</div>}
      </Td>
    </tr>
  );
}

function BeyanFormu({ veri, duzenlenen, onDone }: { veri: Mine; duzenlenen: WorkDeclaration | null; onDone: () => void }) {
  const bos = { task_id: "", saat: "", teslim: false, not_metni: "" };
  const [f, setF] = useState(
    duzenlenen
      ? { task_id: duzenlenen.gorev.id, saat: duzenlenen.dakika ? String(duzenlenen.dakika / 60).replace(".", ",") : "", teslim: duzenlenen.teslim, not_metni: duzenlenen.not_metni }
      : bos,
  );
  const [ip, setIp] = useState(false);
  const a = useAction();
  const kartlar = veri.kartlar.map((k) => ({
    value: k.id,
    label: `${k.baslik}${k.story_point ? ` · ${k.story_point} SP` : ""}${k.sabit_ucret ? ` · ${para(k.sabit_ucret.tutar, k.sabit_ucret.para_birimi)}` : ""}${k.acik_gorev_id ? " · açık görev" : ""}`,
  }));
  if (duzenlenen && !kartlar.some((k) => k.value === duzenlenen.gorev.id)) kartlar.unshift({ value: duzenlenen.gorev.id, label: duzenlenen.gorev.baslik });
  const ucret = veri.kartlar.find((k) => k.id === f.task_id)?.sabit_ucret ?? (duzenlenen?.gorev.id === f.task_id ? duzenlenen.gorev.sabit_ucret : null);
  const dakika = Math.round((Number(f.saat.replace(",", ".")) || 0) * 60);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await a.run(
      () =>
        send("POST", "me/declarations", {
          task_id: f.task_id,
          // Düzenlenen beyan kendi haftasına yazılır.
          hafta: duzenlenen?.hafta ?? veri.hafta,
          dakika,
          teslim: f.teslim,
          not_metni: f.not_metni,
          ...(f.teslim ? { ip_devri_surum: veri.ip_devri.surum } : {}),
        }),
      "Taslağa kaydedildi; hafta bitince göndermeyi unutma",
    );
    if (ok) {
      setF(bos);
      setIp(false);
      onDone();
    }
  };
  return (
    <Card title={duzenlenen ? "Beyanı düzenle" : "Beyan yaz"}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="Görev kartı" hint="Kart yoksa ödeme yok: Pod Liderinden kart iste ya da Açık Görev Pazarından iş üstlen.">
          <Select value={f.task_id} onChange={(v) => setF({ ...f, task_id: v })} options={kartlar} placeholder="Kart seç" disabled={Boolean(duzenlenen)} />
        </Field>
        {ucret && (
          <Notice tone="info">
            Bu kart sabit ücretli: {para(ucret.tutar, ucret.para_birimi)}. Teslimin onaylanınca bu tutar hakedişine girer; bu karta yazdığın saat kayıt içindir,
            ayrıca ödenmez.
          </Notice>
        )}
        <Field label="Süre (saat)" hint="Bu hafta bu kartta çalıştığın süre; yalnızca teslim beyanında boş kalabilir.">
          <Input inputMode="decimal" value={f.saat} placeholder="Ör. 6,5" onChange={(e) => setF({ ...f, saat: e.target.value })} />
        </Field>
        <label className="flex items-start gap-2 rounded-lg p-3 ring-1 ring-black/10 dark:ring-white/10">
          <input type="checkbox" className="mt-1" checked={f.teslim} onChange={(e) => setF({ ...f, teslim: e.target.checked })} />
          <span>
            <span className="font-medium">İşi teslim ettim</span>
            <span className="block text-xs text-ink-2">
              Onaylanınca kart tamamlanır, story point'i puanına girer{ucret ? `, sabit ücreti (${para(ucret.tutar, ucret.para_birimi)}) hakedişine yazılır` : ""}.
            </span>
          </span>
        </label>
        {f.teslim && (
          <div className="space-y-2 rounded-lg bg-warning/10 p-3 text-sm">
            <div className="font-medium">Fikri mülkiyet devri ({veri.ip_devri.surum})</div>
            <p className="text-ink-2">{veri.ip_devri.metin}</p>
            <label className="flex items-center gap-2 font-medium">
              <input type="checkbox" checked={ip} onChange={(e) => setIp(e.target.checked)} /> Okudum, onaylıyorum
            </label>
          </div>
        )}
        <Field label="Not">
          <Textarea rows={2} maxLength={1000} value={f.not_metni} placeholder="İsteğe bağlı: ne yaptın" onChange={(e) => setF({ ...f, not_metni: e.target.value })} />
        </Field>
        <div className="flex justify-end gap-2">
          {duzenlenen && (
            <Button onClick={onDone}>
              <Undo2 size={14} /> Vazgeç
            </Button>
          )}
          <Button type="submit" variant="primary" disabled={a.busy || !f.task_id || (dakika <= 0 && !f.teslim) || (f.teslim && !ip)}>
            <FileClock size={14} /> Taslağa kaydet
          </Button>
        </div>
        <Feedback a={a} />
      </form>
    </Card>
  );
}

// ───────────── Açık Görev Pazarı ─────────────

export function PazarPage({ yetki }: { yetki: Yetkim }) {
  const serbest = serbestMi(yetki);
  // Serbest uzman ve tam zamanlı üstlenir (12 Aralık 2026); dış pazarlamacı yalnızca görür.
  const ustlenir = !pazarlamaciMi(yetki);
  const [liste, setListe] = useState<Liste>(ustlenir ? "ACIK" : "HEPSI");
  const state = useApi<Bounties>(`bounties?liste=${liste}`);
  const yayimlayabilir = state.data?.yayimlayabilir ?? false;
  const secenekler: { value: Liste; label: string }[] = [
    { value: "ACIK", label: "Açık ilanlar" },
    ...(ustlenir ? [{ value: "BENIM" as const, label: "Üstlendiklerim" }] : []),
    ...(yayimlayabilir ? [{ value: "YAYIMLADIGIM" as const, label: "Yayımladıklarım" }] : []),
    { value: "HEPSI", label: "Tümü" },
  ];
  return (
    <>
      <PageHeader
        title="Açık Görev Pazarı"
        description="Acil ya da ek işler. Pod Liderleri ödül ve story point ile yayımlar; çalışanlar ve serbest uzmanlar tek tıkla üstlenir. Yayımlayan teslimi onaylayınca ödül hakedişe girer ve Açık Görev Kupası (+20) verilir."
        bilgi={
          <>
            <p>
              İlanları şirket içinde herkes görür; birim yöneticileri ve görev atama yetkisi olanlar yayımlar. Bir ilanı tek kişi üstlenir; son tarihi geçen
              ilan ve kendi yayımladığın iş üstlenilmez.
            </p>
            <p>
              Tam zamanlı çalışan işi bitince “Teslim et”e basar ya da Bugünüm'deki Günlük işlerim'de kartı işaretler; ödül hakedişine performans primi
              olarak girer, işin hakları iş sözleşmesiyle zaten şirkettedir. Serbest uzman teslimi İş beyanım ekranından, fikri mülkiyet devri onayıyla
              yapar; ödül hizmet bedeline eklenir.
            </p>
            <p>
              Teslim beyan edilmeden ve onay bekleyen bir beyan yokken üstlenen vazgeçebilir: kart iptal olur, ilan yeniden açılır, yayımlayana bildirim gider.
              Yayımlayan da bu aşamada ilanı iptal edebilir; üstlenilmişse üstlenene bildirim gider.
            </p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      {yayimlayabilir && <IlanFormu onDone={() => (liste === "ACIK" || liste === "YAYIMLADIGIM" || liste === "HEPSI" ? state.reload() : setListe("YAYIMLADIGIM"))} />}
      <div className="mb-4">
        <Segmented value={liste} onChange={setListe} options={secenekler} />
      </div>
      <Async state={state}>
        {(d) =>
          d.ilanlar.length === 0 ? (
            <Card>
              <Empty title={liste === "ACIK" ? "Şu an açık ilan yok" : "İlan yok"}>
                {liste === "ACIK" && "Pod Liderleri yeni bir iş yayımladığında burada görünür."}
              </Empty>
            </Card>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {d.ilanlar.map((b) => (
                <IlanKarti key={b.id} b={b} serbest={serbest} onChanged={state.reload} onClaimed={() => (liste === "BENIM" ? state.reload() : setListe("BENIM"))} />
              ))}
            </div>
          )
        }
      </Async>
    </>
  );
}

function IlanKarti({ b, serbest, onChanged, onClaimed }: { b: Bounty; serbest: boolean; onChanged: () => void; onClaimed: () => void }) {
  const a = useAction();
  const durum = ILAN_DURUMU[b.durum];
  const yap = (yol: string, ok: string) => void a.run(() => send("POST", `bounties/${b.id}/${yol}`), ok).then((r) => r && (yol === "claim" ? onClaimed() : onChanged()));
  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="font-semibold">{b.baslik}</div>
          <div className="mt-0.5 text-xs text-ink-2">
            {b.yayimlayan.ad_soyad}
            {b.yayimlayan.sehir && ` · ${b.yayimlayan.sehir}`} · {zamanDamgasi(b.zaman)}
          </div>
        </div>
        <Badge tone={durum.tone}>{durum.ad}</Badge>
      </div>
      {b.aciklama && <p className="mt-3 text-sm whitespace-pre-line text-ink-2">{b.aciklama}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
        <Badge tone="good">{para(b.odul, b.para_birimi)}</Badge>
        <SpRozeti sp={b.story_point} />
        {b.son_tarih && <Badge tone="neutral">Son tarih {tarihKisa(b.son_tarih)}</Badge>}
        {b.alan && !b.benim && (
          <span className="text-xs text-ink-2">
            Üstlenen: {b.alan.ad_soyad}
            {b.alan.sehir && ` · ${b.alan.sehir}`}
          </span>
        )}
      </div>
      {b.benim && b.durum === "ALINDI" && (
        <div className="mt-3">
          {serbest ? (
            <Notice tone="info">
              Bu iş senin. Kart İş beyanım ekranında: süreyi ve teslimi oradan beyan et.{" "}
              <button type="button" className="font-medium underline" onClick={() => git("beyan")}>
                İş beyanıma git
              </button>
            </Notice>
          ) : (
            <Notice tone="info">
              Bu iş senin. Kart Bugünüm'de açık işlerinde; bitince “Teslim et”e bas ya da Günlük işlerim'de işaretle.{" "}
              <button type="button" className="font-medium underline" onClick={() => git("bugun")}>
                Bugünüm'e git
              </button>
            </Notice>
          )}
        </div>
      )}
      {b.benim && b.durum === "TESLIM_BEKLIYOR" && !serbest && (
        <div className="mt-3">
          <Notice tone="info">Teslim ettin; {b.yayimlayan.ad_soyad ?? "yayımlayan"} onaylayınca kart tamamlanır, ödül ve Açık Görev Kupası gelir.</Notice>
        </div>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        {b.ustlenebilir && (
          <Button variant="primary" disabled={a.busy} onClick={() => yap("claim", serbest ? "İş senin; kartı İş beyanım ekranında" : "İş senin; kart Bugünüm'de açık işlerinde")}>
            <Hand size={14} /> Üstlen
          </Button>
        )}
        {b.benim && b.durum === "ALINDI" && !serbest && (
          <Button variant="primary" disabled={a.busy} onClick={() => yap("deliver", "Teslim ettin; yayımlayanın onayına gitti")}>
            <PackageCheck size={14} /> Teslim et
          </Button>
        )}
        {b.benim && b.durum === "TESLIM_BEKLIYOR" && !serbest && (
          <Button disabled={a.busy} onClick={() => yap("withdraw", "Teslimi geri çektin")}>
            <Undo2 size={14} /> Teslimi geri çek
          </Button>
        )}
        {b.benim && b.durum === "ALINDI" && (
          <Button disabled={a.busy} onClick={() => yap("release", "Vazgeçtin; ilan yeniden açıldı")}>
            <Undo2 size={14} /> Vazgeç
          </Button>
        )}
        {b.yayimladim && (b.durum === "ACIK" || b.durum === "ALINDI") && (
          <Button variant="ghost" disabled={a.busy} onClick={() => yap("cancel", "İlan iptal edildi")}>
            <Ban size={14} /> İptal et
          </Button>
        )}
      </div>
      <div className="mt-2">
        <Feedback a={a} />
      </div>
    </Card>
  );
}

function IlanFormu({ onDone }: { onDone: () => void }) {
  const bos = { baslik: "", aciklama: "", story_point: "3", odul: "", para_birimi: "USD", son_tarih: "" };
  const [f, setF] = useState(bos);
  const a = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await a.run(
      () =>
        send("POST", "bounties", {
          id: crypto.randomUUID(),
          baslik: f.baslik,
          aciklama: f.aciklama,
          story_point: Number(f.story_point),
          odul: Number(f.odul.replace(",", ".")),
          para_birimi: f.para_birimi,
          ...(f.son_tarih ? { son_tarih: f.son_tarih } : {}),
        }),
      "İlan yayımlandı; şirkette herkes görüyor",
    );
    if (ok) {
      setF(bos);
      onDone();
    }
  };
  return (
    <Card className="mb-6" title="İlan yayımla">
      <form onSubmit={submit} className="grid gap-3 md:grid-cols-[1fr_8rem_9rem_7rem_10rem]">
        <Field label="İş">
          <Input required minLength={5} maxLength={200} value={f.baslik} placeholder="Ör. Ödeme sağlayıcısı entegrasyonu" onChange={(e) => setF({ ...f, baslik: e.target.value })} />
        </Field>
        <Field label="Story point">
          <Select value={f.story_point} onChange={(v) => setF({ ...f, story_point: v })} options={STORY_POINTS.map((n) => ({ value: String(n), label: `${n} SP` }))} />
        </Field>
        <Field label="Ödül">
          <Input required inputMode="decimal" value={f.odul} placeholder="150" onChange={(e) => setF({ ...f, odul: e.target.value })} />
        </Field>
        <Field label="Para birimi">
          <Select value={f.para_birimi} onChange={(v) => setF({ ...f, para_birimi: v })} options={["USD", "EUR", "TRY"].map((p) => ({ value: p, label: p }))} />
        </Field>
        <Field label="Son tarih">
          <Input type="date" value={f.son_tarih} onChange={(e) => setF({ ...f, son_tarih: e.target.value })} />
        </Field>
        <Field label="Açıklama" className="md:col-span-5">
          <Textarea rows={2} maxLength={4000} value={f.aciklama} placeholder="Beklenen çıktı, teslim biçimi, bağlantılar" onChange={(e) => setF({ ...f, aciklama: e.target.value })} />
        </Field>
        <div className="flex items-center justify-between gap-3 md:col-span-5">
          <div className="text-xs text-ink-2">Çalışanlar ve serbest uzmanlar üstlenir; teslimi sen onaylarsın. Tam zamanlıya ödül performans primi olarak ödenir.</div>
          <Button type="submit" variant="primary" disabled={a.busy || f.baslik.trim().length < 5 || !f.odul}>
            <Store size={14} /> Yayımla
          </Button>
        </div>
        <div className="md:col-span-5">
          <Feedback a={a} />
        </div>
      </form>
    </Card>
  );
}
