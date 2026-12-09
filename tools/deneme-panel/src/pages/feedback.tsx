import type { AdminIssueReportsResponse } from "@gtts/api";
import type { z } from "zod";
import { CircleCheck, Laptop, PanelsTopLeft } from "lucide-react";
import { useState } from "react";
import { send, useApi } from "../api";
import { Feedback, useAction } from "../components/action";
import { Async, Badge, Button, Card, Drawer, Empty, Field, Notice, PageHeader, RefreshButton, Segmented } from "../components/ui";
import { goreli, zamanDamgasi } from "../format";

type Reports = z.infer<typeof AdminIssueReportsResponse>;
type Report = Reports["bildirimler"][number];

const PLATFORM = { windows: "Windows", linux: "Linux", macos: "macOS" } as const;

/** Panelden sorun bildirimi: açıklama ve (isteğe bağlı) tarayıcı bilgisi sistem yöneticisine gider. */
export function FeedbackDrawer({ open, onClose, sayfa }: { open: boolean; onClose: () => void; sayfa: string }) {
  const [aciklama, setAciklama] = useState("");
  const [tanilama, setTanilama] = useState(true);
  const [gitti, setGitti] = useState(false);
  const a = useAction();

  const kapat = () => {
    onClose();
    if (gitti) {
      setAciklama("");
      setGitti(false);
      a.clear();
    }
  };
  const gonder = () =>
    a.run(async () => {
      await send("POST", "me/feedback", {
        aciklama,
        ...(tanilama && {
          tanilama: {
            tarayici: navigator.userAgent,
            ekran: `${window.screen.width}x${window.screen.height}`,
            pencere: `${window.innerWidth}x${window.innerHeight}`,
            dil: navigator.language,
            sayfa,
            uygulama_olarak: window.matchMedia("(display-mode: standalone)").matches,
          },
        }),
      });
      setGitti(true);
    }, "Bildirimin iletildi, teşekkürler. Sistem yöneticisi inceleyecek.");

  return (
    <Drawer open={open} onClose={kapat} title="Sorun bildir" subtitle="Ne oldu, ne bekliyordun? Bildirimin sistem yöneticisine gider.">
      <div className="space-y-4">
        <Field label="Açıklama" hint="Masaüstü uygulamasıyla ilgili bir sorunsa oradan bildirmen daha iyi: uygulama tanılama bilgisini kendisi ekler.">
          <textarea
            rows={8}
            maxLength={4000}
            value={aciklama}
            disabled={gitti}
            placeholder="Örneğin: Haftam sayfasında dünkü giriş saatim görünmüyor."
            onChange={(e) => setAciklama(e.target.value)}
            className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 text-sm outline-none focus:border-accent disabled:opacity-60"
          />
        </Field>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5" checked={tanilama} disabled={gitti} onChange={(e) => setTanilama(e.target.checked)} />
          <span>Tarayıcı bilgisini ekle: tarayıcı ve sürümü, ekran boyutu, dil ve açık sayfa. Ekran görüntüsü eklenmez.</span>
        </label>
        <Feedback a={a} />
        <div className="flex justify-end gap-2">
          <Button onClick={kapat}>{gitti ? "Kapat" : "Vazgeç"}</Button>
          {!gitti && (
            <Button variant="primary" disabled={a.busy || aciklama.trim().length < 3} onClick={() => void gonder()}>
              Gönder
            </Button>
          )}
        </div>
      </div>
    </Drawer>
  );
}

/** Tanılama alanlarının okunur adları; bilinmeyenler alan adıyla gösterilir. */
const ALAN: Record<string, string> = {
  surum: "SyncHUB sürümü",
  isletim_sistemi: "İşletim sistemi",
  mimari: "Mimari",
  cihaz: "Cihaz kimliği",
  sahiplik: "Sahiplik",
  kayit_yapiliyor: "Kayıt yapılıyor",
  sunucuya_bagli: "Sunucuya bağlı",
  bosta_esigi_sn: "Boşta eşiği (sn)",
  tarayici: "Tarayıcı",
  ekran: "Ekran",
  pencere: "Pencere",
  dil: "Dil",
  sayfa: "Sayfa",
  uygulama_olarak: "Uygulama olarak açık",
};

const deger = (v: unknown) => (typeof v === "boolean" ? (v ? "evet" : "hayır") : typeof v === "string" ? v : JSON.stringify(v));

function Tanilama({ t }: { t: Record<string, unknown> }) {
  const { son_uyarilar, ...alanlar } = t;
  const uyarilar = Array.isArray(son_uyarilar) ? (son_uyarilar as unknown[]).map(String) : [];
  const satirlar = Object.entries(alanlar);
  if (satirlar.length === 0 && uyarilar.length === 0) return <p className="text-xs text-ink-2">Tanılama bilgisi eklenmemiş.</p>;
  return (
    <div className="space-y-3">
      {satirlar.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
          {satirlar.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-ink-2">{ALAN[k] ?? k.replaceAll("_", " ")}</dt>
              <dd className="break-all">{deger(v)}</dd>
            </div>
          ))}
        </dl>
      )}
      {uyarilar.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-ink-2">Son uyarılar ve hatalar · {uyarilar.length}</summary>
          <pre className="mt-2 max-h-64 overflow-auto rounded-lg bg-ink/5 p-2 font-mono text-[11px] whitespace-pre-wrap">{uyarilar.join("\n")}</pre>
        </details>
      )}
    </div>
  );
}

function ReportCard({ r, onClosed }: { r: Report; onClosed: () => void }) {
  const [not, setNot] = useState("");
  const a = useAction();
  const kapat = async () => {
    if (await a.run(() => send("POST", `admin/feedback/${r.id}/close`, not.trim() ? { not: not.trim() } : {}))) onClosed();
  };
  return (
    <li className="rounded-xl border border-hairline p-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">{r.kisi.ad_soyad ?? r.kisi.crm_personel_id}</span>
        <Badge tone="neutral" icon={r.kaynak === "MASAUSTU" ? <Laptop size={12} /> : <PanelsTopLeft size={12} />}>
          {r.kaynak === "MASAUSTU" ? "Masaüstü" : "Panel"}
        </Badge>
        {r.cihaz && (
          <span className="text-xs text-ink-2">
            {r.cihaz.cihaz_adi ?? "adsız cihaz"} · {PLATFORM[r.cihaz.platform]}
            {r.cihaz.ajan_surumu && ` · ${r.cihaz.ajan_surumu}`}
          </span>
        )}
        <span className="ml-auto text-xs text-ink-2" title={zamanDamgasi(r.olusturma)}>
          {goreli(r.olusturma)}
        </span>
      </div>
      <p className="mt-2 text-sm whitespace-pre-wrap">{r.aciklama}</p>
      <div className="mt-3 border-t border-hairline pt-3">
        <Tanilama t={r.tanilama} />
      </div>
      {r.kapanis ? (
        <div className="mt-3 flex items-start gap-2 text-xs text-good-ink">
          <CircleCheck size={14} className="mt-px" />
          <span>
            {r.kapanis.kapatan ?? "Bir yönetici"} kapattı · {goreli(r.kapanis.zaman)}
            {r.kapanis.not && ` · ${r.kapanis.not}`}
          </span>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input
            value={not}
            maxLength={2000}
            placeholder="Kapanış notu (isteğe bağlı)"
            onChange={(e) => setNot(e.target.value)}
            className="h-9 min-w-0 flex-1 rounded-lg bg-page px-3 text-sm ring-1 ring-black/10 outline-none focus:ring-2 focus:ring-accent dark:ring-white/15"
          />
          <Button disabled={a.busy} onClick={() => void kapat()}>
            Kapat
          </Button>
        </div>
      )}
      {a.error && (
        <div className="mt-2">
          <Feedback a={a} />
        </div>
      )}
    </li>
  );
}

/** Sistem → Sorun bildirimleri: çalışanların masaüstünden ve panelden bildirdiği sorunlar. */
export function IssueReportsPage() {
  const [durum, setDurum] = useState<"ACIK" | "HEPSI">("ACIK");
  const state = useApi<Reports>(`admin/feedback?durum=${durum}`);
  return (
    <>
      <PageHeader
        title="Sorun bildirimleri"
        description="Çalışanların masaüstü uygulamasından ve panelden bildirdiği sorunlar. Masaüstü bildirimlerinde ajanın tanılama bilgisi vardır."
        bilgi={
          <>
            <p>Bu ekranı yalnızca sistem yöneticileri görür. Bir kişi 24 saatte en fazla 10 bildirim gönderebilir.</p>
            <p>Bildirim kapatılınca bildiren kişiye, yazılan kapanış notuyla birlikte bildirim gider; kapatılan bildirim yeniden açılamaz.</p>
            <p>Panelden gelen bildirimde tarayıcı bilgisi yalnızca kişi eklemeyi seçtiyse bulunur; ekran görüntüsü eklenmez.</p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Card
        title={state.data ? `Açık · ${state.data.acik_sayisi}` : "Bildirimler"}
        action={
          <Segmented
            value={durum}
            onChange={setDurum}
            options={[
              { value: "ACIK", label: "Açık" },
              { value: "HEPSI", label: "Hepsi" },
            ]}
          />
        }
      >
        <Async state={state}>
          {(d) =>
            d.bildirimler.length === 0 ? (
              <Empty title={durum === "ACIK" ? "Açık bildirim yok" : "Henüz bildirim yok"}>
                Çalışanlar masaüstü uygulamasında tepsi menüsünden ya da Hesabım penceresinden, panelde sol alttaki düğmeden bildirebilir.
              </Empty>
            ) : (
              <ul className="space-y-3">
                {d.bildirimler.map((r) => (
                  <ReportCard key={r.id} r={r} onClosed={state.reload} />
                ))}
              </ul>
            )
          }
        </Async>
      </Card>
      {state.data && state.data.bildirimler.length >= 200 && (
        <div className="mt-4">
          <Notice tone="info">En yeni 200 bildirim gösteriliyor.</Notice>
        </div>
      )}
    </>
  );
}
