import type {
  BountiesResponse,
  MerakCurrent,
  MyAchievementsResponse,
  QuestionsResponse,
  RecognitionsMeResponse,
  RecognitionsResponse,
  TasksResponse,
  WorkResponse,
} from "@gtts/api";
import type { z } from "zod";
import { CalendarPlus, ChevronRight, Hand } from "lucide-react";
import { useState, type ReactNode } from "react";
import { send, useApi } from "../api";
import { useAction } from "../components/action";
import { Badge, Button, Card, Meter, Notice } from "../components/ui";
import { bugun, goreli, tarihKisa } from "../format";
import type { Yetkim } from "../manage";
import { git } from "../nav";
import { KADEME } from "./basari";
import { para } from "./is";
import { KUPA } from "./takdir";

/**
 * Bugünüm'ün işi öne alan kartları (11 Aralık 2026): açık işler, Başarı Puanı ve kupalar, sorular. Masaüstü ana
 * penceresindekiyle aynı içerik (agent/crates/gtts-ui/ui/durum.js). Yardımcı kartlardır: yüklenemezse görünmezler.
 */
type Work = WorkResponse;
type Kupa = keyof typeof KUPA;

const Git = ({ ekran, children, params }: { ekran: string; children: string; params?: Record<string, string> }) => (
  <button type="button" onClick={() => git(ekran, params)} className="inline-flex shrink-0 items-center text-xs font-medium text-accent hover:underline">
    {children} <ChevronRight size={13} />
  </button>
);

const ACIK_IS_SINIRI = 5;

/** Kişiye atanmış, tamamlanmamış ama bugünün listesinde olmayan görevler ve Açık Görev Pazarı'ndaki son ilanlar. */
export function AcikIslerKarti({ yetki, work, onWork }: { yetki: Yetkim; work: Work; onWork: (w: Work) => void }) {
  const gorevler = useApi<z.infer<typeof TasksResponse>>(`tasks?durum=ACIK&atanan_id=${yetki.employee_id}`);
  const ilanlar = useApi<z.infer<typeof BountiesResponse>>("bounties?liste=ACIK&limit=3");
  const [hepsi, setHepsi] = useState(false);
  const a = useAction();
  if (!gorevler.data) return null;
  const bugunku = new Set(work.isler.map((i) => i.task_id));
  const bekleyen = gorevler.data.gorevler.filter((g) => !bugunku.has(g.id));
  const alinir = work.plan_girildi && !work.gun_kapali;
  const pazar = ilanlar.data?.ilanlar ?? [];
  const ustlen = (id: string) =>
    void a.run(async () => {
      await send("POST", `bounties/${id}/claim`);
      ilanlar.reload();
      gorevler.reload(); // kart açık işlere düşer
    });
  return (
    <Card
      title="Açık işler"
      action={<Git ekran="gorevler">Görevler</Git>}
      bilgi="Sana atanmış ama bugünün listesinde olmayan görevler. “Bugüne al” işi bugünün planına ekler; akşam raporunda da görünür."
    >
      {bekleyen.length === 0 && <div className="text-sm text-ink-2">Bekleyen başka işin yok.</div>}
      <ul className="-my-2 divide-y divide-hairline">
        {(hepsi ? bekleyen : bekleyen.slice(0, ACIK_IS_SINIRI)).map((g) => (
          <li key={g.id} className="flex min-h-11 items-center gap-3 py-2 text-sm">
            <span className="min-w-0 flex-1">
              {g.baslik}{" "}
              {g.acik_gorev_id ? <Badge tone="warning">Açık görev</Badge> : g.atandi && <Badge tone="info">{g.olusturan.ad_soyad ?? "Yönetici"} atadı</Badge>}
            </span>
            {alinir && (
              <Button disabled={a.busy} onClick={() => void a.run(async () => onWork(await send<Work>("POST", `me/day/${work.tarih}/work/${g.id}`)))}>
                <CalendarPlus size={14} /> Bugüne al
              </Button>
            )}
          </li>
        ))}
      </ul>
      {bekleyen.length > ACIK_IS_SINIRI && (
        <button type="button" onClick={() => setHepsi(!hepsi)} className="mt-3 text-xs font-medium text-accent hover:underline">
          {hepsi ? "Daha az göster" : `Hepsini göster (${bekleyen.length})`}
        </button>
      )}
      {a.error && <div className="mt-3"><Notice tone="critical">{a.error}</Notice></div>}
      {pazar.length > 0 && (
        <div className="mt-4 border-t border-hairline pt-3">
          <div className="mb-1 flex items-center justify-between gap-2 text-xs text-ink-2">
            Açık Görev Pazarı: ödüllü ek işler
            <Git ekran="pazar">Pazar</Git>
          </div>
          <ul className="space-y-1.5 text-sm">
            {pazar.map((b) => (
              <li key={b.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <span className="min-w-0">
                  {b.baslik}
                  {b.son_tarih && <span className="text-xs text-ink-2"> · son tarih {tarihKisa(b.son_tarih)}</span>}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {b.odul > 0 && <Badge tone="good">{para(b.odul, b.para_birimi)}</Badge>}
                  <Badge tone="neutral">{b.story_point} SP</Badge>
                  {b.ustlenebilir && (
                    <Button disabled={a.busy} onClick={() => ustlen(b.id)}>
                      <Hand size={14} /> Üstlen
                    </Button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

/** Bu ayın Başarı Puanı, sonraki kademe, alınan kupalar ve son kupanın mesajı. */
export function BasariKarti({ yetki }: { yetki: Yetkim }) {
  const bp = useApi<z.infer<typeof MyAchievementsResponse>>("me/achievements");
  const ben = useApi<z.infer<typeof RecognitionsMeResponse>>("recognitions/me");
  const son = useApi<z.infer<typeof RecognitionsResponse>>(`recognitions?kisi=${yetki.employee_id}&limit=20`);
  if (!bp.data || !ben.data) return null;
  const d = bp.data;
  const bugunku = d.gunler.find((g) => g.gun === bugun())?.bp ?? 0;
  const raf = (Object.entries(ben.data.aldiklarim.kupa_basina) as [Kupa, number][]).filter(([, n]) => n > 0).sort((x, y) => y[1] - x[1]);
  const kupa = son.data?.kupalar.find((k) => k.alan.employee_id === yetki.employee_id && !k.gizlendi);
  return (
    <Card title="Başarı Puanım" action={<Git ekran="basari">Döküm</Git>}>
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="text-3xl font-semibold tracking-tight">{d.toplam_bp.toLocaleString("tr-TR")}</span>
        <span className="text-sm text-ink-2">bu ay</span>
        {d.kademe && <Badge tone={KADEME[d.kademe].tone} icon={KADEME[d.kademe].icon}>{KADEME[d.kademe].ad}</Badge>}
        {bugunku > 0 && <Badge tone="good">bugün +{bugunku.toLocaleString("tr-TR")}</Badge>}
      </div>
      <div className="mt-2 space-y-1.5 text-xs text-ink-2">
        <Meter value={d.sonraki ? d.toplam_bp / d.sonraki.esik : 1} />
        <div>{d.sonraki ? `${KADEME[d.sonraki.kademe].ad} kademesine ${d.sonraki.kalan.toLocaleString("tr-TR")} puan kaldı` : "En yüksek kademedesin"}</div>
      </div>
      <div className="mt-4 flex items-center justify-between gap-2 border-t border-hairline pt-3">
        <h3 className="text-sm font-semibold">Kupalarım</h3>
        <Git ekran="takdir">Kupa ver</Git>
      </div>
      {raf.length === 0 ? (
        <div className="mt-1 text-sm text-ink-2">Henüz kupan yok; iş arkadaşların sana kupa verince burada görünür.</div>
      ) : (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {raf.map(([k, n]) => (
            <Badge key={k} tone="warning" icon={KUPA[k].icon}>
              {n} {KUPA[k].ad}
            </Badge>
          ))}
        </div>
      )}
      {kupa && (
        <blockquote className="mt-3 border-l-2 border-warning pl-3 text-sm">
          {kupa.mesaj}
          <footer className="mt-0.5 text-xs text-ink-2">{[kupa.veren?.ad_soyad, KUPA[kupa.kupa].ad, goreli(kupa.zaman)].filter(Boolean).join(" · ")}</footer>
        </blockquote>
      )}
    </Card>
  );
}

/** Haftanın Merak Sorusu ve yanıt bekleyen son sorular (yoksa son sorular); tıklayınca Soru Sor'da açılır. */
export function SorularKarti() {
  const merak = useApi<z.infer<typeof MerakCurrent>>("questions/merak");
  const yanitsiz = useApi<z.infer<typeof QuestionsResponse>>("questions?durum=yanitsiz&limit=3");
  const bosMu = yanitsiz.data?.sorular.length === 0;
  const son = useApi<z.infer<typeof QuestionsResponse>>(bosMu ? "questions?limit=3" : null);
  if (!yanitsiz.data) return null;
  const sorular = bosMu ? (son.data?.sorular ?? []) : yanitsiz.data.sorular;
  const m = merak.data?.soru ? merak.data : null;
  const satir = (id: string, baslik: string, alt: string, etiket: ReactNode) => (
    <li key={id}>
      <button type="button" onClick={() => git("soru-sor", { soru: id })} className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-lg px-2 py-2 text-left text-sm hover:bg-ink/5">
        <span className="min-w-0 flex-1">
          {baslik}
          <span className="block text-xs text-ink-2">{alt}</span>
        </span>
        {etiket}
      </button>
    </li>
  );
  return (
    <Card title="Sorular" action={<Git ekran="soru-sor">Soru sor</Git>}>
      {!m && sorular.length === 0 ? (
        <div className="text-sm text-ink-2">Henüz soru yok; ilkini sen sor.</div>
      ) : (
        <ul className="-my-2">
          {m && satir(m.soru!.id, m.soru!.baslik, "Haftanın Merak Sorusu", m.katildin ? <Badge tone="good">katıldın</Badge> : <Badge tone="info">yanıtla +{m.puan}</Badge>)}
          {sorular.map((s) =>
            satir(s.id, s.baslik, s.benim ? "Senin sorun" : (s.soran?.ad_soyad ?? "Anonim"), s.yanit_sayisi ? <Badge tone="neutral">{s.yanit_sayisi} yanıt</Badge> : <Badge tone="warning">yanıt bekliyor</Badge>),
          )}
        </ul>
      )}
    </Card>
  );
}
