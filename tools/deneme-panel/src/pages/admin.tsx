import type {
  AdminHealthResponse,
  AdminOfficesResponse,
  AdminDevicesResponse,
  EvidenceSealsResponse,
  ManagedEmployeesResponse,
  MyNetworkResponse,
  OfficeNetworkSuggestions,
} from "@gtts/api";
import type { z } from "zod";
import { Building2, CircleCheck, Clock, Laptop, Monitor, OctagonAlert, PauseCircle, Pencil, PlayCircle, Plus, Save, Settings2, Trash2, TriangleAlert } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { send, useApi } from "../api";
import { Feedback, useAction } from "../components/action";
import {
  Async,
  Avatar,
  Badge,
  Bilgi,
  Button,
  Card,
  Drawer,
  Empty,
  Field,
  FieldGroup,
  Input,
  Meter,
  Notice,
  PageHeader,
  RefreshButton,
  Segmented,
  Select,
  Stat,
  Table,
  Td,
} from "../components/ui";
import { goreli, sure, zamanDamgasi } from "../format";

type Devices = z.infer<typeof AdminDevicesResponse>;
type Offices = z.infer<typeof AdminOfficesResponse>;
type Health = z.infer<typeof AdminHealthResponse>;
type Seals = z.infer<typeof EvidenceSealsResponse>;

const PLATFORM = { windows: "Windows", linux: "Linux", macos: "macOS" } as const;

type Device = Devices["cihazlar"][number];
type DeviceFilter = "ETKIN" | "DEVRE_DISI" | "SILINDI" | "HEPSI";

const DURUM = {
  ETKIN: { ad: "Etkin", tone: "good", icon: <CircleCheck size={12} /> },
  DEVRE_DISI: { ad: "Devre dışı", tone: "warning", icon: <PauseCircle size={12} /> },
  SILINDI: { ad: "Silindi", tone: "critical", icon: <Trash2 size={12} /> },
} as const;

/** Devre dışı bırakma / silme komutu cihaza ulaştı mı (ajan bir sonraki bağlantısında öğrenir). */
function CommandState({ c }: { c: Device }) {
  if (c.durum === "ETKIN") return null;
  return c.komut_iletildi ? (
    <div className="text-xs text-ink-2">
      {c.durum === "SILINDI" ? "Cihazdaki kimlik silindi" : "Cihaza iletildi"} · {goreli(c.komut_iletildi)}
    </div>
  ) : (
    <div className="flex items-center gap-1 text-xs text-ink-2">
      <Clock size={11} /> Cihazın bağlanması bekleniyor
    </div>
  );
}

/** "0.1.40" < "0.1.42": sayısal, parça parça. */
function surumKucuk(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0);
  }
  return false;
}

/** Ajan sürümü; Windows'ta depodaki sürümden eskiyse "güncellenecek" (ajan açılışta ve günde 3 kez bakar, kendini günceller). */
function AjanSurumu({ c, son }: { c: Device; son: string | null }) {
  if (!c.ajan_surumu) return <span className="text-ink-2">—</span>;
  const eski = son !== null && surumKucuk(c.ajan_surumu, son);
  return (
    <div className="space-y-0.5">
      <div className="font-mono text-[13px]">{c.ajan_surumu}</div>
      {eski && c.durum === "ETKIN" && (
        <div className="text-xs text-warning-ink" title={`Depodaki sürüm ${son}; ajan açılışta ve günde 3 kez yeni sürüme bakar, çalışan bilgisayar başında değilken kendini günceller (en fazla 2 gün bekler).`}>
          {son} sürümüne güncellenecek
        </div>
      )}
    </div>
  );
}

export function DevicesPage() {
  const state = useApi<Devices>("admin/devices");
  const [filtre, setFiltre] = useState<DeviceFilter>("ETKIN");
  const [secili, setSecili] = useState<string | null>(null);
  const cihazlar = state.data?.cihazlar ?? [];
  const sayi = (d: Device["durum"]) => cihazlar.filter((c) => c.durum === d).length;
  const gorunen = cihazlar.filter((c) => filtre === "HEPSI" || c.durum === filtre);
  const acik = cihazlar.find((c) => c.id === secili) ?? null;
  return (
    <>
      <PageHeader
        title="Cihazlar"
        description="Kayıtlı ajanlar. Cihazı uzaktan devre dışı bırakabilir ya da silebilirsiniz: sertifikası hemen geçersiz olur, cihazdaki uygulama bir sonraki bağlantısında (birkaç dakika içinde) kapanır."
        bilgi={
          <>
            <p>
              Bilgisayar, çalışan ajanı kurup kendi hesabıyla giriş yapınca kaydolur ve o kişiye bağlanır. Şirket ya da kişisel cihaz olduğunu çalışan
              masaüstündeki Hesabım penceresinden değiştirebilir; değişiklik denetim kaydına yazılır.
            </p>
            <p>
              Devre dışı bırakma ve silme de gerekçesiyle denetim kaydına yazılır. Kayıtlı bilgisayarı olan kişi serbest uzmana ya da pazarlamacıya
              çevrilmeden önce cihazı buradan silinmelidir.
            </p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(d) => (
          <Card>
            {d.cihazlar.length === 0 ? (
              <Empty title="Kayıtlı cihaz yok">Ajan kurulup kayıt olunca burada görünür.</Empty>
            ) : (
              <div className="space-y-4">
                <Segmented
                  value={filtre}
                  onChange={setFiltre}
                  options={[
                    { value: "ETKIN", label: `Etkin (${sayi("ETKIN")})` },
                    { value: "DEVRE_DISI", label: `Devre dışı (${sayi("DEVRE_DISI")})` },
                    { value: "SILINDI", label: `Silinen (${sayi("SILINDI")})` },
                    { value: "HEPSI", label: "Tümü" },
                  ]}
                />
                {gorunen.length === 0 ? (
                  <Empty title="Bu durumda cihaz yok" />
                ) : (
                  <Table
                    head={[
                      "Cihaz",
                      "Sahibi",
                      "Ofis",
                      "Son bağlantı",
                      <span className="inline-flex items-center gap-1">
                        Ajan sürümü{" "}
                        <Bilgi etiket="Ajan sürümü hakkında bilgi">
                          Windows'ta ajan yeni sürüme açılışta ve günde üç kez bakar; çalışan bilgisayar başında değilken kendiliğinden kurar, en fazla 2 gün
                          erteler. O zamana kadar satırda “güncellenecek” yazar. Linux'ta güncelleme paket deposundan gelir.
                        </Bilgi>
                      </span>,
                      <span className="inline-flex items-center gap-1">
                        Durum{" "}
                        <Bilgi etiket="Cihaz durumu hakkında bilgi">
                          <p>
                            Etkin: cihaz kayıt gönderebilir. Devre dışı: kayıt durur, yeniden etkinleştirilebilir. Silindi: geri getirilemez; geçmiş kayıtlar
                            kalır.
                          </p>
                          <p>
                            Altındaki satır komutun cihaza ulaşıp ulaşmadığını gösterir. “Cihazın bağlanması bekleniyor” yazıyorsa bilgisayar komuttan beri
                            sunucuya bağlanmadı.
                          </p>
                        </Bilgi>
                      </span>,
                      "",
                    ]}
                  >
                    {gorunen.map((c) => {
                      const ad = c.sahip.ad_soyad ?? c.sahip.crm_personel_id;
                      const durum = DURUM[c.durum];
                      return (
                        <tr key={c.id}>
                          <Td>
                            <div className="flex items-center gap-2.5">
                              <div className="grid h-8 w-8 place-items-center rounded-lg bg-ink/5 text-ink-2">
                                {c.platform === "windows" ? <Monitor size={15} /> : <Laptop size={15} />}
                              </div>
                              <div>
                                <div className="font-medium">{c.cihaz_adi ?? "—"}</div>
                                <div className="text-xs text-ink-2">
                                  {PLATFORM[c.platform]} · {c.sahiplik === "SIRKET" ? "Şirket" : "Kişisel"}
                                </div>
                              </div>
                            </div>
                          </Td>
                          <Td>
                            <div className="flex items-center gap-2 whitespace-nowrap">
                              <Avatar name={ad} size={26} />
                              {ad}
                            </div>
                          </Td>
                          <Td>{c.ofis_kodu ?? "—"}</Td>
                          <Td className="whitespace-nowrap text-ink-2">{c.son_baglanti ? goreli(c.son_baglanti) : "—"}</Td>
                          <Td className="whitespace-nowrap">
                            <AjanSurumu c={c} son={c.platform === "windows" ? d.son_windows_surumu : null} />
                          </Td>
                          <Td>
                            <div className="space-y-0.5">
                              <Badge tone={durum.tone} icon={durum.icon}>
                                {durum.ad}
                              </Badge>
                              <CommandState c={c} />
                            </div>
                          </Td>
                          <Td className="text-right">
                            <Button variant="ghost" onClick={() => setSecili(c.id)}>
                              <Settings2 size={14} /> Yönet
                            </Button>
                          </Td>
                        </tr>
                      );
                    })}
                  </Table>
                )}
              </div>
            )}
          </Card>
        )}
      </Async>
      <Drawer
        open={!!acik}
        onClose={() => setSecili(null)}
        title={acik ? (acik.cihaz_adi ?? "Cihaz") : ""}
        subtitle={acik ? `${PLATFORM[acik.platform]} · ${acik.sahip.ad_soyad ?? acik.sahip.crm_personel_id}` : undefined}
      >
        {acik && <DeviceManage key={acik.id} c={acik} onChanged={state.reload} />}
      </Drawer>
    </>
  );
}

function DeviceManage({ c, onChanged }: { c: Device; onChanged: () => void }) {
  const a = useAction();
  const [gerekce, setGerekce] = useState("");
  const [silOnay, setSilOnay] = useState(false);
  const [mod, setMod] = useState<"devre" | "sil" | null>(null);
  const yol = `admin/devices/${c.id}`;
  const gerekceGecerli = gerekce.trim().length >= 3;
  const yap = async (fn: () => Promise<unknown>, ok: string) => {
    if (await a.run(fn, ok)) {
      setMod(null);
      setGerekce("");
      setSilOnay(false);
      onChanged();
    }
  };
  const satir = (k: string, v: ReactNode) => (
    <div className="flex justify-between gap-4 py-1.5 text-sm">
      <dt className="text-ink-2">{k}</dt>
      <dd className="text-right">{v}</dd>
    </div>
  );
  return (
    <div className="space-y-5">
      <dl className="divide-y divide-hairline">
        {satir("Durum", <Badge tone={DURUM[c.durum].tone} icon={DURUM[c.durum].icon}>{DURUM[c.durum].ad}</Badge>)}
        {satir("Sahiplik", c.sahiplik === "SIRKET" ? "Şirket cihazı" : "Kişisel cihaz")}
        {satir("Ofis", c.ofis_kodu ?? "—")}
        {satir("Kayıt", zamanDamgasi(c.kayit_zamani))}
        {satir("Sertifika bitişi", zamanDamgasi(c.sertifika_bitis))}
        {satir("Son bağlantı", c.son_baglanti ? zamanDamgasi(c.son_baglanti) : "—")}
        {c.durum !== "ETKIN" && satir("Devre dışı", `${zamanDamgasi(c.devre_disi_zamani)}${c.devre_disi_gerekce ? ` · ${c.devre_disi_gerekce}` : ""}`)}
        {c.durum === "SILINDI" && satir("Silindi", `${zamanDamgasi(c.silinme_zamani)}${c.silinme_gerekce ? ` · ${c.silinme_gerekce}` : ""}`)}
        {c.durum !== "ETKIN" && satir("Komut", c.komut_iletildi ? `Cihaza iletildi · ${zamanDamgasi(c.komut_iletildi)}` : "Cihazın bağlanması bekleniyor")}
      </dl>

      <Feedback a={a} />

      {c.durum === "SILINDI" ? (
        <Notice tone="info">
          Silinen cihaz geri getirilemez. Geçmiş kayıtlar sunucuda saklama süresi boyunca kalır. Bilgisayar yeniden kaydedilirse
          yeni bir cihaz olarak görünür.
        </Notice>
      ) : (
        <div className="space-y-3">
          {c.durum === "ETKIN" && mod !== "devre" && (
            <ActionRow
              title="Devre dışı bırak"
              text="Kayıt durur; çalışanın bilgisayarındaki SyncHUB tepsisi ve pencereleri kapanır. İstediğiniz zaman yeniden etkinleştirebilirsiniz."
              button={<Button onClick={() => (a.clear(), setMod("devre"))}><PauseCircle size={14} /> Devre dışı bırak</Button>}
            />
          )}
          {c.durum === "DEVRE_DISI" && (
            <ActionRow
              title="Yeniden etkinleştir"
              text="Ajan en geç 5 dakika içinde fark eder ve kayda devam eder. Windows'ta tepsi kendiliğinden açılır; Linux'ta bir sonraki oturum açılışında."
              button={
                <Button variant="primary" disabled={a.busy} onClick={() => yap(() => send("POST", `${yol}/enable`), "Cihaz yeniden etkinleştirildi")}>
                  <PlayCircle size={14} /> Etkinleştir
                </Button>
              }
            />
          )}
          {mod === "devre" && (
            <form
              className="space-y-3 rounded-lg border border-hairline p-4"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                if (gerekceGecerli) void yap(() => send("POST", `${yol}/disable`, { gerekce: gerekce.trim() }), "Cihaz devre dışı bırakıldı");
              }}
            >
              <Field label="Gerekçe" hint="Denetim kaydına yazılır (en az 3 karakter).">
                <Input autoFocus maxLength={300} value={gerekce} placeholder="ör. Bilgisayar kayboldu" onChange={(e) => setGerekce(e.target.value)} />
              </Field>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setMod(null)}>Vazgeç</Button>
                <Button type="submit" variant="primary" disabled={!gerekceGecerli || a.busy}>Devre dışı bırak</Button>
              </div>
            </form>
          )}
          {mod !== "sil" ? (
            <ActionRow
              title="Cihazı sil"
              text="Geri alınamaz. Cihazın bilgisayarındaki SyncHUB kimliği (anahtar, oturum, gönderilmemiş kayıtlar) silinir ve uygulama kapanır. Sunucudaki geçmiş kayıtlar silinmez."
              button={<Button variant="danger" onClick={() => (a.clear(), setMod("sil"))}><Trash2 size={14} /> Sil</Button>}
            />
          ) : (
            <form
              className="space-y-3 rounded-lg border border-critical/40 p-4"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                if (gerekceGecerli && silOnay) void yap(() => send("POST", `${yol}/delete`, { gerekce: gerekce.trim() }), "Cihaz silindi");
              }}
            >
              <Field label="Gerekçe" hint="Denetim kaydına yazılır (en az 3 karakter).">
                <Input autoFocus maxLength={300} value={gerekce} placeholder="ör. Çalışan ayrıldı, bilgisayar iade edildi" onChange={(e) => setGerekce(e.target.value)} />
              </Field>
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-0.5" checked={silOnay} onChange={(e) => setSilOnay(e.target.checked)} />
                <span>
                  <b>{c.cihaz_adi ?? "Bu cihaz"}</b> kalıcı olarak silinsin; bu işlem geri alınamaz.
                </span>
              </label>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setMod(null)}>Vazgeç</Button>
                <Button type="submit" variant="danger" disabled={!gerekceGecerli || !silOnay || a.busy}>Kalıcı olarak sil</Button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

function ActionRow({ title, text, button }: { title: string; text: string; button: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-lg border border-hairline p-4">
      <div className="min-w-0">
        <div className="text-sm font-medium">{title}</div>
        <p className="mt-0.5 text-xs text-ink-2">{text}</p>
      </div>
      <div className="shrink-0">{button}</div>
    </div>
  );
}

type Office = Offices["ofisler"][number];
type Employees = z.infer<typeof ManagedEmployeesResponse>;

const MAC = /^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$/i;

type Suggestions = z.infer<typeof OfficeNetworkSuggestions>;
type MyNetwork = z.infer<typeof MyNetworkResponse>;

/**
 * Ağ geçidini elle bulmak yerine: yöneticinin bilgisayarının şu anki ağı (ofisteyken) ve ofisin en az 3
 * çalışanının ortak bağlandığı ağlar. Ajan her gönderimde ağ geçidi adresini bildirir.
 */
function NetworkHelper({ kod, mevcut, onAdd }: { kod: string | null; mevcut: string[]; onAdd: (mac: string) => void }) {
  const sug = useApi<Suggestions>(kod ? `admin/offices/${encodeURIComponent(kod)}/network-suggestions` : null);
  const mine = useApi<MyNetwork>(kod ? null : "admin/my-network");
  const benim = (kod ? sug.data?.benim : mine.data?.benim) ?? null;
  const yeni = (m: string) => !mevcut.some((x) => x.toLowerCase().replaceAll("-", ":") === m);
  const oneriler = (sug.data?.oneriler ?? []).filter((o) => yeni(o.mac));
  const satir = (mac: string, aciklama: string) => (
    <li key={mac} className="flex items-center justify-between gap-3 rounded-lg border border-hairline px-3 py-2">
      <div className="min-w-0">
        <div className="font-mono text-sm">{mac}</div>
        <div className="text-xs text-ink-2">{aciklama}</div>
      </div>
      <Button onClick={() => onAdd(mac)}>
        <Plus size={14} /> Ekle
      </Button>
    </li>
  );
  return (
    <div className="space-y-2 rounded-lg bg-ink/[0.03] p-3">
      <div className="text-sm font-medium">Ağ adresini bulmanın kolay yolu</div>
      <ul className="space-y-2">
        {benim && yeni(benim.mac)
          ? satir(benim.mac, `Şu an bağlı olduğunuz ağ (bilgisayarınızdaki SyncHUB ajanı ${goreli(benim.zaman)} bildirdi). Ofisteyseniz ekleyin.`)
          : null}
        {oneriler.map((o) => satir(o.mac, `${o.kisi_sayisi} çalışan ${o.gun_sayisi} gün bu ağa bağlandı · son ${o.son_gun}`))}
      </ul>
      {!(benim && yeni(benim.mac)) && oneriler.length === 0 && (
        <p className="text-xs text-ink-2">
          Öneri yok. Ofis ağındayken bu bilgisayarda SyncHUB ajanı çalışıyorsa "şu an bağlı olduğunuz ağ" burada çıkar (birkaç dakika
          sürebilir). {kod ? `Ayrıca ofisin en az ${sug.data?.esik ?? 3} çalışanının son 30 günde ortak bağlandığı ağlar önerilir.` : "Ofis kaydedildikten sonra çalışanların ortak bağlandığı ağlar da önerilir."}
        </p>
      )}
    </div>
  );
}

/** Ofis ekleme ve düzenleme (PUT /admin/offices/:kod; kod eklendikten sonra değişmez). */
function OfficeForm({ ofis, onDone }: { ofis: Office | null; onDone: () => void }) {
  const people = useApi<Employees>("manage/employees");
  const [f, setF] = useState({
    kod: ofis?.kod ?? "",
    ad: ofis?.ad ?? "",
    tur: ofis?.tur ?? ("OFIS" as Office["tur"]),
    saat_dilimi: ofis?.saat_dilimi ?? "Europe/Istanbul",
    ogle: !!ofis?.ogle_baslangic || !ofis,
    ogle_baslangic: ofis?.ogle_baslangic ?? "12:30",
    ogle_bitis: ofis?.ogle_bitis ?? "13:30",
    maclar: (ofis?.ag_gecidi_maclari ?? []).join("\n"),
    mudur: ofis?.mudur_crm_personel_id ?? "",
  });
  const a = useAction();
  const maclar = f.maclar.split(/[\s,;]+/).map((m) => m.trim()).filter(Boolean);
  const hataliMac = maclar.find((m) => !MAC.test(m));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (hataliMac) return;
    const body = {
      ad: f.ad.trim(),
      tur: f.tur,
      saat_dilimi: f.saat_dilimi.trim(),
      ogle_baslangic: f.ogle ? f.ogle_baslangic : null,
      ogle_bitis: f.ogle ? f.ogle_bitis : null,
      ag_gecidi_maclari: maclar.map((m) => m.replaceAll("-", ":").toLowerCase()),
      mudur_crm_personel_id: f.mudur || null,
    };
    const ok = await a.run(() => send("PUT", `admin/offices/${encodeURIComponent(f.kod.trim())}`, body), ofis ? "Ofis kaydedildi" : "Ofis eklendi");
    if (ok) setTimeout(onDone, 800);
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="grid grid-cols-[1fr_2fr] gap-3">
        <Field label="Kod" hint={ofis ? "Kod değişmez." : "Personel kartında bu kodla seçilir (ör. IST)."}>
          <Input required maxLength={50} disabled={!!ofis} value={f.kod} onChange={(e) => setF({ ...f, kod: e.target.value.toUpperCase() })} />
        </Field>
        <Field label="Ad">
          <Input required maxLength={200} value={f.ad} placeholder="İstanbul ofisi" onChange={(e) => setF({ ...f, ad: e.target.value })} />
        </Field>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <FieldGroup label="Tür">
          <Segmented
            value={f.tur}
            onChange={(v) => setF({ ...f, tur: v })}
            options={[
              { value: "OFIS", label: "Ofis" },
              { value: "YURT_DISI", label: "Yurt dışı" },
            ]}
          />
        </FieldGroup>
        <Field label="Saat dilimi" hint="IANA adı, ör. Europe/Istanbul, America/New_York.">
          <Input required maxLength={100} value={f.saat_dilimi} onChange={(e) => setF({ ...f, saat_dilimi: e.target.value })} />
        </Field>
      </div>
      <FieldGroup label="Öğle arası" hint="Bu saatlerdeki boşta kalma kendiliğinden mola sayılır.">
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={f.ogle} onChange={(e) => setF({ ...f, ogle: e.target.checked })} /> Ofisin öğle arası var
          </label>
          {f.ogle && (
            <div className="grid grid-cols-2 gap-3">
              <Input type="time" aria-label="Öğle arası başlangıcı" required value={f.ogle_baslangic} onChange={(e) => setF({ ...f, ogle_baslangic: e.target.value })} />
              <Input type="time" aria-label="Öğle arası bitişi" required value={f.ogle_bitis} onChange={(e) => setF({ ...f, ogle_bitis: e.target.value })} />
            </div>
          )}
        </div>
      </FieldGroup>
      <NetworkHelper
        kod={ofis?.kod ?? null}
        mevcut={maclar}
        onAdd={(mac) => setF((x) => ({ ...x, maclar: [...x.maclar.split(/[\s,;]+/).filter(Boolean), mac].join("\n") }))}
      />
      <Field
        label="Ağ geçidi MAC adresleri"
        hint={
          hataliMac ? (
            <span className="text-critical-ink">Geçersiz adres: {hataliMac}</span>
          ) : (
            <>
              Her satıra bir tane; bilgisayar bu ağdayken ofiste sayılır. Boş bırakılırsa ofis dışı ağ uyarısı üretilmez. Elle bulmak için
              ofisteki bir bilgisayarda — Windows: <code>arp -a</code> çıktısında ağ geçidi IP'sinin satırı; Linux:{" "}
              <code>ip neigh show $(ip route show default | cut -d" " -f3)</code>
            </>
          )
        }
      >
        <textarea
          rows={3}
          value={f.maclar}
          placeholder="aa:bb:cc:dd:ee:ff"
          onChange={(e) => setF({ ...f, maclar: e.target.value })}
          className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 font-mono text-base outline-none focus:border-accent sm:text-sm"
        />
      </Field>
      <Field
        label="Ofis müdürü (isteğe bağlı)"
        hint={people.error ? "Personel listesini görme yetkin yok: müdürün CRM personel numarasını yaz; boş bırakırsan müdür olmaz." : "Ofisteki herkesin geliş ve çıkışını görür."}
      >
        {people.error ? (
          <Input maxLength={100} placeholder="Ör. P-0042" value={f.mudur} onChange={(e) => setF({ ...f, mudur: e.target.value.trim() })} />
        ) : (
          <Select
            value={f.mudur}
            onChange={(v) => setF({ ...f, mudur: v })}
            placeholder={people.data ? "Yok" : "Yükleniyor…"}
            disabled={!people.data}
            options={[
              ...(people.data?.personel ?? []).map((k) => ({ value: k.crm_personel_id, label: k.ad_soyad ?? k.crm_personel_id })),
              ...(f.mudur && people.data && !people.data.personel.some((k) => k.crm_personel_id === f.mudur) ? [{ value: f.mudur, label: f.mudur }] : []),
            ]}
          />
        )}
      </Field>
      <Feedback a={a} />
      <Button type="submit" variant="primary" disabled={a.busy || !!a.done || !!hataliMac}>
        <Save size={15} /> {ofis ? "Kaydet" : "Ofisi ekle"}
      </Button>
    </form>
  );
}

export function OfficesPage() {
  const state = useApi<Offices>("admin/offices");
  const [duzenle, setDuzenle] = useState<Office | "yeni" | null>(null);
  const kapat = () => {
    setDuzenle(null);
    state.reload();
  };
  return (
    <>
      <PageHeader
        title="Ofisler"
        description="Personel kartındaki ofis kodu buradaki kodla eşlenir. Ağ geçidi adresleri ofis doğrulamasında kullanılır."
        bilgi={
          <>
            <p>
              Çalışanın bilgisayarı ofisin ağ geçitlerinden birine bağlıyken ofis ağında sayılır. Başka bir ağdan olay gelirse ve o gün saha günü
              değilse kişinin yöneticisine “Farklı ağ” uyarısı gider; ağ geçidi girilmemiş ofiste bu denetim yapılmaz.
            </p>
            <p>“Ofisten olay gelmiyor” alarmı yalnızca Ofis türünde çalışır; Yurt dışı çalışma yerleri izlenmez.</p>
          </>
        }
      >
        <Button variant="primary" onClick={() => setDuzenle("yeni")}>
          <Plus size={15} /> Ofis ekle
        </Button>
      </PageHeader>
      <Drawer
        open={duzenle !== null}
        onClose={() => setDuzenle(null)}
        title={duzenle === "yeni" ? "Yeni ofis" : duzenle ? duzenle.ad : ""}
        subtitle={duzenle && duzenle !== "yeni" ? duzenle.kod : undefined}
      >
        {duzenle !== null && <OfficeForm key={duzenle === "yeni" ? "yeni" : duzenle.kod} ofis={duzenle === "yeni" ? null : duzenle} onDone={kapat} />}
      </Drawer>
      <Async state={state}>
        {(o) =>
          o.ofisler.length === 0 ? (
            <Card>
              <Empty title="Ofis yok" />
            </Card>
          ) : (
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {o.ofisler.map((f) => (
                <Card key={f.kod}>
                  <div className="flex items-start gap-3">
                    <div className="grid h-10 w-10 place-items-center rounded-lg bg-accent/12 text-accent">
                      <Building2 size={18} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">{f.ad}</div>
                      <div className="text-xs text-ink-2">
                        {f.kod} · {f.tur === "OFIS" ? "Ofis" : "Yurt dışı"} · {f.saat_dilimi}
                      </div>
                    </div>
                    <button
                      aria-label={`${f.ad} ofisini düzenle`}
                      onClick={() => setDuzenle(f)}
                      className="grid h-8 w-8 place-items-center rounded-lg text-ink-2 hover:bg-ink/5 hover:text-ink"
                    >
                      <Pencil size={15} />
                    </button>
                  </div>
                  <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
                    <dt className="text-ink-2">Öğle arası</dt>
                    <dd>{f.ogle_baslangic ? `${f.ogle_baslangic} – ${f.ogle_bitis}` : "—"}</dd>
                    <dt className="text-ink-2">Ağ geçitleri</dt>
                    <dd className="font-mono text-xs leading-5">
                      {f.ag_gecidi_maclari.length ? f.ag_gecidi_maclari.join(", ") : <span className="font-sans text-warning-ink">Tanımlı değil: ofis doğrulaması yapılamaz</span>}
                    </dd>
                  </dl>
                </Card>
              ))}
            </div>
          )
        }
      </Async>
    </>
  );
}

const HAZIRLIK_ADI: Record<Health["hazirlik"][number]["kod"], string> = {
  ALARM_EPOSTA: "Alarm e-postası",
  VIRUS_TARAMASI: "Virüs taraması",
  YEDEK: "Günlük yedek",
  OFIS_AGI: "Ofis ağ adresleri",
  CIHAZSIZ_CALISAN: "Bilgisayarı kayıtlı olmayan çalışanlar",
  TATIL_TAKVIMI: "Tatil takvimi",
};

/** Kurulum hazırlık listesi: eksikler ve uyarılar açık, tamamlananlar tek satırda. */
function Hazirlik({ maddeler }: { maddeler: Health["hazirlik"] }) {
  const eksik = maddeler.filter((m) => m.durum !== "TAMAM");
  const tamam = maddeler.filter((m) => m.durum === "TAMAM");
  return (
    <Card
      title={`Kurulum durumu · ${eksik.length ? `${eksik.length} eksik` : "tamam"}`}
      bilgi="Arıza değil, tamamlanmamış ayar ve kayıtların listesidir; alarm açmaz, e-posta göndermez. Kırmızı maddeler eksik, sarılar uyarıdır. Eksik giderilince madde, sayfa yenilenince “tamam”a geçer."
    >
      <ul className="space-y-3">
        {eksik.map((m) => (
          <li key={m.kod} className={`flex items-start gap-3 rounded-lg p-3 ${m.durum === "EKSIK" ? "bg-critical/8" : "bg-warning/10"}`}>
            {m.durum === "EKSIK" ? (
              <OctagonAlert size={16} className="mt-0.5 shrink-0 text-critical-ink" />
            ) : (
              <TriangleAlert size={16} className="mt-0.5 shrink-0 text-warning-ink" />
            )}
            <div className="min-w-0 flex-1 text-sm">
              <div className="font-medium">{HAZIRLIK_ADI[m.kod]}</div>
              <div className="mt-0.5 text-ink-2">{m.mesaj}</div>
              {m.hedefler.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {m.hedefler.map((h) => (
                    <Badge key={h.ad} tone="neutral">
                      {h.ad}
                      {h.sayi !== null && ` · ${h.sayi} kişi`}
                    </Badge>
                  ))}
                </div>
              )}
            </div>
          </li>
        ))}
      </ul>
      {tamam.length > 0 && (
        <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-good-ink ${eksik.length ? "mt-3" : ""}`}>
          {tamam.map((m) => (
            <span key={m.kod} className="inline-flex items-center gap-1.5" title={m.mesaj}>
              <CircleCheck size={14} /> {HAZIRLIK_ADI[m.kod]}
            </span>
          ))}
        </div>
      )}
    </Card>
  );
}

const ALARM = {
  OFIS_SESSIZ: "Ofisten olay gelmiyor",
  DEPO_DOLULUK: "Ek deposu doluyor",
  YEDEK: "Günlük yedek alınamadı",
  VIRUS_TARAYICI: "Virüs tarayıcısı yanıt vermiyor",
} as const;

const AYRINTI: Record<string, string> = {
  son_olay: "son olay",
  beklenen_calisan: "beklenen çalışan",
  oran: "doluluk",
  son_yanit: "son yanıt",
};

function ayrintiDegeri(v: string | number | null): string {
  if (v === null) return "yok";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return zamanDamgasi(v);
  return String(v);
}

const GIB = 2 ** 30;

const FARK = { DEGISMIS: "değişmiş", EKSIK: "silinmiş", FAZLA: "sonradan eklenmiş", IMHA: "imha edilmiş" } as const;
const TUR = { olay: "ajan olayı", denetim: "denetim kaydı", ek: "ek" } as const;

/**
 * Son 30 günün mühürleri yeniden doğrulanır: kayıtlar mühürlendiği gibi mi, zincir ve zaman damgası geçerli mi.
 * Kişi verisi yoktur; ayrıntı sunucudaki evidence-verify aracıyla görülür.
 */
function KayitMuhurleri() {
  const bugun = new Date().toISOString().slice(0, 10);
  const once = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
  const state = useApi<Seals>(`admin/evidence-seals?from=${once}&to=${bugun}&dogrula=true`);
  return (
    <Async state={state}>
      {(s) => {
        const sorunlu = s.muhurler.filter((m) => m.dogrulama && !m.dogrulama.tamam);
        const damgasiz = s.muhurler.filter((m) => !m.damga_zamani).length;
        const son = s.muhurler.at(-1);
        return (
          <Card
            title={`Kayıt mühürleri (son 30 gün) · ${sorunlu.length ? `${sorunlu.length} günde sorun` : s.muhurler.length ? "tamam" : "henüz yok"}`}
            bilgi={
              <>
                <p>Bu kart her açılışta son 30 günün mühürlerini bugünkü kayıtlarla yeniden karşılaştırır; gün, kapandıktan sonra mühürlenir.</p>
                <p>
                  Zaman damgası, mühürün o tarihte var olduğunu bağımsız bir sağlayıcının onaylamasıdır. Damgası alınamayan günler için damga sonradan yeniden
                  istenir.
                </p>
              </>
            }
          >
            <p className="text-sm text-ink-2">
              Her gün o günün ajan olayları, denetim kaydı ve ekleri özetlenip bir önceki güne zincirlenir. Bir kayıt sonradan
              değiştirilir ya da silinirse o günün mühürü tutmaz.
            </p>
            {!s.tsa && (
              <div className="mt-3">
                <Notice tone="info">
                  Zaman damgası sunucusu tanımlı değil (TSA_URL): mühürler bağımsız bir tarafça tarihlenmiyor. Kamu SM gibi yetkili bir
                  sağlayıcının adresi verilince geçmiş mühürler de damgalanır.
                </Notice>
              </div>
            )}
            <dl className="mt-3 grid grid-cols-[1fr_auto] gap-y-1.5 text-sm">
              <dt className="text-ink-2">Mühürlenen gün</dt>
              <dd className="text-right tabular">{s.muhurler.length}</dd>
              <dt className="text-ink-2">Son mühür</dt>
              <dd className="text-right">{son ? `${son.gun} · ${son.olay_sayisi.toLocaleString("tr-TR")} olay` : "yok"}</dd>
              <dt className="text-ink-2">Zaman damgasız</dt>
              <dd className="text-right tabular">{damgasiz}</dd>
            </dl>
            {sorunlu.length > 0 && (
              <ul className="mt-3 space-y-2">
                {sorunlu.map((m) => (
                  <li key={m.gun} className="flex items-start gap-3 rounded-lg bg-critical/8 p-3 text-sm">
                    <TriangleAlert size={16} className="mt-0.5 text-critical-ink" />
                    <div>
                      <div className="font-medium">{m.gun}</div>
                      <div className="mt-0.5 text-xs text-ink-2">
                        {[
                          !m.dogrulama!.zincir && "zincir kopuk",
                          !m.dogrulama!.kok_tutarli && "mühür içeriği tutmuyor",
                          m.dogrulama!.damga === "GECERSIZ" && `zaman damgası geçersiz${m.dogrulama!.damga_hatasi ? ` (${m.dogrulama!.damga_hatasi})` : ""}`,
                          ...m.dogrulama!.farklar.filter((f) => f.durum !== "IMHA").map((f) => `${f.sayi} ${TUR[f.tur]} ${FARK[f.durum]}`),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        );
      }}
    </Async>
  );
}

export function HealthPage() {
  const state = useApi<Health>("admin/health");
  return (
    <>
      <PageHeader
        title="Sistem sağlığı"
        description="Alarmlar, API hata oranı, ajan kesintileri, hesaplama kuyruğu, yedek ve depo. Kişi verisi içermez."
        bilgi={
          <>
            <p>Değerler sayfa açıldığında ölçülür; sayfa kendiliğinden yenilenmez, güncel durum için yenile düğmesine bas.</p>
            <p>Alarmlar ise sunucuda dakikada bir denetlenir. Alarm açılınca ve kapanınca, e-posta ayarlıysa alarm adreslerine bildirim gider.</p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(h) => {
          const yedekYasi = h.yedek.son_basarili ? (Date.now() - new Date(h.yedek.son_basarili).getTime()) / 3_600_000 : null;
          return (
            <div className="space-y-6">
              <Card
                title={`Açık alarmlar · ${h.alarmlar.acik.length}`}
                bilgi={
                  <>
                    <p>Ofisten olay gelmiyor: mesai içinde, çalışması beklenen biri varken bir ofisten 15 dakika hiç ajan olayı gelmedi.</p>
                    <p>Ek deposu doluyor: kullanım ayrılan alanın %80'ini geçti; %75'in altına inince kapanır.</p>
                    <p>Günlük yedek: son başarılı yedek 26 saatten eski ya da son deneme hatalı.</p>
                    <p>Virüs tarayıcısı: 5 dakikadır yanıt yok; tarayıcı yanıt vermedikçe ek dosya yüklenemez.</p>
                    <p>Durum düzelince alarm kendiliğinden kapanır.</p>
                  </>
                }
              >
                {h.alarmlar.acik.length === 0 ? (
                  <div className="flex items-center gap-2 text-sm text-good-ink">
                    <CircleCheck size={16} /> Açık alarm yok
                  </div>
                ) : (
                  <ul className="space-y-3">
                    {h.alarmlar.acik.map((a) => (
                      <li key={a.id} className="flex items-start gap-3 rounded-lg bg-critical/8 p-3">
                        <TriangleAlert size={16} className="mt-0.5 text-critical-ink" />
                        <div className="flex-1 text-sm">
                          <div className="font-medium">
                            {ALARM[a.tur]} · {a.hedef}
                          </div>
                          <div className="mt-0.5 text-xs text-ink-2">
                            {goreli(a.baslangic)} başladı
                            {Object.entries(a.ayrinti)
                              .map(([k, v]) => ` · ${AYRINTI[k] ?? k.replaceAll("_", " ")}: ${ayrintiDegeri(v)}`)
                              .join("")}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
              <Hazirlik maddeler={h.hazirlik} />
              <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
                <a href="#/hatalar" className="contents" title="Sistem → Hatalar">
                  <Stat
                    label="Hatalar (24 sa)"
                    value={h.hatalar.son_24_saat.toLocaleString("tr-TR")}
                    hint={`${h.hatalar.acik_grup} açık grup${h.hatalar.cokme_24_saat > 0 ? ` · ${h.hatalar.cokme_24_saat} çökme` : ""}`}
                    tone={h.hatalar.cokme_24_saat > 0 ? "critical" : h.hatalar.acik_grup > 0 ? "warning" : undefined}
                  />
                </a>
                <Stat
                  label="API hata oranı (60 dk)"
                  value={h.api.hata_orani === null ? "—" : `%${(h.api.hata_orani * 100).toLocaleString("tr-TR", { maximumFractionDigits: 2 })}`}
                  hint={`${h.api.istek} istek · ${h.api.sunucu_hatasi} sunucu hatası`}
                  tone={h.api.sunucu_hatasi > 0 ? "warning" : undefined}
                  bilgi="Son 60 dakikada sunucuya gelen isteklerden kaçının sunucu tarafındaki bir hatayla bittiği; yanlış giriş ya da yetkisiz istek sayılmaz. Sayaç sunucu yeniden başlayınca sıfırlanır."
                />
                <Stat
                  label="Ajan kesintisi (24 sa)"
                  value={h.ajan.heartbeat_kesintisi}
                  hint={`${h.ajan.kesinti_olan_cihaz} cihaz · ${h.ajan.ajan_durdurma} durdurma`}
                  tone={h.ajan.ajan_durdurma > 0 ? "warning" : undefined}
                  bilgi={
                    <>
                      <p>
                        Kişinin mesai saatlerinde, oturum açıkken gelen bir olaydan sonra aynı cihazdan 15 dakikadan uzun hiç olay gelmemesi bir kesintidir
                        (ajan çalışırken 5 dakikada bir sinyal gönderir).
                      </p>
                      <p>Durdurma: masaüstü uygulamasının kapatılması ya da servisin durdurulması girişimi.</p>
                    </>
                  }
                />
                <Stat
                  label="Hesaplama kuyruğu"
                  value={h.kuyruk.bekleyen_gun}
                  hint={h.kuyruk.en_eski_bekleme_sn === null ? "Kuyruk boş" : `En eski ${sure(h.kuyruk.en_eski_bekleme_sn)} bekliyor`}
                  bilgi={
                    <>
                      <p>
                        Kapanmış bir güne yeni ajan olayı, düzeltme, izin ya da vardiya değişikliği gelince o kişinin günü yeniden hesaplanmak üzere kuyruğa
                        girer. Burada yalnızca kapanmış günler sayılır.
                      </p>
                      <p>Hesaplama işi kuyruğu düzenli aralıklarla boşaltır; sayı uzun süre düşmüyorsa günlük özetler güncel değildir.</p>
                    </>
                  }
                />
                <Stat
                  label="Son başarılı yedek"
                  value={h.yedek.son_basarili ? goreli(h.yedek.son_basarili) : "Yok"}
                  hint={h.yedek.son_durum === "HATALI" ? "Son deneme hatalı" : h.yedek.son_deneme ? `Son deneme ${zamanDamgasi(h.yedek.son_deneme)}` : undefined}
                  tone={h.yedek.son_durum === "HATALI" || yedekYasi === null || yedekYasi > 26 ? "critical" : undefined}
                  bilgi="Veritabanının ve ek dosyalarının günlük şifreli yedeği; ofisteki bir cihaz bu yedeği çeker. Son başarılı yedek 26 saatten eskiyse ya da son deneme hatalıysa kart kırmızı olur; yedek servisi kuruluysa alarm da açılır."
                />
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
                <Card
                  title="Ek deposu"
                  bilgi="Çalışanların yüklediği ek dosyaların kapladığı alan. Kullanım ayrılan alanın %80'ini geçince alarm açılır, %75'in altına inince kapanır."
                >
                  <div className="flex items-baseline justify-between text-sm">
                    <span className="text-2xl font-semibold">%{(h.depo.oran * 100).toLocaleString("tr-TR", { maximumFractionDigits: 1 })}</span>
                    <span className="text-ink-2 tabular">
                      {(h.depo.kullanilan_bayt / GIB).toLocaleString("tr-TR", { maximumFractionDigits: 2 })} / {(h.depo.kota_bayt / GIB).toLocaleString("tr-TR", { maximumFractionDigits: 0 })} GB
                    </span>
                  </div>
                  <div className="mt-3">
                    <Meter value={h.depo.oran} tone={h.depo.oran > 0.9 ? "critical" : h.depo.oran > 0.8 ? "warning" : "accent"} />
                  </div>
                </Card>
                <Card
                  title="İmha"
                  bilgi={
                    <>
                      <p>Bekleyen dosya imha emri: İK'nın verdiği ama henüz uygulanmamış kalıcı ek silme emirleri.</p>
                      <p>Süresi dolan kişi: ayrılışının üzerinden 6 yıl geçmiş, verisi henüz imha edilmemiş çalışanlar.</p>
                      <p>İkisini de uygulama kendiliğinden yapmaz; sunucudaki ayrı imha aracı çalıştırılınca uygulanır.</p>
                    </>
                  }
                >
                  <dl className="grid grid-cols-[1fr_auto] gap-y-1.5 text-sm">
                    <dt className="text-ink-2">Bekleyen dosya imha emri</dt>
                    <dd className="text-right tabular">{h.imha.bekleyen_emir}</dd>
                    <dt className="text-ink-2">Süresi dolan kişi</dt>
                    <dd className="text-right tabular">{h.imha.suresi_dolan_kisi}</dd>
                    <dt className="text-ink-2">Son kişi imhası</dt>
                    <dd className="text-right">{zamanDamgasi(h.imha.son_kisi_imhasi)}</dd>
                  </dl>
                </Card>
              </div>
              <KayitMuhurleri />
              {h.alarmlar.kapanan.length > 0 && (
                <Card title="Son 30 günde kapanan alarmlar">
                  <Table head={["Alarm", "Hedef", "Başlangıç", "Bitiş"]}>
                    {h.alarmlar.kapanan.map((a) => (
                      <tr key={a.id}>
                        <Td>{ALARM[a.tur]}</Td>
                        <Td>{a.hedef}</Td>
                        <Td className="text-ink-2">{zamanDamgasi(a.baslangic)}</Td>
                        <Td className="text-ink-2">{zamanDamgasi(a.bitis)}</Td>
                      </tr>
                    ))}
                  </Table>
                </Card>
              )}
            </div>
          );
        }}
      </Async>
    </>
  );
}
