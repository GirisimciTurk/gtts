import type { AdminErrorDetailResponse, AdminErrorsResponse, ErrorGroup } from "@gtts/api";
import { Bug, ChevronDown, ChevronRight, CircleCheck, Laptop, MonitorCog, PanelsTopLeft, RotateCcw, Server, Skull, TriangleAlert } from "lucide-react";
import { useState, type ReactNode } from "react";
import { send, useApi } from "../api";
import { Feedback, useAction } from "../components/action";
import { Async, Badge, Button, Card, Empty, Notice, PageHeader, RefreshButton, Segmented, type Tone } from "../components/ui";
import { goreli, zamanDamgasi } from "../format";

type Kaynak = ErrorGroup["kaynak"];
type Duzey = ErrorGroup["duzey"];

const KAYNAK: Record<Kaynak, { ad: string; icon: ReactNode }> = {
  AJAN: { ad: "Ajan servisi", icon: <MonitorCog size={12} /> },
  TEPSI: { ad: "Tepsi", icon: <Laptop size={12} /> },
  PENCERE: { ad: "Masaüstü penceresi", icon: <Laptop size={12} /> },
  PANEL: { ad: "Panel", icon: <PanelsTopLeft size={12} /> },
  SUNUCU: { ad: "Sunucu", icon: <Server size={12} /> },
};

const DUZEY: Record<Duzey, { ad: string; tone: Tone; icon: ReactNode }> = {
  COKME: { ad: "Çökme", tone: "critical", icon: <Skull size={12} /> },
  HATA: { ad: "Hata", tone: "critical", icon: <Bug size={12} /> },
  UYARI: { ad: "Uyarı", tone: "warning", icon: <TriangleAlert size={12} /> },
};

const PLATFORM: Record<string, string> = { windows: "Windows", linux: "Linux", macos: "macOS" };

/** Ayrıntı alanlarının okunur adları; yığın izi ayrı gösterilir. */
const ALAN: Record<string, string> = {
  error: "Hata",
  hata: "Hata",
  durum: "HTTP durumu",
  istek: "İstek kimliği",
  tur: "Tür",
  kaynak_dosya: "Kaynak",
  dosya: "Dosya",
  satir: "Satır",
  sutun: "Sütun",
  pencere: "Pencere",
  son_satirlar: "Son çıktı",
  yer: "Yer",
  is_parcacigi: "İş parçacığı",
};
const UZUN = new Set(["yigin", "son_satirlar", "ozet"]);

function Ayrinti({ a }: { a: Record<string, unknown> }) {
  const alanlar = Object.entries(a).filter(([k, v]) => !UZUN.has(k) && v !== null && v !== "" && typeof v !== "object");
  const nesneler = Object.entries(a).filter(([k, v]) => !UZUN.has(k) && v !== null && typeof v === "object");
  const uzunlar = Object.entries(a).filter(([k, v]) => UZUN.has(k) && typeof v === "string" && v);
  if (!alanlar.length && !nesneler.length && !uzunlar.length) return <span className="text-xs text-ink-2">Ayrıntı yok</span>;
  return (
    <div className="space-y-2">
      {alanlar.length > 0 && (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-xs">
          {alanlar.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-ink-2">{ALAN[k] ?? k.replaceAll("_", " ")}</dt>
              <dd className="font-mono break-all">{String(v)}</dd>
            </div>
          ))}
        </dl>
      )}
      {nesneler.map(([k, v]) => (
        <details key={k} className="text-xs">
          <summary className="cursor-pointer text-ink-2">{ALAN[k] ?? k.replaceAll("_", " ")}</summary>
          <pre className="mt-1 max-h-64 overflow-auto rounded-lg bg-ink/5 p-2 font-mono text-[11px] whitespace-pre-wrap">{JSON.stringify(v, null, 2)}</pre>
        </details>
      ))}
      {uzunlar.map(([k, v]) => (
        <details key={k} className="text-xs" open={k === "yigin"}>
          <summary className="cursor-pointer text-ink-2">{k === "yigin" ? "Yığın izi" : (ALAN[k] ?? "Ayrıntı")}</summary>
          <pre className="mt-1 max-h-72 overflow-auto rounded-lg bg-ink/5 p-2 font-mono text-[11px] whitespace-pre-wrap">{String(v)}</pre>
        </details>
      ))}
    </div>
  );
}

/** Grubun kayıtları: cihaz ve gün bazında, en yeni önce. */
function Kayitlar({ parmakIzi }: { parmakIzi: string }) {
  const state = useApi<AdminErrorDetailResponse>(`admin/errors/${parmakIzi}`);
  return (
    <Async state={state}>
      {(d) => (
        <ul className="space-y-2">
          {d.kayitlar.map((k, i) => (
            <li key={`${k.gun}-${k.cihaz?.id ?? k.kisi?.employee_id ?? i}`} className="rounded-lg bg-page p-3 ring-1 ring-hairline">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span className="font-medium">{k.kisi ? (k.kisi.ad_soyad ?? k.kisi.crm_personel_id) : "Sunucu"}</span>
                {k.cihaz && (
                  <span className="text-ink-2">
                    {k.cihaz.cihaz_adi ?? "adsız cihaz"} · {PLATFORM[k.cihaz.platform] ?? k.cihaz.platform}
                  </span>
                )}
                {k.surum && <span className="font-mono text-ink-2">{k.surum}</span>}
                {k.platform && <span className="text-ink-2">{k.platform}</span>}
                <span className="ml-auto text-ink-2 tabular" title={`İlk ${zamanDamgasi(k.ilk_zaman)}`}>
                  {k.adet} kez · son {zamanDamgasi(k.son_zaman)}
                </span>
              </div>
              {k.mesaj !== d.grup.mesaj && <p className="mt-1 font-mono text-xs break-all">{k.mesaj}</p>}
              <div className="mt-2">
                <Ayrinti a={k.ayrinti} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </Async>
  );
}

function GrupKarti({ g, onChange }: { g: ErrorGroup; onChange: () => void }) {
  const [acik, setAcik] = useState(false);
  const [not, setNot] = useState("");
  const a = useAction();
  const coz = async () => {
    if (await a.run(() => send("POST", `admin/errors/${g.parmak_izi}/resolve`, not.trim() ? { not: not.trim() } : {}))) onChange();
  };
  const geriAl = async () => {
    if (await a.run(() => send("DELETE", `admin/errors/${g.parmak_izi}/resolve`))) onChange();
  };
  const d = DUZEY[g.duzey];
  return (
    <li className="rounded-xl border border-hairline p-4">
      <button type="button" onClick={() => setAcik(!acik)} className="flex w-full items-start gap-2 text-left">
        <span className="mt-0.5 text-ink-2">{acik ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={d.tone} icon={d.icon}>
              {d.ad}
            </Badge>
            <Badge tone="neutral" icon={KAYNAK[g.kaynak].icon}>
              {KAYNAK[g.kaynak].ad}
            </Badge>
            {g.yeniden_cikti && <Badge tone="warning" icon={<RotateCcw size={12} />}>Yeniden çıktı</Badge>}
            {g.cozuldu && <Badge tone="good" icon={<CircleCheck size={12} />}>Çözüldü</Badge>}
            <span className="font-mono text-xs text-ink-2">{g.bilesen}</span>
            <span className="ml-auto text-xs text-ink-2" title={zamanDamgasi(g.son_zaman)}>
              son {goreli(g.son_zaman)}
            </span>
          </div>
          <p className="mt-1.5 text-sm font-medium break-words">{g.mesaj}</p>
          <p className="mt-1 text-xs text-ink-2">
            {g.adet.toLocaleString("tr-TR")} kez
            {g.cihaz_sayisi > 0 && ` · ${g.cihaz_sayisi} cihaz`}
            {g.kisi_sayisi > 0 && ` · ${g.kisi_sayisi} kişi`}
            {g.surumler.length > 0 && ` · sürüm ${g.surumler.slice(0, 3).join(", ")}${g.surumler.length > 3 ? "…" : ""}`}
            {` · ilk ${zamanDamgasi(g.ilk_zaman)}`}
          </p>
        </div>
      </button>
      {acik && (
        <div className="mt-3 space-y-3 border-t border-hairline pt-3">
          <Kayitlar parmakIzi={g.parmak_izi} />
          {g.cozuldu ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-good-ink">
              <CircleCheck size={14} />
              <span>
                {g.cozuldu.cozen ?? "Bir yönetici"} çözüldü işaretledi · {goreli(g.cozuldu.zaman)}
                {g.cozuldu.not && ` · ${g.cozuldu.not}`}
              </span>
              <Button variant="ghost" disabled={a.busy} onClick={() => void geriAl()}>
                İşareti kaldır
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={not}
                maxLength={2000}
                placeholder="Not (ör. hangi sürümde düzeldi; isteğe bağlı)"
                onChange={(e) => setNot(e.target.value)}
                className="h-9 min-w-0 flex-1 rounded-lg bg-page px-3 text-sm ring-1 ring-black/10 outline-none focus:ring-2 focus:ring-accent dark:ring-white/15"
              />
              <Button disabled={a.busy} onClick={() => void coz()}>
                Çözüldü
              </Button>
            </div>
          )}
          {a.error && <Feedback a={a} />}
        </div>
      )}
    </li>
  );
}

/** Sistem → Hatalar: uygulamanın kendiliğinden topladığı hatalar (masaüstü, panel, sunucu). */
export function ErrorsPage() {
  const [durum, setDurum] = useState<"ACIK" | "TUMU">("ACIK");
  const [kaynak, setKaynak] = useState<Kaynak | "">("");
  const [gun, setGun] = useState("7");
  const state = useApi<AdminErrorsResponse>(`admin/errors?durum=${durum}&gun=${gun}${kaynak ? `&kaynak=${kaynak}` : ""}`);
  return (
    <>
      <PageHeader
        title="Hatalar"
        description="Masaüstü uygulamasının (ajan servisi, tepsi, pencereler), panelin ve sunucunun kendiliğinden kaydettiği hatalar. Aynı hata tek satırda sayılır; satıra tıklayınca cihaz, kişi, sürüm ve yığın izi görünür. Kayıtlar 90 gün tutulur."
        bilgi={
          <>
            <p>
              Bu ekranı yalnızca sistem yöneticileri görür. Aynı kaynak, bileşen ve düzeyde olup yalnızca sayı ya da kimlik gibi değişen kısımlarıyla ayrılan
              iletiler tek satırda toplanır; liste önce ağırlığa (çökme, hata, uyarı), sonra yeniliğe göre sıralanır.
            </p>
            <p>Çözüldü işaretlenen hata yeniden görülürse kendiliğinden açığa döner ve “Yeniden çıktı” etiketi alır.</p>
            <p>
              Her cihaz, panel kullanıcısı ve sunucu günde en fazla 300 farklı hata kaydeder; sonrakiler atlanır, kayıtlı hataların tekrarı ise sayılmaya devam
              eder.
            </p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Card
        title={state.data ? `Açık · ${state.data.acik_grup} grup · son 24 saatte ${state.data.son_24_saat.toLocaleString("tr-TR")} kayıt` : "Hatalar"}
        bilgi="Başlıktaki açık grup ve son 24 saat sayıları, yandaki kaynak, süre ve durum seçiminden bağımsız olarak bütün kayıtlardan hesaplanır."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={kaynak}
              onChange={(e) => setKaynak(e.target.value as Kaynak | "")}
              className="h-8 rounded-lg bg-page px-2 text-sm ring-1 ring-black/10 dark:ring-white/15"
              aria-label="Kaynak"
            >
              <option value="">Bütün kaynaklar</option>
              {(Object.keys(KAYNAK) as Kaynak[]).map((k) => (
                <option key={k} value={k}>
                  {KAYNAK[k].ad}
                </option>
              ))}
            </select>
            <Segmented
              value={gun}
              onChange={setGun}
              options={[
                { value: "1", label: "24 saat" },
                { value: "7", label: "7 gün" },
                { value: "30", label: "30 gün" },
                { value: "90", label: "90 gün" },
              ]}
            />
            <Segmented
              value={durum}
              onChange={setDurum}
              options={[
                { value: "ACIK", label: "Açık" },
                { value: "TUMU", label: "Tümü" },
              ]}
            />
          </div>
        }
      >
        <Async state={state}>
          {(d) =>
            d.gruplar.length === 0 ? (
              <Empty title={durum === "ACIK" ? "Açık hata yok" : "Bu aralıkta hata yok"}>
                Masaüstü uygulaması uyarı ve hatalarını dakikada bir gönderir; panelin ve sunucunun hataları hemen yazılır.
              </Empty>
            ) : (
              <ul className="space-y-3">
                {d.gruplar.map((g) => (
                  <GrupKarti key={g.parmak_izi} g={g} onChange={state.reload} />
                ))}
              </ul>
            )
          }
        </Async>
      </Card>
      {state.data && state.data.gruplar.length >= 300 && (
        <div className="mt-4">
          <Notice tone="info">En ağır ve en yeni 300 grup gösteriliyor; aralığı ya da kaynağı daraltın.</Notice>
        </div>
      )}
    </>
  );
}
