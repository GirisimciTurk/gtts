import {
  Activity,
  LayoutDashboard,
  Award,
  Banknote,
  Bell,
  BriefcaseBusiness,
  Bug,
  Building2,
  CalendarClock,
  CalendarDays,
  CalendarRange,
  CircleUserRound,
  ClipboardList,
  Coffee,
  Contact,
  Eye,
  FileCheck,
  FileClock,
  FileSpreadsheet,
  Handshake,
  HeartPulse,
  Inbox,
  KeyRound,
  Megaphone,
  LogOut,
  Menu,
  MessageCircleQuestion,
  MessageSquareWarning,
  MonitorSmartphone,
  Network,
  Palmtree,
  Presentation,
  Receipt,
  ScrollText,
  Sparkles,
  Store,
  Sun,
  Table2,
  TriangleAlert,
  Trophy,
  UserCog,
  Wallet,
  X,
} from "lucide-react";
import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from "react";
import isaret from "./assets/isaret.svg";
import logo from "./assets/logo.jpg";
import { api, ApiError, cikisNedeni, EKYP_GIRIS_ADRESI, ekypGirisi, getMe, login, logout, signedOutOnPurpose, ULASILAMADI, useApi, type Me, type Setup } from "./api";
import { can, canAny, pazarlamaciMi, serbestMi, tamZamanliMi, yonetirYaDaIk, type Yetkim } from "./manage";
import { hashParcalari, rozetDinle } from "./nav";
import { PersonalContext } from "./personal";
import { PermissionsPage, PersonnelPage, TasksPage, UnitsPage } from "./pages/manage";
import { BeyanPage, PazarPage } from "./pages/is";
import { BasariPage, OdullerPage } from "./pages/basari";
import { HakedisimPage, HakedisPage } from "./pages/hakedis";
import { KahvePage } from "./pages/kahve";
import { DemoDayPage } from "./pages/demo";
import { Avatar, Button, cx, Notice, Skeleton } from "./components/ui";
import { DevicesPage, HealthPage, OfficesPage } from "./pages/admin";
import { FeedbackDrawer, IssueReportsPage } from "./pages/feedback";
import { ErrorsPage } from "./pages/errors";
import { AccessLogPage, MyDayPage, MyWeekPage } from "./pages/me";
import { AccountPage } from "./pages/account";
import { ApprovalsPage, LeavePage, onayBekleyen, PayrollPage, showApprovals } from "./pages/hr";
import { AuditPage, showAudit } from "./pages/audit";
import { CalendarPage, showCalendar } from "./pages/calendar";
import { ShiftsPage, showShifts } from "./pages/shifts";
import { ExceptionsPage, NotificationsPage, PlansPage, PresencePage, SummariesPage, TimesheetsPage } from "./pages/team";
import { TakdirPage } from "./pages/takdir";
import { SoruPage } from "./pages/soru";
import { CompanySwitcher, SetupPage } from "./pages/company";
import { OverviewPage, showOverview } from "./pages/overview";
import { TeamsPage } from "./pages/teams";
import { IlanlarPage, MusterilerimPage, PazarlamaPage, SatisIslerimPage, SatislarimPage } from "./pages/pazarlama";

interface Route {
  id: string;
  ad: string;
  icon: ReactNode;
  grup: "EKYP" | "Ben" | "Satış" | "Topluluk" | "Ekip" | "Yönetim" | "Sistem";
  /** Menüde görünme koşulu (etkin yetkiler); yoksa herkese. */
  goster?: (y: Yetkim) => boolean;
  /** Menüdeki sayı rozeti. */
  rozet?: "bildirim" | "onay";
  render: (me: Me, y: Yetkim, reloadMe: () => void, onayBekleyen: number) => ReactNode;
}

const sistem = (y: Yetkim) => can(y, "SISTEM_YONETIMI");
/** Mesai, izin ve devam ekranları: serbest uzmanın ve pazarlamacının mesaisi ve izni yoktur, ekibin devam verisini de görmez. */
const tamZamanli = tamZamanliMi;
/**
 * Pazarlamacının göreceği ekranlar (dış pazarlamacı, 9 Aralık 2026): kendi satış alanı, Hakedişim, Hesabım, Verimi kim
 * gördü ve Bildirimler. Sunucu da diğer uç noktaları reddeder (PAZARLAMACI_ROTALARI).
 */
const PAZARLAMACI_EKRANLARI = new Set(["satis-islerim", "ilanlar", "musterilerim", "satislarim", "hakedisim", "hesap", "erisim", "bildirimler"]);

/** The personal space has no team: only the person's own day, tasks, hours and computers. */
const KISISEL_EKRANLARI = new Map([
  ["bugun", null],
  ["hafta", null],
  ["hesap", null],
  ["bildirimler", null],
  ["gorevler", null],
  ["personel", "Çalışma saatlerim"],
  ["cihazlar", null],
]);

/** Only with `me.yonetim`: the EKYP management account, whatever company is open. */
const TEAMS_ROUTE: Route = { id: "ekipler", ad: "Bütün ekipler", icon: <Building2 size={16} />, grup: "EKYP", render: (me, _y, reloadMe) => <TeamsPage me={me} reloadMe={reloadMe} /> };

const ROUTES: Route[] = [
  { id: "bugun", ad: "Bugünüm", icon: <Sun size={16} />, grup: "Ben", goster: tamZamanli, render: (_m, y) => <MyDayPage yetki={y} /> },
  { id: "hafta", ad: "Haftam", icon: <CalendarDays size={16} />, grup: "Ben", goster: tamZamanli, render: () => <MyWeekPage /> },
  { id: "izin", ad: "İzinlerim", icon: <Palmtree size={16} />, grup: "Ben", goster: tamZamanli, render: (_m, y) => <LeavePage yetki={y} /> },
  { id: "hesap", ad: "Hesabım", icon: <CircleUserRound size={16} />, grup: "Ben", render: (me, _y, reloadMe) => <AccountPage sifreGecici={me.sifre_gecici} onPasswordChanged={reloadMe} /> },
  { id: "beyan", ad: "İş beyanım", icon: <FileClock size={16} />, grup: "Ben", goster: serbestMi, render: () => <BeyanPage /> },
  { id: "basari", ad: "Başarı Puanı", icon: <Sparkles size={16} />, grup: "Ben", render: () => <BasariPage /> },
  { id: "satis-islerim", ad: "Satabileceğim işler", icon: <Handshake size={16} />, grup: "Satış", goster: pazarlamaciMi, render: () => <SatisIslerimPage /> },
  { id: "ilanlar", ad: "Satış ilanları", icon: <Megaphone size={16} />, grup: "Satış", goster: pazarlamaciMi, render: () => <IlanlarPage /> },
  { id: "musterilerim", ad: "Müşterilerim", icon: <Contact size={16} />, grup: "Satış", goster: pazarlamaciMi, render: () => <MusterilerimPage /> },
  { id: "satislarim", ad: "Satışlarım", icon: <Receipt size={16} />, grup: "Satış", goster: pazarlamaciMi, render: () => <SatislarimPage /> },
  { id: "hakedisim", ad: "Hakedişim", icon: <Wallet size={16} />, grup: "Ben", render: () => <HakedisimPage /> },
  { id: "erisim", ad: "Verimi kim gördü", icon: <Eye size={16} />, grup: "Ben", render: () => <AccessLogPage /> },
  { id: "takdir", ad: "Kupa ve alkış", icon: <Trophy size={16} />, grup: "Topluluk", render: (_m, y) => <TakdirPage yetki={y} /> },
  { id: "soru-sor", ad: "Soru Sor", icon: <MessageCircleQuestion size={16} />, grup: "Topluluk", render: (_m, y) => <SoruPage yetki={y} /> },
  { id: "pazar", ad: "Açık Görev Pazarı", icon: <Store size={16} />, grup: "Topluluk", render: (_m, y) => <PazarPage yetki={y} /> },
  { id: "kahve", ad: "Kahve Ruleti", icon: <Coffee size={16} />, grup: "Topluluk", render: (_m, y) => <KahvePage yetki={y} /> },
  { id: "demo-day", ad: "Demo Day", icon: <Presentation size={16} />, grup: "Topluluk", render: (_m, y) => <DemoDayPage yetki={y} /> },
  { id: "ozet", ad: "Ekip özeti", icon: <LayoutDashboard size={16} />, grup: "Ekip", goster: showOverview, render: (_m, y, reloadMe, onay) => <OverviewPage yetki={y} reloadMe={reloadMe} onayBekleyen={onay} /> },
  { id: "canli", ad: "Canlı durum", icon: <Activity size={16} />, grup: "Ekip", goster: tamZamanli, render: (me) => <PresencePage me={me} /> },
  { id: "planlar", ad: "Ekip planları", icon: <ClipboardList size={16} />, grup: "Ekip", goster: tamZamanli, render: (_m, y) => <PlansPage yetki={y} /> },
  { id: "ozetler", ad: "Günlük özetler", icon: <Table2 size={16} />, grup: "Ekip", goster: tamZamanli, render: (_m, y) => <SummariesPage yetki={y} /> },
  // İstisnalar yöneticiye (yönettiği kişiler) ve İK'ya üretilir; diğerlerine liste hep boştur.
  { id: "istisnalar", ad: "İstisnalar", icon: <TriangleAlert size={16} />, grup: "Ekip", goster: yonetirYaDaIk, render: (_m, y) => <ExceptionsPage yetki={y} /> },
  { id: "puantaj-onaylari", ad: "Puantaj onayları", icon: <FileCheck size={16} />, grup: "Ekip", goster: yonetirYaDaIk, render: (_m, y) => <TimesheetsPage yetki={y} /> },
  { id: "bildirimler", ad: "Bildirimler", icon: <Bell size={16} />, grup: "Ekip", rozet: "bildirim", render: (_m, y) => <NotificationsPage yetki={y} /> },
  { id: "onaylar", ad: "Onay kuyruğu", icon: <Inbox size={16} />, grup: "Ekip", goster: showApprovals, rozet: "onay", render: () => <ApprovalsPage /> },
  { id: "gorevler", ad: "Görevler", icon: <BriefcaseBusiness size={16} />, grup: "Ekip", render: (_m, y) => <TasksPage yetki={y} /> },
  { id: "personel", ad: "Personel", icon: <UserCog size={16} />, grup: "Yönetim", goster: (y) => canAny(y, "PERSONEL_GORUNTULE"), render: (_m, y) => <PersonnelPage yetki={y} /> },
  {
    id: "birimler",
    ad: "Birimler ve mola",
    icon: <Network size={16} />,
    grup: "Yönetim",
    goster: (y) => (["PERSONEL_GORUNTULE", "BIRIM_YONET", "YETKI_VER", "PERSONEL_EKLE"] as const).some((p) => canAny(y, p)),
    render: (_m, y) => <UnitsPage yetki={y} />,
  },
  {
    id: "puantaj",
    ad: "Puantaj",
    icon: <FileSpreadsheet size={16} />,
    grup: "Yönetim",
    goster: (y) => can(y, "IK") || can(y, "MUHASEBE"),
    render: () => <PayrollPage />,
  },
  {
    id: "hakedis",
    ad: "Hakediş",
    icon: <Banknote size={16} />,
    grup: "Yönetim",
    goster: (y) => can(y, "IK") || can(y, "MUHASEBE"),
    render: (_m, y) => <HakedisPage yetki={y} />,
  },
  {
    id: "basari-odulleri",
    ad: "Başarı ödülleri",
    icon: <Award size={16} />,
    grup: "Yönetim",
    goster: (y) => can(y, "IK") || can(y, "MUHASEBE"),
    render: () => <OdullerPage />,
  },
  // Muhasebe yalnızca Satışlar sekmesini görür: onaylı satışa tahsilat girer.
  { id: "pazarlama", ad: "Pazarlama", icon: <Megaphone size={16} />, grup: "Yönetim", goster: (y) => can(y, "PAZARLAMA") || can(y, "MUHASEBE"), render: (_m, y) => <PazarlamaPage yetki={y} /> },
  { id: "yetkiler", ad: "Yetkiler", icon: <KeyRound size={16} />, grup: "Yönetim", goster: (y) => canAny(y, "YETKI_VER"), render: (_m, y) => <PermissionsPage yetki={y} /> },
  { id: "vardiyalar", ad: "Vardiyalar", icon: <CalendarClock size={16} />, grup: "Yönetim", goster: showShifts, render: (_m, y) => <ShiftsPage yetki={y} /> },
  { id: "tatiller", ad: "Tatiller ve izin türleri", icon: <CalendarRange size={16} />, grup: "Yönetim", goster: showCalendar, render: () => <CalendarPage /> },
  { id: "denetim", ad: "Denetim kaydı", icon: <ScrollText size={16} />, grup: "Yönetim", goster: showAudit, render: () => <AuditPage /> },
  { id: "cihazlar", ad: "Cihazlar", icon: <MonitorSmartphone size={16} />, grup: "Sistem", goster: sistem, render: () => <DevicesPage /> },
  { id: "ofisler", ad: "Ofisler", icon: <Building2 size={16} />, grup: "Sistem", goster: sistem, render: () => <OfficesPage /> },
  { id: "saglik", ad: "Sistem sağlığı", icon: <HeartPulse size={16} />, grup: "Sistem", goster: (y) => sistem(y) && y.sirket.ana, render: () => <HealthPage /> },
  { id: "sorunlar", ad: "Sorun bildirimleri", icon: <MessageSquareWarning size={16} />, grup: "Sistem", goster: sistem, render: () => <IssueReportsPage /> },
  { id: "hatalar", ad: "Hatalar", icon: <Bug size={16} />, grup: "Sistem", goster: sistem, render: () => <ErrorsPage /> },
];

function unvan(y: Yetkim | null): string {
  if (!y) return "";
  if (y.genel_mudur) return !y.sahip ? "Yönetici" : y.sirket.ana ? "Genel müdür" : "Ekibin sahibi";
  if (pazarlamaciMi(y)) return "Pazarlamacı";
  if (serbestMi(y)) return "Serbest uzman";
  const r = [can(y, "IK") && "İK", can(y, "MUHASEBE") && "Muhasebe", can(y, "SISTEM_YONETIMI") && "Sistem yöneticisi", can(y, "PAZARLAMA") && "Pazarlama"].filter(Boolean);
  if (r.length) return r.join(" · ");
  if (y.yetkiler.some((s) => s.kaynaklar.includes("YONETICI"))) return "Yönetici";
  return y.yetkiler.length ? "Yetkili" : "Çalışan";
}

/** Adres çubuğundaki ekran (#/ekran?parametre): [ekran, tam adres, ekrana git]. */
function useHash(): [string, string, (id: string) => void] {
  const read = () => window.location.hash.replace(/^#\/?/, "");
  const [hash, setHash] = useState(read);
  useEffect(() => {
    const on = () => setHash(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return [hashParcalari()[0], hash, (id) => (window.location.hash = `/${id}`)];
}

/**
 * Menü rozetleri: okunmamış bildirim ve karar bekleyen talep sayısı. Dakikada bir (sekme görünürken),
 * ekran değişince ve bir ekran "sayı değişti" dediğinde yenilenir. Hata olursa son sayı kalır.
 */
function useRozetler(onayAcik: boolean, ekran: string): Record<"bildirim" | "onay", number> {
  const [r, setR] = useState({ bildirim: 0, onay: 0 });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const yenile = () => setTick((t) => t + 1);
    const birak = rozetDinle(yenile);
    const z = setInterval(() => document.visibilityState === "visible" && yenile(), 60_000);
    return () => {
      birak();
      clearInterval(z);
    };
  }, []);
  useEffect(() => {
    let alive = true;
    void Promise.all([
      api<{ okunmamis_sayisi: number }>("notifications?okunmamis=true&limit=1").then((x) => x.okunmamis_sayisi, () => null),
      onayAcik ? onayBekleyen().catch(() => null) : Promise.resolve(0),
    ]).then(([bildirim, onay]) => alive && setR((s) => ({ bildirim: bildirim ?? s.bildirim, onay: onay ?? s.onay })));
    return () => {
      alive = false;
    };
  }, [onayAcik, ekran, tick]);
  return r;
}

function Rozet({ n, ad }: { n: number; ad: string }) {
  if (n <= 0) return null;
  return (
    <span className="ml-auto rounded-full bg-accent px-1.5 py-px text-[11px] font-semibold text-white tabular">
      {n > 99 ? "99+" : n}
      <span className="sr-only"> {ad}</span>
    </span>
  );
}

function Logo({ alt = "Deneme paneli" }: { alt?: string }) {
  return (
    <div className="flex items-center gap-2.5">
      <img src={isaret} alt="" className="h-8 w-8" />
      <div className="leading-tight">
        <div className="text-sm font-semibold">SyncHUB</div>
        <div className="max-w-40 truncate text-[11px] text-ink-2">{alt}</div>
      </div>
    </div>
  );
}

/**
 * Sign-in with the EKYP account: without a session the app goes straight to EKYP (a browser with an open
 * EKYP session comes back signed in without seeing anything). Only after a deliberate sign-out, or when the
 * session ended for a reason worth showing, does it wait for a click.
 */
function EkypLoginPage() {
  const [neden] = useState(cikisNedeni);
  const [cikti] = useState(() => signedOutOnPurpose());
  const otomatik = !neden && !cikti;
  useEffect(() => {
    if (otomatik) window.location.replace(EKYP_GIRIS_ADRESI);
  }, [otomatik]);
  if (otomatik) return <Acilis />;
  return (
    <div className="grid min-h-screen place-items-center px-4">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center gap-3">
          <img src={logo} alt="SyncHUB" className="h-28 w-28 rounded-3xl shadow-sm ring-1 ring-black/10 dark:ring-white/10" />
        </div>
        <div className="space-y-4 rounded-2xl bg-surface p-7 ring-1 ring-black/5 shadow-sm dark:ring-white/10">
          <div>
            <h1 className="text-lg font-semibold">Giriş yap</h1>
            <p className="mt-1 text-sm text-ink-2">SyncHUB'a EKYP hesabınla girersin; ayrı bir şifre yok.</p>
          </div>
          {neden ? <Notice tone="info">{neden}</Notice> : cikti ? <Notice tone="info">SyncHUB'dan çıktın.</Notice> : null}
          <Button
            variant="primary"
            onClick={() => {
              signedOutOnPurpose(false);
              window.location.assign(EKYP_GIRIS_ADRESI);
            }}
          >
            EKYP hesabınla gir
          </Button>
        </div>
      </div>
    </div>
  );
}

function LoginPage({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Oturum kapandıysa nedeni (süre doldu, hesap kapatıldı) bir kez gösterilir.
  const [neden] = useState(cikisNedeni);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(email, password);
      onDone();
    } catch (err) {
      // Sunucunun metni: hatalı şifre, şifresi tanımlı olmayan hesap, çok fazla deneme (bekleme süresiyle).
      setError(err instanceof ApiError ? err.message : ULASILAMADI);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid min-h-screen place-items-center px-4">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center gap-3">
          <img src={logo} alt="SyncHUB" className="h-28 w-28 rounded-3xl shadow-sm ring-1 ring-black/10 dark:ring-white/10" />
          <div className="text-sm text-ink-2">Deneme paneli</div>
        </div>
        <form onSubmit={submit} className="space-y-4 rounded-2xl bg-surface p-7 ring-1 ring-black/5 shadow-sm dark:ring-white/10">
          <div>
            <h1 className="text-lg font-semibold">Giriş yap</h1>
            <p className="mt-1 text-sm text-ink-2">Ajan girişindeki şirket e-postan ve şifren.</p>
          </div>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">E-posta</span>
            <input
              type="email"
              required
              autoFocus
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="h-10 w-full rounded-lg bg-page px-3 text-base ring-1 ring-black/10 outline-none focus:ring-2 focus:ring-accent sm:text-sm dark:ring-white/15"
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">Şifre</span>
            <input
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="h-10 w-full rounded-lg bg-page px-3 text-base ring-1 ring-black/10 outline-none focus:ring-2 focus:ring-accent sm:text-sm dark:ring-white/15"
            />
          </label>
          {neden && !error && <Notice tone="info">{neden}</Notice>}
          {error && (
            <div role="alert" className="rounded-lg bg-critical/10 px-3 py-2 text-sm text-critical-ink">
              {error}
            </div>
          )}
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Giriş yapılıyor…" : "Giriş yap"}
          </Button>
        </form>
        <p className="mt-6 text-center text-xs text-ink-2">
          Şifren yoksa ya da unuttuysan yöneticinden ya da İK'dan geçici şifre iste. Gerçek CRM ekranları gelene kadar Zaman Servisini denemek içindir.
        </p>
      </div>
    </div>
  );
}

function Shell({ me, reloadMe }: { me: Me; reloadMe: () => void }) {
  const yetkiState = useApi<Yetkim>("manage/me");
  const acikSirket = me.sirketler?.find((s) => s.id === me.sirket_id);
  const yetki: Yetkim = yetkiState.data ?? {
    employee_id: "",
    genel_mudur: false,
    sahip: false,
    calisma_turu: "TAM_ZAMANLI",
    yetkiler: [],
    sirket: { id: "", ad: acikSirket?.ad ?? "", tur: acikSirket?.tur ?? "SIRKET", ana: false },
  };
  const kisisel = yetki.sirket.tur === "KISISEL";
  const ekipRoutes = ROUTES.filter(
    (r) => (pazarlamaciMi(yetki) ? PAZARLAMACI_EKRANLARI.has(r.id) : true) && (!kisisel || KISISEL_EKRANLARI.has(r.id)) && (!r.goster || r.goster(yetki)),
  ).map((r) => (kisisel ? { ...r, grup: "Ben" as const, ad: KISISEL_EKRANLARI.get(r.id) ?? r.ad } : r));
  const routes = me.yonetim ? [TEAMS_ROUTE, ...ekipRoutes] : ekipRoutes;
  const logoAlti = yetki.sirket.ad || (ekypGirisi() ? "" : undefined);
  const [ekran, adres, go] = useHash();
  // Açılış ekranı: yönetim hesabında Bütün ekipler, ekibin yöneticilerinde Ekip özeti, diğerlerinde Bugünüm; serbest uzmanda (Bugünüm'ü yok) Kupa ve alkış; pazarlamacıda Satabileceğim işler.
  const route =
    routes.find((r) => r.id === ekran) ??
    routes.find((r) => r.id === "ekipler") ??
    routes.find((r) => r.id === "ozet") ??
    routes.find((r) => r.id === "bugun") ??
    routes.find((r) => r.id === "takdir") ??
    routes.find((r) => r.id === "satis-islerim") ??
    routes[0]!;
  const [menu, setMenu] = useState(false);
  const [sorun, setSorun] = useState(false);
  // Who runs the team sees the team first; everybody else their own day.
  const gruplar = showOverview(yetki)
    ? (["EKYP", "Ekip", "Yönetim", "Ben", "Satış", "Topluluk", "Sistem"] as const)
    : (["EKYP", "Ben", "Satış", "Topluluk", "Ekip", "Yönetim", "Sistem"] as const);
  const rozet = useRozetler(yetkiState.data !== null && showApprovals(yetkiState.data), route.id);
  const rozetAdi = { bildirim: "okunmamış", onay: "karar bekliyor" } as const;

  const nav = (
    <nav className="space-y-6">
      {gruplar.map((g) => {
        const items = routes.filter((r) => r.grup === g);
        if (items.length === 0) return null;
        return (
          <div key={g}>
            <div className="mb-1.5 px-3 text-[11px] font-semibold tracking-wide text-ink-2 uppercase">{g}</div>
            <ul className="space-y-0.5">
              {items.map((r) => (
                <li key={r.id}>
                  <button
                    onClick={() => {
                      go(r.id);
                      setMenu(false);
                    }}
                    className={cx(
                      "flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-sm transition-colors",
                      r.id === route.id ? "bg-accent/10 font-medium text-accent" : "text-ink-2 hover:bg-ink/5 hover:text-ink",
                    )}
                  >
                    {r.icon}
                    {r.ad}
                    {r.rozet && <Rozet n={rozet[r.rozet]} ad={rozetAdi[r.rozet]} />}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </nav>
  );

  const user = (
    <div className="flex items-center gap-3">
      <button
        title="Hesabım"
        className="-m-1 flex min-w-0 flex-1 items-center gap-3 rounded-lg p-1 text-left hover:bg-ink/5"
        onClick={() => {
          go("hesap");
          setMenu(false);
        }}
      >
        <Avatar name={me.ad_soyad} size={34} />
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-sm font-medium">{me.ad_soyad}</div>
          <div className="truncate text-[11px] text-ink-2">{kisisel ? "Kişisel alan" : unvan(yetkiState.data)}</div>
        </div>
      </button>
      <button
        aria-label="Sorun bildir"
        title="Sorun bildir"
        className="grid h-8 w-8 place-items-center rounded-lg text-ink-2 hover:bg-ink/5 hover:text-ink"
        onClick={() => {
          setSorun(true);
          setMenu(false);
        }}
      >
        <MessageSquareWarning size={16} />
      </button>
      <button
        aria-label="Çıkış"
        title="Çıkış"
        className="grid h-8 w-8 place-items-center rounded-lg text-ink-2 hover:bg-ink/5 hover:text-ink"
        onClick={() => {
          if (ekypGirisi()) signedOutOnPurpose(true);
          void logout().finally(() => window.location.reload());
        }}
      >
        <LogOut size={16} />
      </button>
    </div>
  );

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[15.5rem_1fr]">
      <aside className="sticky top-0 hidden h-screen flex-col border-r border-hairline bg-surface px-3 py-5 lg:flex">
        <div className="px-3">
          <Logo alt={logoAlti} />
        </div>
        <div className="mt-5">
          <CompanySwitcher me={me} ad={yetki.sirket.ad} onReload={reloadMe} />
        </div>
        <div className="mt-5 flex-1 overflow-y-auto">{nav}</div>
        <div className="border-t border-hairline px-2 pt-4">{user}</div>
      </aside>

      <header className="sticky top-0 z-30 flex items-center justify-between border-b border-hairline bg-surface/90 px-4 py-3 backdrop-blur lg:hidden">
        <Logo alt={logoAlti} />
        <button aria-label="Menü" aria-expanded={menu} className="relative grid h-9 w-9 place-items-center rounded-lg hover:bg-ink/5" onClick={() => setMenu((m) => !m)}>
          {menu ? <X size={18} /> : <Menu size={18} />}
          {!menu && rozet.bildirim + rozet.onay > 0 && <span className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-accent" />}
        </button>
      </header>
      {menu && (
        <div className="fixed inset-x-0 top-[57px] bottom-0 z-20 flex flex-col bg-surface px-3 py-5 lg:hidden">
          <div className="mb-5">
            <CompanySwitcher me={me} ad={yetki.sirket.ad} onReload={reloadMe} />
          </div>
          <div className="flex-1 overflow-y-auto">{nav}</div>
          <div className="border-t border-hairline px-2 pt-4">{user}</div>
        </div>
      )}

      <main className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-8">
        {me.sifre_gecici && route.id !== "hesap" && (
          <div className="mb-6">
            <Notice tone="info">
              <span className="flex flex-wrap items-center justify-between gap-2">
                Yöneticinin verdiği geçici şifreyle girdin. Kendi şifreni Hesabım'dan belirle.
                <Button onClick={() => go("hesap")}>Şifremi belirle</Button>
              </span>
            </Notice>
          </div>
        )}
        {yetkiState.error && (
          <div className="mb-6">
            <Notice tone="critical">
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span>Yetkilerin alınamadı ({yetkiState.error.message}); menüde yalnızca herkese açık ekranlar var.</span>
                <Button onClick={yetkiState.reload}>Yeniden dene</Button>
              </span>
            </Notice>
          </div>
        )}
        {yetkiState.loading && !yetkiState.data ? <Skeleton className="h-40 w-full" /> : <Fragment key={adres}><PersonalContext.Provider value={kisisel}>{route.render(me, yetki, reloadMe, rozet.onay)}</PersonalContext.Provider></Fragment>}
      </main>
      <FeedbackDrawer open={sorun} onClose={() => setSorun(false)} sayfa={route.ad} />
    </div>
  );
}

/** Açılış ekranı: logo ve hareketli çubuk (index.html'deki ilk kareyle aynı). */
function Acilis() {
  const [yavas, setYavas] = useState(false);
  useEffect(() => {
    const z = setTimeout(() => setYavas(true), 3000);
    return () => clearTimeout(z);
  }, []);
  return (
    <div className="acilis" role="status">
      <img src={isaret} alt="SyncHUB" />
      <div className="cubuk">
        <span />
      </div>
      <p>{yavas ? "Sunucu yavaş yanıt veriyor…" : "Sunucuya bağlanılıyor…"}</p>
    </div>
  );
}

/** Oturum bilgisi alınamadı (sunucu ya da ağ): giriş ekranına atmadan yeniden denetir. */
function Ulasilamadi({ hata, onRetry }: { hata: string; onRetry: () => void }) {
  return (
    <div className="acilis" role="alert">
      <img src={isaret} alt="SyncHUB" style={{ animation: "none" }} />
      <p>{hata}</p>
      <Button onClick={onRetry}>Yeniden dene</Button>
    </div>
  );
}

export function App() {
  const [me, setMe] = useState<Me | Setup | null | "giris" | { hata: string }>(null);
  const load = () =>
    getMe()
      .then(setMe)
      // Yalnızca oturum yoksa giriş ekranı; sunucuya ulaşılamıyorsa yeniden dene.
      .catch((e: unknown) => setMe(e instanceof ApiError && e.status === 401 ? "giris" : { hata: e instanceof ApiError ? e.message : ULASILAMADI }));
  useEffect(() => {
    void load();
  }, []);
  // Signed in again: a later expiry may sign in with EKYP on its own.
  useEffect(() => {
    if (me && typeof me === "object" && "crm_personel_id" in me) signedOutOnPurpose(false);
  }, [me]);
  if (me === null) return <Acilis />;
  if (me === "giris") return ekypGirisi() ? <EkypLoginPage /> : <LoginPage onDone={() => void load()} />;
  if ("hata" in me)
    return (
      <Ulasilamadi
        hata={me.hata}
        onRetry={() => {
          setMe(null);
          void load();
        }}
      />
    );
  if ("kurulum" in me)
    return (
      <SetupPage
        setup={me}
        logo={logo}
        onReload={() => void load()}
        onSignOut={() => {
          signedOutOnPurpose(true);
          void logout().finally(() => window.location.reload());
        }}
      />
    );
  return <Shell me={me} reloadMe={() => void load()} />;
}
