import type { AdminHealthResponse, AdminOfficesResponse, AdminDevicesResponse, ManagedEmployeesResponse, MyNetworkResponse, OfficeNetworkSuggestions } from "@gtts/api";
import type { z } from "zod";
import { Building2, CircleCheck, Laptop, Monitor, OctagonAlert, Pencil, Plus, Save, TriangleAlert } from "lucide-react";
import { useState, type FormEvent } from "react";
import { send, useApi } from "../api";
import { Feedback, useAction } from "../components/action";
import { Async, Avatar, Badge, Button, Card, Drawer, Empty, Field, Input, Meter, PageHeader, RefreshButton, Segmented, Select, Stat, Table, Td } from "../components/ui";
import { goreli, sure, zamanDamgasi } from "../format";

type Devices = z.infer<typeof AdminDevicesResponse>;
type Offices = z.infer<typeof AdminOfficesResponse>;
type Health = z.infer<typeof AdminHealthResponse>;

const PLATFORM = { windows: "Windows", linux: "Linux", macos: "macOS" } as const;

export function DevicesPage() {
  const state = useApi<Devices>("admin/devices");
  return (
    <>
      <PageHeader title="Cihazlar" description="Kayıtlı ajanlar. Devre dışı bırakılan cihazın sertifikası anında geçersiz olur.">
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(d) => (
          <Card>
            {d.cihazlar.length === 0 ? (
              <Empty title="Kayıtlı cihaz yok">Ajan kurulup `gtts-agent register` ile kayıt olunca burada görünür.</Empty>
            ) : (
              <Table head={["Cihaz", "Sahibi", "Sahiplik", "Ofis", "Kayıt", "Sertifika bitişi", "Durum"]}>
                {d.cihazlar.map((c) => {
                  const ad = c.sahip.ad_soyad ?? c.sahip.crm_personel_id;
                  return (
                    <tr key={c.id}>
                      <Td>
                        <div className="flex items-center gap-2.5">
                          <div className="grid h-8 w-8 place-items-center rounded-lg bg-ink/5 text-ink-2">
                            {c.platform === "windows" ? <Monitor size={15} /> : <Laptop size={15} />}
                          </div>
                          <div>
                            <div className="font-medium">{c.cihaz_adi ?? "—"}</div>
                            <div className="text-xs text-ink-2">{PLATFORM[c.platform]}</div>
                          </div>
                        </div>
                      </Td>
                      <Td>
                        <div className="flex items-center gap-2 whitespace-nowrap">
                          <Avatar name={ad} size={26} />
                          {ad}
                        </div>
                      </Td>
                      <Td>{c.sahiplik === "SIRKET" ? "Şirket" : "Kişisel"}</Td>
                      <Td>{c.ofis_kodu ?? "—"}</Td>
                      <Td className="whitespace-nowrap text-ink-2">{zamanDamgasi(c.kayit_zamani)}</Td>
                      <Td className="whitespace-nowrap text-ink-2">{zamanDamgasi(c.sertifika_bitis)}</Td>
                      <Td>
                        {c.aktif ? (
                          <Badge tone="good" icon={<CircleCheck size={12} />}>
                            Etkin
                          </Badge>
                        ) : (
                          <Badge tone="critical" icon={<OctagonAlert size={12} />}>
                            Devre dışı
                          </Badge>
                        )}
                      </Td>
                    </tr>
                  );
                })}
              </Table>
            )}
          </Card>
        )}
      </Async>
    </>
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
          ? satir(benim.mac, `Şu an bağlı olduğunuz ağ (bilgisayarınızdaki GTTS ajanı ${goreli(benim.zaman)} bildirdi). Ofisteyseniz ekleyin.`)
          : null}
        {oneriler.map((o) => satir(o.mac, `${o.kisi_sayisi} çalışan ${o.gun_sayisi} gün bu ağa bağlandı · son ${o.son_gun}`))}
      </ul>
      {!(benim && yeni(benim.mac)) && oneriler.length === 0 && (
        <p className="text-xs text-ink-2">
          Öneri yok. Ofis ağındayken bu bilgisayarda GTTS ajanı çalışıyorsa "şu an bağlı olduğunuz ağ" burada çıkar (birkaç dakika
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
        <Field label="Tür">
          <Segmented
            value={f.tur}
            onChange={(v) => setF({ ...f, tur: v })}
            options={[
              { value: "OFIS", label: "Ofis" },
              { value: "YURT_DISI", label: "Yurt dışı" },
            ]}
          />
        </Field>
        <Field label="Saat dilimi" hint="IANA adı, ör. Europe/Istanbul, America/New_York.">
          <Input required maxLength={100} value={f.saat_dilimi} onChange={(e) => setF({ ...f, saat_dilimi: e.target.value })} />
        </Field>
      </div>
      <Field label="Öğle arası" hint="Bu saatlerdeki boşta kalma kendiliğinden mola sayılır.">
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={f.ogle} onChange={(e) => setF({ ...f, ogle: e.target.checked })} /> Ofisin öğle arası var
          </label>
          {f.ogle && (
            <div className="grid grid-cols-2 gap-3">
              <Input type="time" required value={f.ogle_baslangic} onChange={(e) => setF({ ...f, ogle_baslangic: e.target.value })} />
              <Input type="time" required value={f.ogle_bitis} onChange={(e) => setF({ ...f, ogle_bitis: e.target.value })} />
            </div>
          )}
        </div>
      </Field>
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
          className="w-full rounded-lg border border-hairline bg-surface px-3 py-2 font-mono text-sm outline-none focus:border-accent"
        />
      </Field>
      <Field label="Ofis müdürü (isteğe bağlı)">
        <Select
          value={f.mudur}
          onChange={(v) => setF({ ...f, mudur: v })}
          placeholder="Yok"
          options={[{ value: "", label: "Yok" }, ...(people.data?.personel ?? []).map((k) => ({ value: k.crm_personel_id, label: k.ad_soyad ?? k.crm_personel_id }))]}
        />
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
      <PageHeader title="Ofisler" description="Personel kartındaki ofis kodu buradaki kodla eşlenir. Ağ geçidi adresleri ofis doğrulamasında kullanılır.">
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

const ALARM = {
  OFIS_SESSIZ: "Ofisten olay gelmiyor",
  DEPO_DOLULUK: "Ek deposu doluyor",
  YEDEK: "Günlük yedek alınamadı",
} as const;

const AYRINTI: Record<string, string> = {
  son_olay: "son olay",
  beklenen_calisan: "beklenen çalışan",
  oran: "doluluk",
};

function ayrintiDegeri(v: string | number | null): string {
  if (v === null) return "yok";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return zamanDamgasi(v);
  return String(v);
}

const GIB = 2 ** 30;

export function HealthPage() {
  const state = useApi<Health>("admin/health");
  return (
    <>
      <PageHeader title="Sistem sağlığı" description="Alarmlar, API hata oranı, ajan kesintileri, hesaplama kuyruğu, yedek ve depo. Kişi verisi içermez.">
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(h) => {
          const yedekYasi = h.yedek.son_basarili ? (Date.now() - new Date(h.yedek.son_basarili).getTime()) / 3_600_000 : null;
          return (
            <div className="space-y-6">
              <Card title={`Açık alarmlar · ${h.alarmlar.acik.length}`}>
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
              <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                <Stat
                  label="API hata oranı (60 dk)"
                  value={h.api.hata_orani === null ? "—" : `%${(h.api.hata_orani * 100).toLocaleString("tr-TR", { maximumFractionDigits: 2 })}`}
                  hint={`${h.api.istek} istek · ${h.api.sunucu_hatasi} sunucu hatası`}
                  tone={h.api.sunucu_hatasi > 0 ? "warning" : undefined}
                />
                <Stat
                  label="Ajan kesintisi (24 sa)"
                  value={h.ajan.heartbeat_kesintisi}
                  hint={`${h.ajan.kesinti_olan_cihaz} cihaz · ${h.ajan.ajan_durdurma} durdurma`}
                  tone={h.ajan.ajan_durdurma > 0 ? "warning" : undefined}
                />
                <Stat
                  label="Hesaplama kuyruğu"
                  value={h.kuyruk.bekleyen_gun}
                  hint={h.kuyruk.en_eski_bekleme_sn === null ? "Kuyruk boş" : `En eski ${sure(h.kuyruk.en_eski_bekleme_sn)} bekliyor`}
                />
                <Stat
                  label="Son başarılı yedek"
                  value={h.yedek.son_basarili ? goreli(h.yedek.son_basarili) : "Yok"}
                  hint={h.yedek.son_durum === "HATALI" ? "Son deneme hatalı" : h.yedek.son_deneme ? `Son deneme ${zamanDamgasi(h.yedek.son_deneme)}` : undefined}
                  tone={h.yedek.son_durum === "HATALI" || yedekYasi === null || yedekYasi > 26 ? "critical" : undefined}
                />
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
                <Card title="Ek deposu">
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
                <Card title="İmha">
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
