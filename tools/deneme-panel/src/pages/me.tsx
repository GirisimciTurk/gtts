import type {
  AccessLogResponse as AccessLogSchema,
  FieldDaysListResponse,
  MyDayResponse,
  MyWeekResponse,
  PlanResponse,
  ReportResponse,
  WorkResponse,
} from "@gtts/api";
import type { z } from "zod";
import { CheckCircle2, ChevronRight, Clock3, MapPin, Moon, PencilLine, Plus, Send, Sunrise, Trash2 } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { send, useApi, type Loaded } from "../api";
import { usePersonal } from "../personal";
import { Feedback, useAction } from "../components/action";
import { BasariListesi } from "../components/basarilar";
import { DayTimeline, WeekChart } from "../components/charts";
import {
  Async,
  Badge,
  Bilgi,
  Button,
  Card,
  DateNav,
  Drawer,
  Empty,
  ErrorState,
  Field,
  FieldGroup,
  Input,
  Meter,
  Notice,
  PageHeader,
  RefreshButton,
  Segmented,
  Skeleton,
  Stat,
  Table,
  Td,
  Textarea,
} from "../components/ui";
import { CorrectionForm, DUZELTME_TURU } from "./correction";
import { bugun, gunEkle, GUN_DURUMU, oran, saat, sure, tarihKisa, tarihUzun, yerelAn, yerelTarih, zamanDamgasi } from "../format";
import type { Yetkim } from "../manage";
import { acilisGunu } from "../nav";
import { AcikIslerKarti, BasariKarti, SorularKarti } from "./ana-ekran";
import { YildizRozeti } from "./basari";

type FieldDays = z.infer<typeof FieldDaysListResponse>;
type AccessLogResponse = z.infer<typeof AccessLogSchema>;
/**
 * Sunucu birleşince gelen alan: çalışanın kendi açtığı işin görev kimliği (adı değiştirilir, iptal edilir);
 * yöneticinin atadığı işte null. Alan gelmezse atanmamış iş kendi işi sayılır.
 */
type WorkItem = WorkResponse["isler"][number] & { calisan_gorev_id?: string | null };
type Work = Omit<WorkResponse, "isler"> & { isler: WorkItem[] };
type Durum = "TAMAMLANDI" | "DEVAM" | "BLOKE";

const kendiGorevi = (i: WorkItem): string | null => (i.calisan_gorev_id !== undefined ? i.calisan_gorev_id : i.atandi ? null : i.task_id);

/** Sabah planı ve akşam raporu: bugün ve son 7 gün, gün kapanmadıysa (sunucuyla aynı kural). */
const planAcik = (tarih: string) => tarih <= bugun() && tarih >= gunEkle(bugun(), -7);

function StatsSkeleton() {
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-4 md:grid-cols-5">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <Skeleton className="h-72" />
    </div>
  );
}

/**
 * Günlük işlerim: sabah planı (yoksa ya da düzenlenirken plan formu), plandaki işler madde madde
 * (yöneticinin atadıkları önce) ve akşam raporu. Bugün, gün kapanmadan işler işaretlenir, yeni iş eklenir;
 * kendi açtığın işin adı değişir ya da iptal edilir. Plan ve rapor son 7 gün için de girilir.
 */
function GunlukIsler({ tarih, state, son, setSon, onTarih, onKapandi }: {
  tarih: string;
  state: Loaded<Work>;
  /** Son işaretleme ya da eklemenin yanıtı (listenin yenisi); yoksa `state` geçerlidir. */
  son: Work | null;
  setSon: (w: Work | null) => void;
  onTarih: (t: string) => void;
  onKapandi: () => void;
}) {
  const plan = useApi<PlanResponse>(planAcik(tarih) ? `me/day/${tarih}/plan` : null);
  const [bekleyen, setBekleyen] = useState<string | null>(null);
  const [planDuzenle, setPlanDuzenle] = useState(false);
  const kisisel = usePersonal();
  const [rapor, setRapor] = useState(false);
  // "Ne başardın?" yanıtları burada durur: rapor çekmecesi yanlışlıkla kapanırsa yazılanlar kaybolmaz.
  const [basarilar, setBasarilar] = useState<string[]>(() => ORNEKLER.map(() => ""));
  const isaret = useAction();

  if (state.error)
    return (
      <Card title="Günlük işlerim">
        <ErrorState error={state.error} onRetry={state.reload} />
      </Card>
    );
  // Gün değişince eski günün listesi yeni gün gelene kadar görünmesin.
  const w = son ?? (state.data?.tarih === tarih ? state.data : null);
  if (!w) return <Skeleton className="h-40" />;

  const bugunMu = tarih === bugun();
  const isaretlenir = bugunMu && !w.gun_kapali;
  const duzenlenir = planAcik(tarih) && !w.gun_kapali;
  const planFormu = duzenlenir && (planDuzenle || !w.plan_girildi);
  const yapilan = w.isler.filter((i) => i.tamamlandi).length;
  const yenile = () => {
    setSon(null);
    state.reload();
    plan.reload();
  };

  async function isaretle(taskId: string, tamamlandi: boolean) {
    setBekleyen(taskId);
    await isaret.run(async () => setSon(await send<Work>("PUT", `me/day/${tarih}/work/${taskId}`, { tamamlandi })));
    setBekleyen(null);
  }

  return (
    <Card
      title={planFormu ? (w.plan_girildi ? "Planı düzenle" : "Sabah planı: bugün ne yapacaksın?") : "Günlük işlerim"}
      action={!planFormu && w.isler.length > 0 && yapilan === w.isler.length && <Badge tone="good">Hepsi tamam, eline sağlık!</Badge>}
      bilgi={
        <>
          {!kisisel && <p>Sabah planını yerel saatinle 11:00'e kadar gir; çalışma beklenen bir günde girilmezse yöneticin bunu istisna olarak görür.</p>}
          <p>
            İşaretlediğin iş görev olarak da tamamlanır{!kisisel && ", yöneticin de tamamlandı görür"}; gün kapanana kadar geri alabilirsin. Akşam raporu o gün ne
            başardığını somut örneklerle sorar ve günü kapatır{!kisisel && "; sonrasında değişiklik ancak düzeltme talebiyle olur"}.
          </p>
          {!kisisel && <p>Plan ve rapor ekip arkadaşlarına süreler olmadan, yönetici zincirine sürelerle görünür.</p>}
        </>
      }
    >
      {planFormu ? (
        plan.error ? (
          <ErrorState error={plan.error} onRetry={plan.reload} />
        ) : !plan.data ? (
          <Skeleton className="h-40" />
        ) : (
          <div className="space-y-4">
            <PlanFormu
              key={plan.data.plan?.plan_zamani ?? "yeni"}
              tarih={tarih}
              p={plan.data}
              onTarih={onTarih}
              onKaydedildi={() => {
                setPlanDuzenle(false);
                yenile();
              }}
              onVazgec={w.plan_girildi ? () => setPlanDuzenle(false) : undefined}
            />
            {!w.plan_girildi && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-3 text-sm text-ink-2">
                Gün bittiyse plan girmeden de ne başardığını yazabilirsin.
                <Button onClick={() => setRapor(true)}>
                  <Moon size={15} /> Akşam raporu
                </Button>
              </div>
            )}
          </div>
        )
      ) : !w.plan_girildi && w.gun_kapali ? (
        <div className="space-y-3">
          <Basardiklarin tarih={tarih} />
          <div className="text-xs text-ink-2">Gün akşam raporuyla kapandı; sabah planı girilmemişti.</div>
        </div>
      ) : !w.plan_girildi ? (
        <Empty title="Bu gün için plan girilmemiş">Plan ve rapor son 7 gün için girilebilir.</Empty>
      ) : (
        <div className="-mx-5 -my-5">
          {w.isler.length > 0 && (
            <div className="space-y-2 border-b border-hairline px-5 py-4">
              <div className="flex items-baseline gap-2">
                <span className="text-3xl font-semibold tracking-tight">
                  {yapilan}/{w.isler.length}
                </span>
                <span className="text-sm text-ink-2">iş tamamlandı</span>
              </div>
              <Meter value={yapilan / w.isler.length} />
            </div>
          )}
          <ul className="divide-y divide-hairline">
            {w.isler.map((i) => (
              <IsSatiri
                key={i.task_id}
                i={i}
                isaretlenir={isaretlenir}
                duzenlenir={duzenlenir}
                bekleyen={bekleyen}
                onIsaret={(v) => void isaretle(i.task_id, v)}
                onDegisti={yenile}
              />
            ))}
          </ul>
          {isaretlenir && <HizliEkle tarih={tarih} onWork={setSon} />}
          <div className="space-y-3 border-t border-hairline px-5 py-3">
            {isaret.error && <Notice tone="critical">{isaret.error}</Notice>}
            {w.gun_kapali ? (
              <>
                <Basardiklarin tarih={tarih} />
                <div className="text-xs text-ink-2">Gün akşam raporuyla kapandı; işler ve işaretler değişmez.</div>
              </>
            ) : (
              duzenlenir && (
                <div className="flex flex-wrap justify-end gap-2">
                  <Button onClick={() => setPlanDuzenle(true)}>
                    <Sunrise size={15} /> Planı düzenle
                  </Button>
                  <Button variant="primary" onClick={() => setRapor(true)}>
                    <Moon size={15} /> Akşam raporu
                  </Button>
                </div>
              )
            )}
          </div>
        </div>
      )}
      <Drawer open={rapor} onClose={() => setRapor(false)} title="Akşam raporu" subtitle={`${tarihUzun(tarih)} · gönderince gün kapanır`}>
        {rapor && (
          <AksamRaporu
            tarih={tarih}
            basarilar={basarilar}
            onBasarilar={setBasarilar}
            onKapandi={() => {
              setRapor(false);
              yenile();
              onKapandi();
            }}
          />
        )}
      </Drawer>
    </Card>
  );
}

/** Plandaki bir iş: işaret kutusu; kendi işinse adını değiştir ya da iptal et. */
/** Açık Görev kartının teslimi: işaretlemek teslim eder, kartı ilanı yayımlayanın onayı tamamlar. */
const TESLIM: Record<NonNullable<WorkItem["teslim"]>, { ad: string; tone: "info" | "good" | "critical" }> = {
  BEKLIYOR: { ad: "teslim onay bekliyor", tone: "info" },
  ONAYLANDI: { ad: "teslim onaylandı", tone: "good" },
  REDDEDILDI: { ad: "teslim geri döndü", tone: "critical" },
};

function IsSatiri({ i, isaretlenir, duzenlenir, bekleyen, onIsaret, onDegisti }: {
  i: WorkItem;
  isaretlenir: boolean;
  duzenlenir: boolean;
  bekleyen: string | null;
  onIsaret: (tamamlandi: boolean) => void;
  onDegisti: () => void;
}) {
  const id = useId();
  const [ad, setAd] = useState<string | null>(null);
  const [iptalSor, setIptalSor] = useState(false);
  const a = useAction();
  const kendi = duzenlenir ? kendiGorevi(i) : null;
  const yeniAd = async (e: FormEvent) => {
    e.preventDefault();
    const baslik = ad?.trim() ?? "";
    if (!baslik || !kendi) return;
    if (await a.run(() => send("PATCH", `me/tasks/${kendi}`, { baslik }))) {
      setAd(null);
      onDegisti();
    }
  };
  const iptal = async () => {
    if (kendi && (await a.run(() => send("PATCH", `me/tasks/${kendi}`, { iptal: true })))) onDegisti();
  };

  return (
    <li className="px-5 py-2">
      <div className="flex min-h-9 items-center gap-3 text-sm">
        <input
          id={id}
          type="checkbox"
          className="h-5 w-5 shrink-0"
          checked={i.tamamlandi}
          disabled={!isaretlenir || bekleyen !== null}
          onChange={(e) => onIsaret(e.target.checked)}
        />
        {ad === null ? (
          <label htmlFor={id} className={`flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 ${isaretlenir ? "cursor-pointer" : ""}`}>
            <span className={i.tamamlandi ? "text-ink-2 line-through" : ""}>{i.baslik}</span>
            {i.atandi && !i.acik_gorev && <Badge tone="info">{i.atayan?.ad_soyad ?? "Yönetici"} atadı</Badge>}
            {i.acik_gorev && <Badge tone="warning">Açık görev</Badge>}
            {i.teslim && <Badge tone={TESLIM[i.teslim].tone}>{TESLIM[i.teslim].ad}</Badge>}
            {i.tamamlandi && i.tamamlanma_zamani && (
              <span className="inline-flex items-center gap-1 text-xs text-ink-2">
                <CheckCircle2 size={13} /> {saat(i.tamamlanma_zamani)}
              </span>
            )}
          </label>
        ) : (
          <form onSubmit={yeniAd} className="flex min-w-0 flex-1 flex-wrap gap-2">
            <Input aria-label="İşin yeni adı" autoFocus required maxLength={200} value={ad} onChange={(e) => setAd(e.target.value)} className="min-w-40 flex-1" />
            <Button type="submit" variant="primary" disabled={a.busy || !ad.trim()}>
              Kaydet
            </Button>
            <Button variant="ghost" onClick={() => setAd(null)}>
              Vazgeç
            </Button>
          </form>
        )}
        {kendi && ad === null && !iptalSor && (
          <div className="flex shrink-0">
            <button
              type="button"
              aria-label={`“${i.baslik}” adını değiştir`}
              title="Adını değiştir"
              className="grid h-9 w-9 place-items-center rounded-lg text-ink-2 hover:bg-ink/5 hover:text-ink"
              onClick={() => setAd(i.baslik)}
            >
              <PencilLine size={15} />
            </button>
            <button
              type="button"
              aria-label={`“${i.baslik}” işini iptal et`}
              title="İptal et"
              className="grid h-9 w-9 place-items-center rounded-lg text-ink-2 hover:bg-critical/10 hover:text-critical-ink"
              onClick={() => setIptalSor(true)}
            >
              <Trash2 size={15} />
            </button>
          </div>
        )}
      </div>
      {iptalSor && (
        <div className="mt-2 flex flex-wrap items-center justify-end gap-2 rounded-lg bg-critical/8 px-3 py-2 text-sm">
          <span className="mr-auto">Bu iş iptal edilsin mi? Plandan ve görev listenden kalkar.</span>
          <Button variant="ghost" onClick={() => setIptalSor(false)}>
            Vazgeç
          </Button>
          <Button variant="danger" disabled={a.busy} onClick={() => void iptal()}>
            İptal et
          </Button>
        </div>
      )}
      {a.error && <div className="mt-1 text-xs text-critical-ink">{a.error}</div>}
    </li>
  );
}

/** Gün içinde çıkan işi plana ekler (yalnızca bugün); iş senin adına açılır. */
function HizliEkle({ tarih, onWork }: { tarih: string; onWork: (w: Work) => void }) {
  const [baslik, setBaslik] = useState("");
  const a = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const b = baslik.trim();
    if (b && (await a.run(async () => onWork(await send<Work>("POST", `me/day/${tarih}/work`, { baslik: b }))))) setBaslik("");
  };
  return (
    <form onSubmit={submit} className="border-t border-hairline px-5 py-3">
      <div className="flex gap-2">
        <Input aria-label="Yeni iş" placeholder="Gün içinde çıkan bir iş ekle" maxLength={200} value={baslik} onChange={(e) => setBaslik(e.target.value)} />
        <Button type="submit" disabled={!baslik.trim() || a.busy}>
          <Plus size={15} /> Ekle
        </Button>
      </div>
      {a.error && <div className="mt-1.5 text-xs text-critical-ink">{a.error}</div>}
    </form>
  );
}

type Bolum = PlanResponse["aday_gorevler"][number]["bolum"];

/** Sections of the plan list, in the order the server sends them. */
const BOLUMLER: { bolum: Bolum; ad: string }[] = [
  { bolum: "DUNDEN_KALAN", ad: "Dünden kalanlar" },
  { bolum: "TESLIM", ad: "Teslimi bugün ya da gecikmiş" },
  { bolum: "YENI", ad: "Yeni atananlar" },
  { bolum: "ONCELIKLI", ad: "Öncelikli" },
  { bolum: "DIGER", ad: "Diğer işler" },
];

interface Aday {
  id: string;
  baslik: string;
  atandi: boolean;
  atayan: string | null;
  dunden_kalan: boolean;
  bugun_tamamlandi: boolean;
  bolum: Bolum;
  son_tarih: string | null;
  proje_adi: string | null;
}

/**
 * Sabah planı: açık işlerden bugün yapacakların (yöneticinin atadıkları ve dünden kalanlar işaretli gelir),
 * yeni iş ve isteğe bağlı not. Önceki günün raporu kapanmadıysa önce o hatırlatılır.
 */
function PlanFormu({ tarih, p, onTarih, onKaydedildi, onVazgec }: {
  tarih: string;
  p: PlanResponse;
  onTarih: (t: string) => void;
  onKaydedildi: () => void;
  onVazgec?: () => void;
}) {
  const kisisel = usePersonal();
  const [adaylar, setAdaylar] = useState<Aday[]>(() =>
    p.aday_gorevler.map((g) => ({
      id: g.id,
      baslik: g.baslik,
      atandi: g.atandi,
      atayan: g.atayan?.ad_soyad ?? null,
      dunden_kalan: g.dunden_kalan,
      bugun_tamamlandi: g.bugun_tamamlandi,
      bolum: g.bolum,
      son_tarih: g.son_tarih,
      proje_adi: g.proje_adi,
    })),
  );
  const [secili, setSecili] = useState<Set<string>>(() => new Set(p.plan ? p.plan.gorevler : p.aday_gorevler.filter((g) => g.otomatik_secili).map((g) => g.id)));
  const [not, setNot] = useState(p.plan?.not_metni ?? "");
  const [yeni, setYeni] = useState("");
  const kaydet = useAction();
  const ekle = useAction();
  const degistir = (id: string) =>
    setSecili((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const yeniEkle = async (e: FormEvent) => {
    e.preventDefault();
    const baslik = yeni.trim();
    if (!baslik) return;
    const ok = await ekle.run(async () => {
      // Kendine görev açılır (POST /tasks, atanan verilmezse kendisi); plana seçili eklenir.
      const g = await send<{ id: string; baslik: string }>("POST", "tasks", { id: crypto.randomUUID(), baslik });
      setAdaylar((l) => [...l, { id: g.id, baslik: g.baslik, atandi: false, atayan: null, dunden_kalan: false, bugun_tamamlandi: false, bolum: "DIGER", son_tarih: null, proje_adi: null }]);
      setSecili((s) => new Set(s).add(g.id));
    });
    if (ok) setYeni("");
  };

  const sirali = [...adaylar.filter((g) => secili.has(g.id)).map((g) => g.id), ...[...secili].filter((id) => !adaylar.some((g) => g.id === id))];
  const gonder = () =>
    void kaydet
      .run(() => send("PUT", `me/day/${tarih}/plan`, { gorevler: sirali, ...(not.trim() ? { not_metni: not.trim() } : {}) }))
      .then((ok) => ok && onKaydedildi());

  return (
    <div className="space-y-4">
      {p.kapanmamis_rapor && (
        <Notice tone="info">
          <span className="flex flex-wrap items-center justify-between gap-2">
            <span>{tarihUzun(p.kapanmamis_rapor)} gününün akşam raporu kapatılmadı.</span>
            <Button onClick={() => onTarih(p.kapanmamis_rapor!)}>O güne git</Button>
          </span>
        </Notice>
      )}
      {p.plan_yok && !p.plan && !kisisel && <Notice tone="critical">Plan 11:00'e kadar girilmedi; yöneticin istisna olarak görür. Şimdi girebilirsin.</Notice>}
      {p.dunku_not && (
        <div className="rounded-lg bg-ink/4 p-3 text-sm">
          <span className="text-xs font-medium text-ink-2">Dünkü notun · </span>
          {p.dunku_not}
        </div>
      )}
      {p.toplantilar.length > 0 && (
        <div className="text-xs text-ink-2">
          {p.toplantilar.length} toplantın var: {p.toplantilar.map((t) => `${saat(t.baslangic)}${t.bitis ? `–${saat(t.bitis)}` : ""}`).join(", ")}
        </div>
      )}
      <FieldGroup
        label="Yapacağın işler"
        hint={`Dünden kalanlar, teslimi gelenler${kisisel ? "" : " ve yöneticinin yeni atadıkları"} işaretli gelir; en az bir iş seç.`}
      >
        {adaylar.length === 0 ? (
          <div className="rounded-lg bg-ink/4 px-3 py-4 text-center text-sm text-ink-2">Açık işin yok; aşağıdan ekle.</div>
        ) : (
          <div className="space-y-3">
            {BOLUMLER.map(({ bolum, ad }) => {
              const liste = adaylar.filter((g) => g.bolum === bolum);
              if (!liste.length) return null;
              return (
                <section key={bolum} aria-label={ad}>
                  <div className="mb-1 text-xs font-medium text-ink-2">
                    {ad} · {liste.length}
                  </div>
                  <ul className="divide-y divide-hairline rounded-lg ring-1 ring-black/5 dark:ring-white/10">
                    {liste.map((g) => (
                      <li key={g.id}>
                        <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-ink/[0.03]">
                          <input type="checkbox" className="h-5 w-5 shrink-0" checked={secili.has(g.id)} onChange={() => degistir(g.id)} />
                          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                            <span>{g.baslik}</span>
                            {g.proje_adi && <span className="text-xs text-ink-2">{g.proje_adi}</span>}
                            {g.son_tarih && <Badge tone={g.bolum === "TESLIM" ? "warning" : "neutral"}>Teslim {tarihKisa(yerelTarih(g.son_tarih))}</Badge>}
                            {g.atandi && <Badge tone="info">{g.atayan ?? "Yönetici"} atadı</Badge>}
                            {g.bugun_tamamlandi && <Badge tone="good">Yapıldı</Badge>}
                          </span>
                        </label>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
        )}
      </FieldGroup>
      <form onSubmit={yeniEkle}>
        <div className="flex gap-2">
          <Input aria-label="Yeni iş" placeholder="Yeni iş ekle (ör. Teklif dosyasını hazırla)" maxLength={200} value={yeni} onChange={(e) => setYeni(e.target.value)} />
          <Button type="submit" disabled={!yeni.trim() || ekle.busy}>
            <Plus size={15} /> Ekle
          </Button>
        </div>
        {ekle.error && <div className="mt-1.5 text-xs text-critical-ink">{ekle.error}</div>}
      </form>
      <Field label="Not (isteğe bağlı)" hint={kisisel ? undefined : "Yöneticin ekip planlarında görür."}>
        <Textarea maxLength={500} value={not} onChange={(e) => setNot(e.target.value)} />
      </Field>
      <Feedback a={{ ...kaydet, done: null }} />
      <div className="flex flex-wrap justify-end gap-2">
        {onVazgec && (
          <Button variant="ghost" onClick={onVazgec}>
            Vazgeç
          </Button>
        )}
        <Button variant="primary" disabled={sirali.length === 0 || kaydet.busy} onClick={gonder}>
          <Sunrise size={15} /> {kaydet.busy ? "Kaydediliyor…" : `Planı kaydet (${sirali.length} iş)`}
        </Button>
      </div>
    </div>
  );
}

const DURUM_SECENEK: { value: Durum; label: string }[] = [
  { value: "TAMAMLANDI", label: "Tamamlandı" },
  { value: "DEVAM", label: "Devam ediyor" },
  { value: "BLOKE", label: "Bloke" },
];

// Sınırlar sunucuyla aynı (packages/api day.ts: ACHIEVEMENT_*).
const ORNEK_EN_AZ = 15;
const ORNEK_EN_COK = 10;
const ORNEKLER = [
  "Örn. 3 müşteriye teklif gönderdim, biri onayladı",
  "Örn. Fatura ekranındaki yuvarlama hatasını düzelttim, yayına aldım",
  "Örn. Yeni personelin eğitimini bitirdim, artık tek başına çalışıyor",
];

type RaporProps = { tarih: string; basarilar: string[]; onBasarilar: (b: string[]) => void; onKapandi: () => void };

function AksamRaporu(p: RaporProps) {
  const state = useApi<ReportResponse>(`me/day/${p.tarih}/report`);
  return <Async state={state}>{(r) => <RaporFormu {...p} r={r} />}</Async>;
}

/** Kapanmış günün "Ne başardın?" yanıtları; yanıt yoksa (eski raporlar) hiçbir şey görünmez. */
function Basardiklarin({ tarih }: { tarih: string }) {
  const { data } = useApi<ReportResponse>(`me/day/${tarih}/report`);
  return <BasariListesi baslik="Başardıkların" basarilar={data?.basarilar ?? []} />;
}

/**
 * Akşam raporu: "Bugün ne başardın?" (en az bir somut örnek), plandaki her işin durumu (gün içinde yapıldı işaretlenenler "Tamamlandı" gelir), bloke
 * nedeni ve yarın için not. Panel boşta ve görevsiz süreyi dağıtmaz; onu masaüstü uygulamasının raporu yapar.
 */
function RaporFormu({ tarih, r, basarilar, onBasarilar, onKapandi }: RaporProps & { r: ReportResponse }) {
  const kisisel = usePersonal();
  const [durum, setDurum] = useState<Record<string, { durum: Durum; neden: string }>>(() =>
    Object.fromEntries(r.planli.map((p) => [p.task_id, { durum: p.durum ?? "DEVAM", neden: p.bloke_nedeni ?? "" }])),
  );
  const [not, setNot] = useState(r.yarin_notu ?? "");
  const a = useAction();
  const set = (id: string, d: Partial<{ durum: Durum; neden: string }>) => setDurum((s) => ({ ...s, [id]: { ...s[id]!, ...d } }));
  const nedenEksik = r.planli.some((p) => durum[p.task_id]!.durum === "BLOKE" && !durum[p.task_id]!.neden.trim());
  const yazilan = basarilar.map((b) => b.trim()).filter(Boolean);
  const kisa = yazilan.some((b) => b.length < ORNEK_EN_AZ);
  const eksik =
    yazilan.length === 0
      ? "Ne başardığını en az bir somut örnekle yaz."
      : kisa
        ? `Her örnek en az ${ORNEK_EN_AZ} karakter olsun: ne yaptın, sonucu ne oldu?`
        : nedenEksik
          ? "Bloke işler için neden yaz."
          : null;

  if (r.gun_kapali) return <Notice tone="good">Bu günün raporu gönderildi; gün kapandı.</Notice>;

  const kapat = () =>
    void a
      .run(() =>
        send("POST", `me/day/${tarih}/close`, {
          basarilar: yazilan,
          durumlar: r.planli.map((p) => {
            const d = durum[p.task_id]!;
            return { task_id: p.task_id, durum: d.durum, ...(d.durum === "BLOKE" ? { bloke_nedeni: d.neden.trim() } : {}) };
          }),
          ...(not.trim() ? { yarin_notu: not.trim() } : {}),
        }),
      )
      .then((ok) => ok && onKapandi());

  const bosSure = r.gorevsiz_sn + r.aciklanmamis_sn;
  return (
    <div className="space-y-5">
      <FieldGroup
        label={tarih === bugun() ? "Bugün ne başardın?" : "O gün ne başardın?"}
        hint={`En az bir örnek gerekli${kisisel ? "" : "; ekibin ve yöneticin görür"}. Bitmiş bir sonuç yoksa neyin ilerlediğini ya da neyin engellediğini yaz.`}
      >
        <p className="text-sm text-ink-2">Somut örnekler yaz: ne yaptın, sonucu ne oldu?</p>
        <div className="space-y-2">
          {basarilar.map((b, i) => (
            <Textarea
              key={i}
              aria-label={`${i + 1}. örnek`}
              maxLength={300}
              placeholder={ORNEKLER[i] ?? "Bir somut örnek daha"}
              value={b}
              onChange={(e) => onBasarilar(basarilar.map((x, j) => (j === i ? e.target.value : x)))}
            />
          ))}
        </div>
        {basarilar.length < ORNEK_EN_COK && (
          <Button variant="ghost" onClick={() => onBasarilar([...basarilar, ""])}>
            <Plus size={15} /> Bir örnek daha
          </Button>
        )}
      </FieldGroup>
      {r.planli.length === 0 ? (
        <Notice tone="info">Planda iş yok; başardıklarını ve yarın için notunu yazman yeterli.</Notice>
      ) : (
        <ul className="divide-y divide-hairline">
          {r.planli.map((p) => {
            const d = durum[p.task_id]!;
            return (
              <li key={p.task_id} className="space-y-2 py-3 first:pt-0">
                <FieldGroup label={p.baslik}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Segmented value={d.durum} onChange={(v) => set(p.task_id, { durum: v })} options={DURUM_SECENEK} />
                    {p.sure_sn > 0 && <span className="text-xs text-ink-2 tabular">{sure(p.sure_sn)} çalışıldı</span>}
                  </div>
                </FieldGroup>
                {d.durum === "BLOKE" && (
                  <Input
                    aria-label={`${p.baslik}: bloke nedeni`}
                    required
                    maxLength={300}
                    placeholder={kisisel ? "Neden ilerleyemedin?" : "Neden ilerleyemedin? (yöneticin görür)"}
                    value={d.neden}
                    onChange={(e) => set(p.task_id, { neden: e.target.value })}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {(r.plan_disi.length > 0 || r.toplanti_sn > 0 || bosSure > 0) && (
        <div className="space-y-1.5 rounded-lg bg-ink/4 p-3 text-sm">
          {r.plan_disi.length > 0 && (
            <div>
              <span className="text-xs font-medium text-ink-2">Plan dışı · </span>
              {r.plan_disi.map((x) => `${x.baslik} (${sure(x.sure_sn)})`).join(", ")}
            </div>
          )}
          {r.toplanti_sn > 0 && (
            <div>
              <span className="text-xs font-medium text-ink-2">Toplantı · </span>
              {sure(r.toplanti_sn)}
            </div>
          )}
          {bosSure > 0 && (
            <div className="text-xs text-ink-2">
              Görevsiz {sure(r.gorevsiz_sn)} · açıklanmamış {sure(r.aciklanmamis_sn)}. Panelden kapatınca bu süreler olduğu gibi kalır; görevlere ya
              da molaya dağıtmak istersen raporu masaüstü uygulamasından kapat.
            </div>
          )}
        </div>
      )}
      <Field label="Yarın için not (isteğe bağlı)" hint="Yarın sabah planında karşına çıkar.">
        <Textarea maxLength={500} value={not} onChange={(e) => setNot(e.target.value)} />
      </Field>
      <Feedback a={{ ...a, done: null }} />
      <div className="flex justify-end">
        <Button variant="primary" disabled={eksik !== null || a.busy} onClick={kapat}>
          <Moon size={15} /> {a.busy ? "Gönderiliyor…" : "Raporu gönder, günü kapat"}
        </Button>
      </div>
      {eksik && <p className="text-right text-xs text-ink-2">{eksik}</p>}
    </div>
  );
}

const SAHA_DURUMU = {
  BEKLIYOR: { ad: "Onay bekliyor", tone: "warning" },
  ONAYLANDI: { ad: "Onaylandı", tone: "good" },
  REDDEDILDI: { ad: "Reddedildi", tone: "critical" },
  IPTAL: { ad: "İptal", tone: "neutral" },
} as const;

const HAZIR_ARALIK = [
  { ad: "Tam gün", bas: "09:00", bit: "18:00" },
  { ad: "Sabah", bas: "09:00", bit: "13:00" },
  { ad: "Öğleden sonra", bas: "13:00", bit: "18:00" },
];

/**
 * Saha bildirimi (müşteri ziyareti, saha işi): çalışma sayılır, yöneticiye gider. Başlamış ya da geçmiş
 * bir aralık için gerekçe zorunlu. Aynı bildirim yeniden denemede çift açılmasın diye kimlik başarıya kadar korunur.
 */
function SahaBildirimi({ yetki, gun }: { yetki: Yetkim; gun: string }) {
  const [f, setF] = useState({ tarih: gun, bas: "09:00", bit: "18:00", not: "" });
  const [id, setId] = useState(() => crypto.randomUUID());
  const liste = useApi<FieldDays>("field-days");
  const a = useAction();
  const gecerli = /^\d{4}-\d{2}-\d{2}$/.test(f.tarih) && f.bas < f.bit;
  const baslangic = gecerli ? yerelAn(f.tarih, f.bas) : "";
  const gecmis = gecerli && Date.parse(baslangic) < Date.now();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void a
      .run(
        () =>
          send("POST", "field-days", {
            islem: "BILDIR",
            id,
            baslangic,
            bitis: yerelAn(f.tarih, f.bit),
            ...(f.not.trim() ? { not_metni: f.not.trim() } : {}),
          }),
        "Bildirim yöneticine gitti.",
      )
      .then((ok) => {
        if (!ok) return;
        setId(crypto.randomUUID());
        setF((x) => ({ ...x, not: "" }));
        liste.reload();
      });
  };
  const benim = (liste.data?.saha_gunleri ?? []).filter((s) => s.calisan.employee_id === yetki.employee_id).sort((x, y) => y.aralik.baslangic.localeCompare(x.aralik.baslangic));

  return (
    <div className="space-y-6">
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-ink-2">Müşteri ziyareti ve saha işi çalışma sayılır. Bildirim yöneticine gider; konum bilgisi istenmez.</p>
        <Field label="Gün">
          <Input type="date" required value={f.tarih} onChange={(e) => setF({ ...f, tarih: e.target.value })} />
        </Field>
        <FieldGroup label="Saatler">
          <div className="flex flex-wrap gap-2">
            {HAZIR_ARALIK.map((h) => (
              <Button key={h.ad} variant={f.bas === h.bas && f.bit === h.bit ? "primary" : "secondary"} onClick={() => setF({ ...f, bas: h.bas, bit: h.bit })}>
                {h.ad}
              </Button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Input type="time" aria-label="Başlangıç" required value={f.bas} onChange={(e) => setF({ ...f, bas: e.target.value })} />
            <Input type="time" aria-label="Bitiş" required value={f.bit} onChange={(e) => setF({ ...f, bit: e.target.value })} />
          </div>
        </FieldGroup>
        <Field
          label={gecmis ? "Gerekçe" : "Not (isteğe bağlı)"}
          hint={gecmis ? "Başlamış ya da geçmiş saha işi için zorunlu: neden önceden bildirilmedi, nerede, hangi müşteride." : "Nerede, hangi müşteride; yöneticin görür."}
        >
          <Input required={gecmis} maxLength={500} value={f.not} onChange={(e) => setF({ ...f, not: e.target.value })} />
        </Field>
        {!gecerli && f.bas >= f.bit && <div className="text-xs text-critical-ink">Bitiş başlangıçtan sonra olmalı.</div>}
        <Feedback a={a} />
        <Button type="submit" variant="primary" disabled={!gecerli || a.busy || (gecmis && !f.not.trim())}>
          <Send size={15} /> Bildir
        </Button>
      </form>
      <div>
        <h3 className="mb-2 text-sm font-semibold">Bildirimlerim (son 30 gün ve sonrası)</h3>
        <Async state={liste} skeleton={<Skeleton className="h-20" />}>
          {() =>
            benim.length === 0 ? (
              <div className="text-sm text-ink-2">Bildirim yok.</div>
            ) : (
              <ul className="divide-y divide-hairline text-sm">
                {benim.map((s) => {
                  const d = s.durum ? SAHA_DURUMU[s.durum] : null;
                  return (
                    <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <span>
                        {tarihKisa(yerelTarih(s.aralik.baslangic))} {saat(s.aralik.baslangic)}–{saat(s.aralik.bitis)}
                        {s.not_metni && <span className="block text-xs text-ink-2">{s.not_metni}</span>}
                      </span>
                      {d && <Badge tone={d.tone}>{d.ad}</Badge>}
                    </li>
                  );
                })}
              </ul>
            )
          }
        </Async>
      </div>
    </div>
  );
}

export function MyDayPage({ yetki }: { yetki: Yetkim }) {
  const kisisel = usePersonal();
  const [tarih, setGun] = useState(acilisGunu);
  const state = useApi<MyDayResponse>(`me/day/${tarih}`);
  const isler = useApi<Work>(`me/day/${tarih}/work`);
  const [sonIsler, setSonIsler] = useState<Work | null>(null);
  const setTarih = (t: string) => {
    setSonIsler(null);
    setGun(t);
  };
  const bugunMu = tarih === bugun();
  const work = sonIsler ?? (isler.data?.tarih === tarih ? isler.data : null);
  const [tik, setTik] = useState(0);
  const yenile = () => {
    setSonIsler(null);
    isler.reload();
    state.reload();
    setTik((t) => t + 1);
  };
  const [duzelt, setDuzelt] = useState(false);
  const [saha, setSaha] = useState(false);
  return (
    <>
      <PageHeader
        title="Bugünüm"
        description={
          kisisel
            ? "Bugünün işleri. Geliş-çıkış ve süreler aşağıdaki “Saatlerim”de; yalnızca sen görürsün."
            : "Bugünün işleri, puanın, kupaların, açık işler ve sorular. Geliş-çıkış ve süreler aşağıdaki “Saatlerim”de; yanlış görünen bir şey varsa düzeltme iste, talep yöneticine gider."
        }
        bilgi={
          <>
            <p>
              İş günü yerel saatinle 05:00'te başlar, ertesi sabah 05:00'te biter; gece yarısından sonraki çalışma aynı güne yazılır. Gün bittikten en erken
              yarım saat sonra hesap kesinleşir{!kisisel && "; onaylanan bir düzeltme günü yeniden hesaplatır"}.
            </p>
            {!kisisel && <p>
              Toplantı, mola, görev ve aktif süre ayrıntılarını yalnızca sen ve yönetici zincirin görür. İK geliş-çıkışı, net çalışmayı ve beklenen süreyi
              görür; ekip arkadaşlarına süre gösterilmez.
            </p>}
          </>
        }
      >
        <DateNav value={tarih} onChange={setTarih} />
        <RefreshButton onClick={yenile} loading={state.loading || isler.loading} />
        {/* Both go to a manager for approval; a personal space has none. */}
        {!kisisel && (
          <Button onClick={() => setSaha(true)}>
            <MapPin size={15} /> Saha bildir
          </Button>
        )}
        {!kisisel && state.data?.duzeltme_baglami.acik && (
          <Button onClick={() => setDuzelt(true)}>
            <PencilLine size={15} /> Düzeltme iste
          </Button>
        )}
      </PageHeader>
      <YildizRozeti />
      <Drawer open={duzelt} onClose={() => setDuzelt(false)} title="Düzeltme iste" subtitle={tarihUzun(tarih)}>
        {duzelt && state.data && (
          <CorrectionForm
            tarih={tarih}
            baglam={state.data.duzeltme_baglami}
            gelis={state.data.ozet.gelis}
            cikis={state.data.ozet.devam_ediyor ? null : state.data.ozet.cikis}
            onDone={() => {
              setDuzelt(false);
              state.reload();
            }}
          />
        )}
      </Drawer>
      <Drawer open={saha} onClose={() => setSaha(false)} title="Saha bildirimi" subtitle="Müşterideysen ya da sahadaysan">
        {saha && <SahaBildirimi yetki={yetki} gun={tarih < bugun() ? bugun() : tarih} />}
      </Drawer>
      <div className="space-y-6">
        {state.data?.ozet.gunluk_sinir_asildi && <Notice tone="critical">Günlük 11 saatlik çalışma sınırı aşıldı; dinlenmeyi unutma.</Notice>}
        <div className={bugunMu && !kisisel ? "grid items-start gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]" : ""}>
          <div className="space-y-6">
            <GunlukIsler key={tarih} tarih={tarih} state={isler} son={sonIsler} setSon={setSonIsler} onTarih={setTarih} onKapandi={state.reload} />
            {bugunMu && !kisisel && work && <AcikIslerKarti key={tik} yetki={yetki} work={work} onWork={setSonIsler} />}
          </div>
          {bugunMu && !kisisel && (
            <div className="space-y-6">
              <BasariKarti key={`bp-${tik}`} yetki={yetki} />
              <SorularKarti key={`soru-${tik}`} />
            </div>
          )}
        </div>
        {state.data && state.data.duzeltmeler.length > 0 && <Duzeltmelerim duzeltmeler={state.data.duzeltmeler} />}
        {/* Geliş-çıkış ve süreler isteyince açılır; geçmiş bir güne bakan kişi zaten kaydını görmek ister: açık gelir. */}
        <details key={tarih} open={!bugunMu} className="group rounded-xl bg-surface shadow-sm ring-1 ring-black/5 dark:ring-white/10">
          <summary className="flex cursor-pointer items-center gap-2 px-5 py-3 text-sm font-semibold select-none">
            <ChevronRight size={15} className="transition-transform group-open:rotate-90" />
            Saatlerim ve günün akışı
            <span className="font-normal text-ink-2">geliş, çıkış, net çalışma, zaman çizelgesi</span>
          </summary>
          <div className="border-t border-hairline p-5">
            <Async state={state} skeleton={<StatsSkeleton />}>
              {(d) => {
                const o = d.ozet;
                const doluluk = o.beklenen_sn > 0 ? o.net_calisma_sn / o.beklenen_sn : 0;
                return (
                  <div className="space-y-6">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={o.gun_durumu === "NORMAL" ? "neutral" : "info"}>{GUN_DURUMU[o.gun_durumu]}</Badge>
                      {o.devam_ediyor && (
                        <Badge tone="good" icon={<span className="h-1.5 w-1.5 animate-pulse rounded-full bg-good" />}>
                          Gün sürüyor
                        </Badge>
                      )}
                      {o.kesin && <Badge tone="neutral">Kesinleşti</Badge>}
                      {o.ofis && <Badge tone="neutral">{o.ofis}</Badge>}
                      {o.gunluk_sinir_asildi && <Badge tone="critical">Günlük 11 saat sınırı aşıldı</Badge>}
                    </div>
                    <div className="grid grid-cols-2 gap-4 md:grid-cols-5">
                      <Stat
                        label="Geliş"
                        value={saat(o.gelis)}
                        bilgi={
                          <>
                            <p>
                              Günün ilk gerçek çalışması: bilgisayar açıldıktan sonraki 10 dakikada en az 2 dakika kullanılmalı; kendiliğinden uyanan bilgisayar
                              sayılmaz.
                            </p>
                            <p>Onaylı saha bildirimi daha erken başlıyorsa geliş o saattir. Onaylanan geliş düzeltmesi bu saatin yerine geçer.</p>
                          </>
                        }
                      />
                      <Stat
                        label="Çıkış"
                        value={o.devam_ediyor ? <span className="text-ink-2">Sürüyor</span> : saat(o.cikis)}
                        hint={!o.devam_ediyor && o.tahmini_cikis ? "Tahmini (son sinyalden)" : undefined}
                        tone="warning"
                        bilgi={
                          <>
                            <p>Son girdi anı: bilgisayarı kilitlediğin, oturumu kapattığın, uykuya aldığın ya da boşta bıraktığın an.</p>
                            <p>
                              Bu olay gelmezse (uygulama kapandı, bağlantı kesildi) son sinyal esas alınır ve çıkış tahmini yazılır.
                              {!kisisel && " Gün kapandığında çıkış hâlâ tahminiyse yöneticin bunu istisna olarak görür."}
                            </p>
                          </>
                        }
                      />
                      <Stat
                        label="Net çalışma"
                        value={sure(o.net_calisma_sn)}
                        hint={
                          o.beklenen_sn > 0 ? (
                            <div className="space-y-1.5">
                              <Meter value={doluluk} />
                              <div>Beklenen {sure(o.beklenen_sn)}</div>
                            </div>
                          ) : (
                            "Bugün çalışma beklenmiyor"
                          )
                        }
                        bilgi={
                          <>
                            <p>Geliş ile çıkış arası, molalar düşülerek. Toplantı, saha ve açıklanmamış süre dahildir.</p>
                            <p>
                              Beklenen süre o günkü mesai ya da vardiya saatlerinden tatil, izin ve rapor saatleri düşülerek bulunur.
                              {!kisisel && " Net çalışma 11 saati aşarsa yöneticin ve İK uyarı görür."}
                            </p>
                          </>
                        }
                      />
                      <Stat
                        label="Aktif"
                        value={sure(o.aktif_sn)}
                        hint={`Toplantı ${sure(o.toplanti_sn)} · Mola ${sure(o.mola_sn)}`}
                        bilgi={
                          <>
                            <p>Bilgisayar başında geçen süre, görev açık olsun ya da olmasın. 15 dakikadan kısa aralar aktif sayılır.</p>
                            <p>
                              Toplantı ve mola aktif süreye girmez. Ofisinin öğle arası penceresinde başlayan ilk ve 30 dakikadan uzun boşta kalma ya da kilit
                              sorulmadan mola sayılır; mola net çalışmadan düşülür.
                            </p>
                          </>
                        }
                      />
                      <Stat
                        label="Görev oranı"
                        value={oran(o.gorev_orani)}
                        hint={o.aciklanmamis_sn > 0 ? `Açıklanmamış ${sure(o.aciklanmamis_sn)}` : "Açıklanmamış süre yok"}
                        tone={o.aciklanmamis_sn > 3600 ? "warning" : undefined}
                        bilgi={
                          <>
                            <p>Aktif sürenin, zamanlayıcıda bir görev açıkken geçen payı.</p>
                            <p>
                              Açıklanmamış süre, 15 dakikadan uzun ve hiçbir şey olarak işaretlenmemiş boşta kalma ya da kilittir. Net çalışmaya dahildir
                              {!kisisel && "; günde 60 dakikayı aşarsa yöneticin istisna olarak görür"}.
                            </p>
                          </>
                        }
                      />
                    </div>
                    <Card
                      title="Günün akışı"
                      bilgi={
                        <>
                          <p>
                            Günün her dakikası tek bir türe yazılır. Çakışmada sıra şöyledir: toplantı, mola, saha, diğer, görev, görevsiz aktif, açıklanmamış.
                          </p>
                          {!kisisel && <p>
                            Bu çizelgeyi sen ve o tarihteki yönetici zincirin (vekil dahil) görebilir. Yöneticin baktığında gerekçe yazmak zorundadır; bakış
                            “Verimi kim gördü” sayfanda görünür.
                          </p>}
                        </>
                      }
                    >
                      {d.zaman_cizelgesi.length === 0 ? (
                        <Empty title="Bu gün için kayıt yok">Ajan olay gönderdikçe zaman çizelgesi burada oluşur.</Empty>
                      ) : (
                        <DayTimeline entries={d.zaman_cizelgesi} />
                      )}
                    </Card>
                  </div>
                );
              }}
            </Async>
          </div>
        </details>
      </div>
    </>
  );
}

function Duzeltmelerim({ duzeltmeler }: { duzeltmeler: MyDayResponse["duzeltmeler"] }) {
  return (
    <Card
      title="Düzeltme taleplerim"
      bilgi={
        <>
          <p>Talep doğrudan yöneticinin onayına gider; etkin bir vekili varsa vekile, yöneticin izindeyse ve vekili yoksa bir üst kademeye.</p>
          <p>Onaylanan düzeltme ayrı bir kayıt olarak eklenir ve gün yeniden hesaplanır; bilgisayarından gelen ham kayıt değişmez.</p>
        </>
      }
    >
      <Table stack head={["Tür", "Gerekçe", "Durum", "Talep"]}>
        {duzeltmeler.map((c) => (
          <tr key={c.id}>
            <Td className="whitespace-nowrap font-medium">{DUZELTME_TURU[c.tur]}</Td>
            <Td className="max-w-md">
              {c.gerekce}
              {c.karar_gerekcesi && <div className="text-xs text-ink-2">Karar: {c.karar_gerekcesi}</div>}
            </Td>
            <Td>
              <Badge tone={c.durum === "ONAYLANDI" ? "good" : c.durum === "REDDEDILDI" ? "critical" : "warning"}>
                {c.durum === "ONAYLANDI" ? "Onaylandı" : c.durum === "REDDEDILDI" ? "Reddedildi" : "Bekliyor"}
              </Badge>
            </Td>
            <Td label="Talep" className="text-ink-2">
              {zamanDamgasi(c.talep_zamani)}
            </Td>
          </tr>
        ))}
      </Table>
    </Card>
  );
}

export function MyWeekPage() {
  const kisisel = usePersonal();
  const [tarih, setTarih] = useState(bugun());
  const state = useApi<MyWeekResponse>(`me/week?tarih=${tarih}`);
  return (
    <>
      <PageHeader
        title="Haftam"
        description="Pazartesi–Pazar, bugüne kadar. Net çalışma ve beklenen süre."
        bilgi={
          <>
            <p>Bugün o ana kadarki değerlerle sayılır; geçmiş günler kapanınca kesinleşir.</p>
            {!kisisel && <p>
              Türkiye'deki çalışanlarda haftalık net çalışmanın 45 saati aşan kısmı fazla çalışmadır. Hafta bitince yöneticinin onayına gider; puantaja
              onaylanan süre yazılır.
            </p>}
          </>
        }
      >
        <DateNav value={tarih} onChange={setTarih} />
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state} skeleton={<StatsSkeleton />}>
        {(w) => (
          <div className="space-y-6">
            <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
              <Stat
                label="Net çalışma"
                value={sure(w.toplam.net_calisma_sn)}
                hint={
                  <div className="space-y-1.5">
                    <Meter value={w.toplam.beklenen_sn ? w.toplam.net_calisma_sn / w.toplam.beklenen_sn : 0} />
                    <div>Beklenen {sure(w.toplam.beklenen_sn)}</div>
                  </div>
                }
                bilgi={
                  <>
                    <p>Günlerin net çalışma toplamı: molalar düşülür; toplantı, saha ve açıklanmamış süre dahildir.</p>
                    <p>Beklenen süre mesai ya da vardiya saatlerinden tatil, izin ve rapor saatleri düşülerek bulunur.</p>
                  </>
                }
              />
              <Stat label="Toplantı" value={sure(w.toplam.toplanti_sn)} />
              <Stat
                label="Mola"
                value={sure(w.toplam.mola_sn)}
                bilgi={
                  <>
                    <p>
                      Mola olarak işaretlediğin süreler ve öğle arası kuralıyla sayılanlar: ofisinin öğle arası penceresinde başlayan ilk ve 30 dakikadan uzun
                      boşta kalma ya da kilit sorulmadan mola sayılır.
                    </p>
                    <p>Mola net çalışmadan düşülür.</p>
                  </>
                }
              />
              <Stat
                label="Açıklanmamış"
                value={sure(w.toplam.aciklanmamis_sn)}
                bilgi={
                  <>
                    <p>15 dakikadan uzun ve toplantı, mola ya da başka bir şey olarak işaretlenmemiş boşta kalma ya da kilit süresi. Net çalışmaya dahildir.</p>
                    <p>Böyle bir aralığı Bugünüm'den düzeltme isteyerek toplantıya, molaya, sahaya ya da bir göreve yazdırabilirsin; yöneticin onaylar.</p>
                  </>
                }
              />
            </div>
            <Card title={`${tarihKisa(w.hafta_baslangic)} haftası`}>
              <WeekChart week={w} />
            </Card>
            <Card title="Günler">
              <Table
                head={[
                  "Gün",
                  "Durum",
                  "Geliş",
                  "Çıkış",
                  "Net çalışma",
                  "Beklenen",
                  "Toplantı",
                  <span className="inline-flex items-center gap-1">
                    Görev oranı <Bilgi etiket="Görev oranı hakkında bilgi">Aktif sürenin, zamanlayıcıda bir görev açıkken geçen payı.</Bilgi>
                  </span>,
                ]}
              >
                {w.gunler.map((d) => (
                  <tr key={d.tarih} className="tabular">
                    <Td className="font-medium">{tarihKisa(d.tarih)}</Td>
                    <Td>
                      <Badge tone="neutral">{GUN_DURUMU[d.gun_durumu]}</Badge>
                    </Td>
                    <Td>{saat(d.gelis)}</Td>
                    <Td>
                      {saat(d.cikis)}
                      {d.tahmini_cikis && <span className="ml-1 text-xs text-warning-ink">tahmini</span>}
                    </Td>
                    <Td className="font-medium">{sure(d.net_calisma_sn)}</Td>
                    <Td className="text-ink-2">{sure(d.beklenen_sn)}</Td>
                    <Td className="text-ink-2">{sure(d.toplanti_sn)}</Td>
                    <Td>{oran(d.gorev_orani)}</Td>
                  </tr>
                ))}
              </Table>
            </Card>
          </div>
        )}
      </Async>
    </>
  );
}

/** Erişim kaydının kapsam kodu: "ZAMAN_CIZELGESI:2026-12-04", "EK:<kimlik>", "EK_DOGRULAMA:<kimlik>". */
function kapsamAdi(kapsam: string): string {
  const i = kapsam.indexOf(":");
  const tur = i < 0 ? kapsam : kapsam.slice(0, i);
  const deger = i < 0 ? "" : kapsam.slice(i + 1);
  if (tur === "ZAMAN_CIZELGESI") return /^\d{4}-\d{2}-\d{2}$/.test(deger) ? `${tarihUzun(deger)} zaman çizelgesi` : "Zaman çizelgesi";
  if (tur === "EK") return "Rapor belgesi (ek)";
  if (tur === "EK_DOGRULAMA") return "Rapor belgesinin doğrulaması";
  return kapsam;
}

export function AccessLogPage() {
  const state = useApi<AccessLogResponse>("me/access-log");
  return (
    <>
      <PageHeader
        title="Verimi kim gördü"
        description="Son 90 günde ayrıntılı verini kimin, ne zaman ve hangi gerekçeyle görüntülediği."
        bilgi={
          <>
            <p>
              Dakika düzeyindeki zaman çizelgeni yalnızca o tarihteki yönetici zincirin (vekil dahil) açabilir ve her açışta gerekçe yazar. Sana ait bir ek
              dosyanın her indirilişi ve doğrulanması da buraya düşer.
            </p>
            <p>Günlük toplamlarına bakılması ve kendi gününe bakman buraya yazılmaz. Ekranda en fazla son 500 kayıt görünür.</p>
          </>
        }
      />
      <Async state={state}>
        {(a) => (
          <Card>
            {a.kayitlar.length === 0 ? (
              <Empty title="Kimse görüntülemedi">Yöneticin dakika düzeyinde zaman çizelgene baktığında burada görünür.</Empty>
            ) : (
              <Table stack head={["Zaman", "Görüntüleyen", "Ne", "Gerekçe"]}>
                {a.kayitlar.map((k, i) => (
                  <tr key={i}>
                    <Td className="whitespace-nowrap text-ink-2">
                      <Clock3 size={13} className="mr-1.5 inline" />
                      {zamanDamgasi(k.zaman)}
                    </Td>
                    <Td className="font-medium">{k.goruntuleyen.ad_soyad ?? "—"}</Td>
                    <Td label="Ne">{kapsamAdi(k.kapsam)}</Td>
                    <Td label="Gerekçe" className="text-ink-2">
                      {k.gerekce ?? "—"}
                    </Td>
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
