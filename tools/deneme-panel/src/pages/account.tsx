import { PRIVACY_NOTICE_URL, type AccountResponse as AccountSchema } from "@gtts/api";
import type { z } from "zod";
import { Copy, Download, KeyRound, Laptop, Monitor } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { changeMyPassword, download, ekypGirisi, useApi } from "../api";
import { Feedback, useAction } from "../components/action";
import { Async, Badge, Button, Card, Empty, Field, Input, Notice, PageHeader, RefreshButton, Skeleton } from "../components/ui";
import { zamanDamgasi } from "../format";

type AccountResponse = z.infer<typeof AccountSchema>;

const PLATFORM = { windows: "Windows", macos: "macOS", linux: "Linux" } as const;
const SAHIPLIK = { SIRKET: "Şirket cihazı", KISISEL: "Kişisel cihaz" } as const;
const DURUM = {
  AKTIF: { ad: "Etkin", ton: "good" },
  DEVRE_DISI: { ad: "Devre dışı", ton: "warning" },
  SILINDI: { ad: "Silindi", ton: "neutral" },
} as const;

/** Etiket/değer satırları; telefonda alt alta, genişte iki sütun. */
function Bilgiler({ satirlar }: { satirlar: [string, ReactNode, boolean?][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-1 px-5 py-4 text-sm sm:grid-cols-[max-content_1fr] sm:gap-y-2">
      {satirlar.map(([etiket, deger, kod]) => (
        <div key={etiket} className="contents">
          <dt className="text-ink-2 max-sm:mt-2 max-sm:text-xs">{etiket}</dt>
          <dd className={kod ? "font-mono text-[13px] break-all" : "break-words"}>{deger}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Destek için düz metin özet. */
function ozetMetni(a: AccountResponse): string {
  const satir = (e: string, d: string | null | undefined) => (d ? [`${e}: ${d}`] : []);
  return [
    "# Hesap",
    ...satir("Ad soyad", a.ad_soyad),
    ...satir("Personel no", a.crm_personel_id),
    ...satir("E-posta", a.eposta),
    ...satir("Ofis", a.ofis ? `${a.ofis.ad}${a.ofis.kod ? ` (${a.ofis.kod})` : ""}` : "Atanmamış"),
    ...satir("Birim", a.birimler.map((b) => b.ad).join(", ") || "Atanmamış"),
    "",
    "# Bağlantı",
    ...satir("Dış IP adresi", a.baglanti_ip),
    ...satir("Son bildirilen ağ geçidi MAC", a.ag ? `${a.ag.ag_gecidi_mac}${a.ag.ofis_agi === true ? " (ofis ağı)" : a.ag.ofis_agi === false ? " (ofis dışı)" : ""}` : null),
    "",
    "# Cihazlarım",
    ...a.cihazlar.map(
      (c) =>
        `${c.cihaz_adi ?? "—"}: ${PLATFORM[c.platform]}, ${SAHIPLIK[c.sahiplik]}, ${DURUM[c.durum].ad}, son bağlantı ${zamanDamgasi(c.son_baglanti)}`,
    ),
  ].join("\n");
}

function Kopyala({ metin }: { metin: string }) {
  const [tamam, setTamam] = useState(false);
  return (
    <Button
      onClick={() =>
        navigator.clipboard.writeText(metin).then(() => {
          setTamam(true);
          setTimeout(() => setTamam(false), 2000);
        })
      }
    >
      <Copy size={14} />
      {tamam ? "Kopyalandı" : "Bilgileri kopyala"}
    </Button>
  );
}

export function AccountPage({ sifreGecici, onPasswordChanged }: { sifreGecici?: boolean; onPasswordChanged?: () => void }) {
  const state = useApi<AccountResponse>("me/account");
  return (
    <>
      <PageHeader
        title="Hesabım"
        description="Hangi hesapla girdiğin, ofisin ve birimin, kayıtlı cihazların ve bağlantı bilgilerin. Destek isterken bilgileri kopyalayıp iletebilirsin."
        bilgi={
          <>
            <p>Ad, e-posta, ofis ve birim bilgilerini buradan değiştiremezsin; yanlışsa yöneticine ya da İK'ya bildir.</p>
            <p>“Bilgileri kopyala” yalnızca bu sayfadaki bilgileri panoya alır; hiçbir yere göndermez.</p>
          </>
        }
      >
        {state.data && <Kopyala metin={ozetMetni(state.data)} />}
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state} skeleton={<Skeleton className="h-96" />}>
        {(a) => (
          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="Hesap">
              <Bilgiler
                satirlar={[
                  ["Ad soyad", a.ad_soyad ?? "—"],
                  ["Personel no", a.crm_personel_id, true],
                  ["E-posta", a.eposta ?? "—"],
                  ["Ofis", a.ofis ? `${a.ofis.ad}${a.ofis.kod ? ` (${a.ofis.kod})` : ""}` : "Atanmamış"],
                  ["Birim", a.birimler.map((b) => b.ad).join(", ") || "Atanmamış"],
                ]}
              />
            </Card>

            <Card
              title="Bağlantı"
              bilgi={
                <p>
                  “Ofis ağı” etiketi, bilgisayarının bağlı olduğu modemin adresi ofisine kayıtlı ağlardan biriyse çıkar. Ofisine kayıtlı ağ yoksa etiket
                  görünmez.
                </p>
              }
            >
              <Bilgiler
                satirlar={[
                  ["Dış IP adresi", a.baglanti_ip ?? "—", true],
                  [
                    "Son bildirilen ağ",
                    a.ag ? (
                      <span className="inline-flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[13px]">{a.ag.ag_gecidi_mac}</span>
                        {a.ag.ofis_agi === true && <Badge tone="good">Ofis ağı</Badge>}
                        {a.ag.ofis_agi === false && <Badge tone="warning">Ofis dışı ağ</Badge>}
                        <span className="text-xs text-ink-2">{zamanDamgasi(a.ag.zaman)}</span>
                      </span>
                    ) : (
                      <span className="text-ink-2">Son 15 dakikada bilgisayarından bildirim yok</span>
                    ),
                  ],
                ]}
              />
              <p className="border-t border-hairline px-5 py-3 text-xs text-ink-2">
                Dış IP, bu sayfayı açtığın cihazın internete çıktığı adrestir (ev, ofis ya da mobil operatör). Son bildirilen ağ, bilgisayarındaki
                SyncHUB'ın bağlı olduğu modemin MAC adresidir. Bilgisayarının kendi MAC ve yerel IP adresleri tarayıcıdan okunamaz; onları
                bilgisayarda SyncHUB simgesine sağ tıklayıp <strong>Hesabım…</strong> ile görebilirsin.
              </p>
            </Card>

            <Card
              title="Cihazlarım"
              className="lg:col-span-2"
              bilgi={
                <>
                  <p>Devre dışı bırakılan ya da silinen cihaz SyncHUB'a kayıt gönderemez.</p>
                  <p>Son bağlantı, bilgisayardaki SyncHUB'ın sunucuya en son ulaştığı andır; en fazla dakikada bir güncellenir.</p>
                </>
              }
            >
              {a.cihazlar.length === 0 ? (
                <Empty title="Kayıtlı cihaz yok">Bilgisayarına SyncHUB kurulup kaydedildiğinde burada görünür.</Empty>
              ) : (
                <ul className="divide-y divide-hairline">
                  {a.cihazlar.map((c) => (
                    <li key={c.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 text-sm">
                      <span className="flex min-w-0 flex-1 items-center gap-2 font-medium">
                        {c.platform === "macos" ? <Laptop size={15} className="text-ink-2" /> : <Monitor size={15} className="text-ink-2" />}
                        <span className="truncate">{c.cihaz_adi ?? "Adsız cihaz"}</span>
                      </span>
                      <span className="text-ink-2">
                        {PLATFORM[c.platform]} · {SAHIPLIK[c.sahiplik]}
                      </span>
                      <Badge tone={DURUM[c.durum].ton}>{DURUM[c.durum].ad}</Badge>
                      <span className="w-full text-xs text-ink-2 sm:w-auto">
                        {c.son_baglanti ? `Son bağlantı ${zamanDamgasi(c.son_baglanti)}` : "Hiç bağlanmadı"} · kayıt{" "}
                        {zamanDamgasi(c.kayit_zamani)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            {ekypGirisi() ? <EkypGirisi /> : <Sifre gecici={sifreGecici} onChanged={onPasswordChanged} />}
            <Verilerim />
          </div>
        )}
      </Async>
    </>
  );
}

/** Sign-in with the EKYP account: SyncHUB keeps no password; it is changed in EKYP. */
function EkypGirisi() {
  return (
    <Card title="Giriş" className="lg:col-span-2">
      <p className="text-sm text-ink-2">
        SyncHUB'a EKYP hesabınla girersin; burada ayrı bir şifre yok. Şifreni EKYP'de değiştirirsin. EKYP'den çıkınca SyncHUB oturumun da kapanır.
      </p>
    </Card>
  );
}

/** Kişinin kendi şifresi (deneme CRM'inde tutulur; gerçek CRM bağlanınca şifre orada değişir). */
function Sifre({ gecici, onChanged }: { gecici?: boolean; onChanged?: () => void }) {
  const [f, setF] = useState({ mevcut: "", yeni: "", tekrar: "" });
  const a = useAction();
  const uyusmuyor = f.tekrar !== "" && f.yeni !== f.tekrar;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (uyusmuyor) return;
    const ok = await a.run(() => changeMyPassword(f.mevcut, f.yeni), "Şifren değişti. Panelde ve masaüstü uygulamasının girişinde yeni şifreni kullan.");
    if (ok) {
      setF({ mevcut: "", yeni: "", tekrar: "" });
      onChanged?.();
    }
  };
  return (
    <Card
      title="Şifre"
      className="lg:col-span-2"
      bilgi={
        <>
          <p>
            Şifreni unutursan personel kayıtlarını düzenleme yetkisi olan biri sana geçici şifre verebilir; bu işlem denetim kaydına yazılır ve sana bildirim
            gider.
          </p>
          <p>Geçici şifreyle girince kendi şifreni burada belirlersin.</p>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        {gecici && (
          <Notice tone="info">
            <span className="inline-flex items-center gap-1.5">
              <KeyRound size={14} /> Yöneticinin verdiği geçici şifreyle girdin. Kendi şifreni belirle.
            </span>
          </Notice>
        )}
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label={gecici ? "Geçici şifre" : "Mevcut şifre"}>
            <Input required type="password" autoComplete="current-password" value={f.mevcut} onChange={(e) => setF({ ...f, mevcut: e.target.value })} />
          </Field>
          <Field label="Yeni şifre" hint="En az 8 karakter">
            <Input required type="password" minLength={8} maxLength={128} autoComplete="new-password" value={f.yeni} onChange={(e) => setF({ ...f, yeni: e.target.value })} />
          </Field>
          <Field label="Yeni şifre (tekrar)" hint={uyusmuyor ? <span className="text-critical-ink">Şifreler aynı değil</span> : undefined}>
            <Input required type="password" minLength={8} maxLength={128} autoComplete="new-password" value={f.tekrar} onChange={(e) => setF({ ...f, tekrar: e.target.value })} />
          </Field>
        </div>
        <Feedback a={a} />
        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={a.busy || uyusmuyor}>
            {a.busy ? "Kaydediliyor…" : "Şifremi değiştir"}
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** KVKK m.11: SyncHUB'ın kişi hakkında tuttuğu bütün kayıtlar tek dosyada. */
function Verilerim() {
  const [durum, setDurum] = useState<"bos" | "iniyor" | "hata">("bos");
  const [hata, setHata] = useState("");
  const indir = async () => {
    setDurum("iniyor");
    try {
      await download("me/export", "gtts-verilerim.json");
      setDurum("bos");
    } catch (e) {
      setHata(e instanceof Error ? e.message : String(e));
      setDurum("hata");
    }
  };
  return (
    <Card title="Verilerim" className="lg:col-span-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-sm text-ink-2">
          SyncHUB'ın hakkında tuttuğu bütün kayıtlar tek dosyada: olayların, günlük özetlerin, izinlerin, görevlerin,
          cihazların, bildirimlerin ve verini kimin görüntülediği (KVKK madde 11). Başkaları hakkında yaptığın
          işlemler o kişilerin verisi olduğu için dosyada yok. Her indirme kayda geçer.{" "}
          <a href={PRIVACY_NOTICE_URL} target="_blank" rel="noopener" className="font-medium text-accent hover:underline">
            Aydınlatma metni
          </a>
        </p>
        <Button onClick={indir} disabled={durum === "iniyor"}>
          <Download size={15} /> {durum === "iniyor" ? "Hazırlanıyor…" : "Verilerimi indir"}
        </Button>
      </div>
      {durum === "hata" && <p className="mt-2 text-sm text-critical-ink">İndirilemedi: {hata}</p>}
    </Card>
  );
}
