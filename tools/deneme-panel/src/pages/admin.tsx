import type { AdminHealthResponse, AdminOfficesResponse, AdminDevicesResponse } from "@gtts/api";
import type { z } from "zod";
import { Building2, CircleCheck, Laptop, Monitor, OctagonAlert, TriangleAlert } from "lucide-react";
import { useApi } from "../api";
import { Async, Avatar, Badge, Card, Empty, Meter, PageHeader, RefreshButton, Stat, Table, Td } from "../components/ui";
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

export function OfficesPage() {
  const state = useApi<Offices>("admin/offices");
  return (
    <>
      <PageHeader title="Ofisler" description="Personel kartındaki ofis kodu buradaki kodla eşlenir. Ağ geçidi adresleri ofis doğrulamasında kullanılır." />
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
