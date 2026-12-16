import type { AuditResponse, ManagedEmployeesResponse } from "@gtts/api";
import type { z } from "zod";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import { api, ApiError, useApi } from "../api";
import { Async, Button, Card, Empty, Field, Input, Notice, PageHeader, RefreshButton, Select, Table, Td, tiklanirSatir } from "../components/ui";
import { zamanDamgasi } from "../format";
import type { Yetkim } from "../manage";

type Audit = AuditResponse;
type Entry = Audit["kayitlar"][number];
type Employees = z.infer<typeof ManagedEmployeesResponse>;

/** İşlem kodlarının okunur adları; listede olmayan kod olduğu gibi gösterilir. */
const ISLEM: Record<string, string> = {
  SIRKET_KUR: "Ekip kurma",
  SIRKET_ADI: "Ekip adı değişikliği",
  SIRKET_ASKIYA_AL: "Ekibi askıya alma",
  SIRKET_ASKIDAN_CIKAR: "Ekibi yeniden açma",
  SIRKET_DEVRET: "Ekibin sahibini değiştirme",
  SIRKET_YONETICISI_YAP: "Yönetici yapma",
  SIRKET_YONETICISI_KALDIR: "Yöneticiliği kaldırma",
  EKIP_YONETIMI: "Bütün ekipler: değişiklik",
  DAVET_KABUL: "Davetin kabulü",
  PERSONEL_EKLE: "İşe alma",
  PERSONEL_TOPLU_EKLE: "Toplu işe alma",
  PERSONEL_DUZENLE: "Personel kartı",
  PERSONEL_CIKAR: "İşten çıkarma",
  PERSONEL_CIKIS_PLANI: "İleri tarihli çıkış planı",
  PERSONEL_CIKIS_IPTAL: "Planlı çıkışın geri alınması",
  SIFRE_SIFIRLAMA: "Şifre sıfırlama",
  BIRIM_EKLE: "Birim açma",
  BIRIM_DUZENLE: "Birim değişikliği",
  OFIS_OGLE: "Öğle arası",
  OFIS_KAYDET: "Ofis kaydı",
  YETKI_VER: "Yetki verme",
  YETKI_GERI_AL: "Yetki geri alma",
  YETKI_KALDIR: "Yetki kaldırma",
  YETKI_KALDIRMA_GERI_AL: "Kaldırmayı geri alma",
  YETKI_SABLONU_EKLE: "Yetki şablonu ekleme",
  YETKI_SABLONU_DUZENLE: "Yetki şablonu değişikliği",
  YETKI_SABLONU_SIL: "Yetki şablonu silme",
  IZIN_TALEP: "İzin talebi",
  IZIN_ONAY: "İzin onayı",
  IZIN_RED: "İzin reddi",
  IZIN_IPTAL: "İzin iptali",
  IZIN_BAKIYE_DUZELTME: "İzin bakiyesi düzeltmesi",
  IZIN_DUSUM_DUZELTME: "İzin düşümü düzeltmesi",
  IZIN_TURU_EKLE: "İzin türü ekleme",
  IZIN_TURU_DEGISTIR: "İzin türü değişikliği",
  DUZELTME_TALEP: "Düzeltme talebi",
  DUZELTME_ONAY: "Düzeltme onayı",
  DUZELTME_RED: "Düzeltme reddi",
  SAHA_TALEP: "Saha bildirimi",
  SAHA_ONAY: "Saha onayı",
  SAHA_RED: "Saha reddi",
  SAHA_GERCEKLESEN: "Saha gerçekleşen saatleri",
  FAZLA_CALISMA_ONAY: "Fazla çalışma onayı",
  FAZLA_CALISMA_RED: "Fazla çalışma reddi",
  VARDIYA_ATAMA: "Vardiya ataması",
  VARDIYA_SABLONU_EKLE: "Vardiya şablonu ekleme",
  VARDIYA_SABLONU_DUZENLE: "Vardiya şablonu değişikliği",
  GOREV_ATAMA: "Görev atama",
  GOREV_DUZENLE: "Görev değişikliği",
  GOREV_IPTAL: "Görev iptali",
  BORDRO_CIKTISI: "Puantaj çıktısı",
  PUANTAJ_DOSYALARI: "Kişi başına puantaj dosyaları",
  ZAMAN_RAPORU: "Zaman raporu",
  TOPLANTI_YUKU: "Toplantı yükü raporu",
  MUSTERI_ZAMANI: "Müşteri zamanı",
  DIS_RAPOR: "Dış rapor",
  CIHAZ_ETKIN: "Cihaz etkinleştirme",
  CIHAZ_DEVRE_DISI: "Cihaz devre dışı",
  CIHAZ_SAHIPLIK: "Cihaz sahipliği (şirket/kişisel)",
  CIHAZ_SILINDI: "Cihaz silme",
  KISISEL_VERI_INDIRME: "Kişisel veri indirme",
  VEKALET_VER: "Vekalet verme",
  VEKALET_GUNCELLE: "Vekalet değişikliği",
  VEKALET_IPTAL: "Vekalet iptali",
  VEKALET_SONA_ERDI: "Vekaletin süresi doldu",
  TATIL_TAKVIMI_ONAY: "Tatil takvimi onayı",
  TATIL_TAKVIMI_DEGISIKLIK: "Tatil takvimi değişikliği",
  API_ISTEMCISI_TANIMI: "API istemcisi tanımı",
  API_ISTEMCISI_IPTALI: "API istemcisi iptali",
  RAPOR_ABONELIGI: "Rapor aboneliği",
  RAPOR_ABONELIGI_IPTALI: "Rapor aboneliği iptali",
  PROJE_TANIMI: "Proje tanımı",
  PROJE_DEGISIKLIGI: "Proje değişikliği",
  EK_GERI_CEK: "Ek geri çekme",
  EK_IMHA_ONAY: "Ek imha onayı",
};
const HEDEF: Record<string, string> = {
  leave_request: "İzin talebi",
  correction: "Zaman düzeltmesi",
  field_day: "Saha günü",
  overtime: "Fazla çalışma",
  shift_template: "Vardiya şablonu",
  leave_type: "İzin türü",
  holiday_calendar: "Tatil takvimi",
  org_unit: "Birim",
  attachment: "Ek",
  delegation: "Vekalet",
  employees: "Personel",
  office: "Ofis",
  device: "Cihaz",
  task: "Görev",
  permission_template: "Yetki şablonu",
  company: "Ekip",
};
const hedefAdi = (h: string) => {
  const [tur, ...geri] = h.split(":");
  const ek = geri.filter((x) => !/^[0-9a-f-]{36}$/.test(x)).join(":");
  return HEDEF[tur ?? ""] ? `${HEDEF[tur!]}${ek ? ` · ${ek}` : ""}` : h;
};
const islemAdi = (k: string) => ISLEM[k] ?? k.replace(/_/g, " ").toLocaleLowerCase("tr").replace(/^./, (c) => c.toLocaleUpperCase("tr"));

export function showAudit(y: Yetkim): boolean {
  return y.genel_mudur || y.yetkiler.some((s) => s.yetki === "IK" && s.sirket);
}

/** Ayrıntı nesnesini anahtar: değer satırlarına açar (iç içe değerler JSON). */
function Ayrinti({ v }: { v: unknown }) {
  if (v === null || v === undefined) return <span className="text-ink-2">Ayrıntı yok</span>;
  if (typeof v !== "object" || Array.isArray(v)) return <code className="text-xs">{JSON.stringify(v)}</code>;
  return (
    <dl className="grid grid-cols-[minmax(8rem,auto)_1fr] gap-x-4 gap-y-1 text-xs">
      {Object.entries(v as Record<string, unknown>).map(([k, x]) => (
        <Fragment key={k}>
          <dt className="text-ink-2">{k}</dt>
          <dd className="break-all font-mono">{typeof x === "string" ? x : JSON.stringify(x)}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

export function AuditPage() {
  const [f, setF] = useState({ from: "", to: "", islem: "", kisi: "" });
  const q = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
  const state = useApi<Audit>(`manage/audit?limit=50${q ? `&${q}` : ""}`);
  const people = useApi<Employees>("manage/employees?durum=hepsi");
  const [ek, setEk] = useState<Entry[]>([]);
  const [sonraki, setSonraki] = useState<number | null>(null);
  const [acik, setAcik] = useState<number | null>(null);
  const [yukleniyor, setYukleniyor] = useState(false);
  const [devamHata, setDevamHata] = useState<string | null>(null);
  useEffect(() => {
    setEk([]);
    setDevamHata(null);
    setSonraki(state.data?.sonraki ?? null);
  }, [state.data]);
  const devam = async () => {
    if (sonraki === null) return;
    setYukleniyor(true);
    setDevamHata(null);
    try {
      const r = await api<Audit>(`manage/audit?limit=50&once=${sonraki}${q ? `&${q}` : ""}`);
      setEk((e) => [...e, ...r.kayitlar]);
      setSonraki(r.sonraki);
    } catch (e) {
      setDevamHata(e instanceof ApiError ? e.message : String(e));
    } finally {
      setYukleniyor(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Denetim kaydı"
        description="Kim, ne zaman, neyi değiştirdi: işe alma ve çıkarma, yetkiler, birimler, onaylar, rapor çıktıları. Kayıtlar silinemez ve değiştirilemez."
        bilgi={
          <>
            <p>Bu ekranı yalnızca genel müdür ve şirket genelinde İK yetkisi olanlar görür.</p>
            <p>Kayıtlar her gün mühürlenir ve önceki günün mührüne zincirlenir: sonradan bir satır değiştirilir ya da silinirse mühür tutmaz.</p>
            <p>Yöneticilerin dakika düzeyindeki zaman çizelgesine bakışları burada değil, çalışanın “Verimi kim gördü” ekranında görünür.</p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Card className="mb-6">
        <div className="grid items-end gap-3 md:grid-cols-4">
          <Field label="İşlem">
            <Select value={f.islem} onChange={(v) => setF({ ...f, islem: v })} placeholder="Hepsi" options={(state.data?.islemler ?? []).map((i) => ({ value: i, label: islemAdi(i) }))} />
          </Field>
          {!people.error && (
            <Field label="Kişi (yapan ya da hedef)">
              <Select
                value={f.kisi}
                onChange={(v) => setF({ ...f, kisi: v })}
                placeholder={people.data ? "Herkes" : "Yükleniyor…"}
                disabled={!people.data}
                options={(people.data?.personel ?? []).map((p) => ({ value: p.id, label: p.ad_soyad ?? p.crm_personel_id }))}
              />
            </Field>
          )}
          <Field label="Başlangıç">
            <Input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} />
          </Field>
          <Field label="Bitiş">
            <Input type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} />
          </Field>
        </div>
      </Card>
      <Async state={state}>
        {(d) => {
          const list = [...d.kayitlar, ...ek];
          return (
            <Card>
              {list.length === 0 ? (
                <Empty title="Kayıt yok">Seçilen süzgece uyan bir işlem bulunmadı.</Empty>
              ) : (
                <>
                  <Table head={["", "Zaman", "Yapan", "İşlem", "Hedef"]}>
                    {list.map((k) => (
                      <Fragment key={k.id}>
                        <tr aria-expanded={acik === k.id} {...tiklanirSatir(() => setAcik(acik === k.id ? null : k.id))}>
                          <Td className="w-6 text-ink-2">{acik === k.id ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</Td>
                          <Td className="whitespace-nowrap text-ink-2">{zamanDamgasi(k.zaman)}</Td>
                          <Td className="whitespace-nowrap font-medium">{k.yapan.ad ?? k.yapan.crm_personel_id ?? "Sistem"}</Td>
                          <Td className="whitespace-nowrap">{islemAdi(k.islem)}</Td>
                          <Td className="text-ink-2">
                            {k.hedef_kisi && <span className="font-medium text-ink">{k.hedef_kisi.ad ?? "—"}</span>}
                            {!k.hedef.startsWith("employee:") && <span className={k.hedef_kisi ? "ml-2 text-xs" : "text-xs break-all"}>{hedefAdi(k.hedef)}</span>}
                          </Td>
                        </tr>
                        {acik === k.id && (
                          <tr>
                            <td colSpan={5} className="bg-ink/[0.02] px-4 py-3">
                              <Ayrinti v={k.ayrinti} />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </Table>
                  {devamHata && (
                    <div className="mt-4">
                      <Notice tone="critical">{devamHata}</Notice>
                    </div>
                  )}
                  {sonraki !== null && (
                    <div className="mt-4 flex justify-center">
                      <Button onClick={() => void devam()} disabled={yukleniyor}>
                        {yukleniyor ? "Yükleniyor…" : "Daha eski kayıtlar"}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </Card>
          );
        }}
      </Async>
    </>
  );
}
