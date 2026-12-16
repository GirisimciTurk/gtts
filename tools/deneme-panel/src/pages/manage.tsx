import type {
  EmployeePermissionsResponse,
  ManagedEmployee,
  ManagedEmployeesResponse,
  ManagedOfficesResponse,
  ManagedUnit,
  ManagedUnitsResponse,
  Permission,
  PermissionsResponse,
  PermissionTemplate,
  SalesResponse,
  TasksResponse,
} from "@gtts/api";
import type { z } from "zod";
import {
  Building2,
  CheckCircle2,
  ChevronRight,
  Circle,
  Coffee,
  FileSpreadsheet,
  Crown,
  KeyRound,
  Mail,
  Pencil,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { canInvite, InviteDrawer, PendingInvites } from "./company";
import { ekypGirisi, randomPassword, send, setPersonPassword, useApi } from "../api";
import { TemporaryPassword } from "../components/password";
import {
  Async,
  Avatar,
  Badge,
  Bilgi,
  Button,
  Card,
  ChipToggle,
  cx,
  Drawer,
  Empty,
  Field,
  FieldGroup,
  Input,
  Notice,
  PageHeader,
  RefreshButton,
  Segmented,
  Select,
  Table,
  Tabs,
  Td,
  tiklanirSatir,
} from "../components/ui";
import { bugun, tarihKisa, zamanDamgasi } from "../format";
import { Feedback, useAction } from "../components/action";
import { ImportPanel } from "./import-drawer";
import { para, SpRozeti, UcretRozeti } from "./is";
import { BP_KURALI, PARA_BIRIMLERI, SP_PRIMI_USD, STORY_POINTS } from "@gtts/api";
import {
  CALISMA_TURU,
  can,
  canAny,
  GUNLER,
  gunlerKisa,
  KAYNAK,
  unitOptions,
  YALNIZ_SIRKET,
  YETKI,
  YETKILER,
  type Yetkim,
} from "../manage";
import { saatDilimde, sehirBul, SEHIRLER } from "../sehirler";
import { SehirSeridi } from "../components/cities";
import { hashParam } from "../nav";

type Employees = z.infer<typeof ManagedEmployeesResponse>;
type Units = z.infer<typeof ManagedUnitsResponse>;
type Offices = z.infer<typeof ManagedOfficesResponse>;
type Perms = z.infer<typeof PermissionsResponse>;
type EmpPerms = z.infer<typeof EmployeePermissionsResponse>;
type Tasks = z.infer<typeof TasksResponse>;

const dk = (sn: number | null) => (sn === null ? "" : String(Math.round(sn / 60)));

type CalismaTuruT = ManagedEmployee["calisma_turu"];

/** Şehir başına kişi sayısı ("istanbul" ile "İstanbul" aynı şehir sayılır). */
function sehirSayilari(personel: ManagedEmployee[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const p of personel) {
    if (!p.sehir) continue;
    const ad = sehirBul(p.sehir)?.ad ?? p.sehir;
    m.set(ad, (m.get(ad) ?? 0) + 1);
  }
  return m;
}

const SEHIR_SECENEK = SEHIRLER.map((x) => ({ value: x.ad, label: `${x.ad} (${x.saat_dilimi})` }));

/** Serbest uzmanın neden mesaisi, molası ve masaüstü uygulaması olmadığını anlatan not. */
function SerbestNotu() {
  return (
    <Notice tone="info">
      Serbest uzmanın mesaisi, mola hakkı, vardiyası, izni ve puantajı yoktur; SyncHUB masaüstü uygulamasını kurmaz, izlenmez. Çalışmasını web
      panelinden kendisi bildirir, Pod Lideri onaylar. Saat zorunluluğu ve izleme serbest çalışanı hukuken işçi yapar (SGK; Almanya'da
      Scheinselbstständigkeit; ABD'de IRS/DOL ölçütleri).
    </Notice>
  );
}

/** Pazarlamacının neden mesaisi olmadığını ve neleri göremediğini anlatan not. */
function PazarlamaciNotu() {
  return (
    <Notice tone="info">
      Pazarlamacı şirket dışından satış getirir: mesaisi, mola hakkı, vardiyası, izni ve puantajı yoktur, izlenmez, görev kartı ve kupa
      almaz. Panelde yalnızca kendi satış alanını, hakedişini ve hesabını görür; şirket içi ekranlara ve yetkilere erişemez. Satabileceği
      işleri Yönetim → Pazarlama'dan eşle.
    </Notice>
  );
}

function TurNotu({ tur }: { tur: CalismaTuruT }) {
  return tur === "SERBEST" ? <SerbestNotu /> : tur === "PAZARLAMACI" ? <PazarlamaciNotu /> : null;
}

function TurSecimi({ value, onChange, disabled }: { value: CalismaTuruT; onChange: (v: CalismaTuruT) => void; disabled?: boolean }) {
  return (
    <FieldGroup label="Çalışma türü">
      {disabled ? (
        <div className="text-sm">{CALISMA_TURU[value]}</div>
      ) : (
        <Segmented<CalismaTuruT>
          value={value}
          onChange={onChange}
          options={[
            { value: "TAM_ZAMANLI", label: CALISMA_TURU.TAM_ZAMANLI },
            { value: "SERBEST", label: CALISMA_TURU.SERBEST },
            { value: "PAZARLAMACI", label: CALISMA_TURU.PAZARLAMACI },
          ]}
        />
      )}
    </FieldGroup>
  );
}

// ───────────────────────── Personel ─────────────────────────

export function PersonnelPage({ yetki }: { yetki: Yetkim }) {
  const [durum, setDurum] = useState<"aktif" | "ayrilan">("aktif");
  const [ara, setAra] = useState("");
  const state = useApi<Employees>(`manage/employees?durum=${durum}`);
  const units = useApi<Units>("manage/units");
  const offices = useApi<Offices>("manage/offices");
  const [secili, setSecili] = useState<ManagedEmployee | null>(null);
  const istenen = useRef(hashParam("kisi"));
  /** Az önce işe alınan kişinin ilk şifresi: kartında bir kez gösterilir. */
  const [ilkSifre, setIlkSifre] = useState<{ id: string; sifre: string } | null>(null);
  const [yeni, setYeni] = useState(false);
  const [toplu, setToplu] = useState(false);
  // Outside the first company people join only by accepting an invitation.
  const davetli = !yetki.sirket.ana;
  const kisisel = yetki.sirket.tur === "KISISEL";
  const [davet, setDavet] = useState(false);
  const [davetTick, setDavetTick] = useState(0);

  const filtered = (list: ManagedEmployee[]) => {
    const q = ara.trim().toLocaleLowerCase("tr");
    if (!q) return list;
    return list.filter((p) =>
      [p.ad_soyad, p.eposta, p.birim?.ad, p.crm_personel_id, p.sehir, CALISMA_TURU[p.calisma_turu]].some((v) => v?.toLocaleLowerCase("tr").includes(q)),
    );
  };
  const reload = () => {
    state.reload();
    units.reload();
  };
  // Liste yenilenince açık kart da güncellenir (ör. planlanan çıkış iptal edildi).
  useEffect(() => {
    if (!state.data) return;
    // #/personel?kisi=… opens that person's card once (team overview).
    const acilacak = istenen.current;
    istenen.current = null;
    setSecili((s) => state.data?.personel.find((p) => p.id === (s?.id ?? acilacak)) ?? s);
  }, [state.data]);

  return (
    <>
      <PageHeader
        title={kisisel ? "Çalışma saatlerim" : "Personel"}
        description={kisisel ? "Adına dokununca kartın açılır: mesai saatlerin ve günlerin. Kayıt yalnızca mesain çevresinde yapılır." : "İşe alma, kart, çalışma türü, mesai, mola hakkı, yetkiler ve işten çıkarma. Gördüğün kişiler yetkinin kapsamındakilerdir."}
        bilgi={
          kisisel ? undefined : <>
            <p>
              Listede kendin ve “Personeli görüntüle” yetkinin kapsadığı birimlerdeki kişiler görünür; birim yöneticisi yönettiği birimi ve alt birimlerini
              kendiliğinden görür.
            </p>
            <p>
              Kişiyi açınca kartı gelir; her alanı ancak ilgili yetkin varsa değiştirebilirsin (kart, mesai ve mola ayrı yetkilerdir). Personel numarası işe
              alırken kendiliğinden verilir. Ayrılan kişinin kartı değiştirilemez.
            </p>
          </>
        }
      >
        <RefreshButton onClick={reload} loading={state.loading} />
        {!davetli && canAny(yetki, "PERSONEL_EKLE") && (
          <Button onClick={() => setToplu(true)}>
            <FileSpreadsheet size={15} /> Excel'den aktar
          </Button>
        )}
        {canInvite(yetki) && ekypGirisi() && (
          <Button variant={davetli ? "primary" : "secondary"} onClick={() => setDavet(true)}>
            <Mail size={15} /> Davet et
          </Button>
        )}
        {!davetli && canAny(yetki, "PERSONEL_EKLE") && (
          <Button variant="primary" onClick={() => setYeni(true)}>
            <UserPlus size={15} /> İşe al
          </Button>
        )}
      </PageHeader>
      {canInvite(yetki) && ekypGirisi() && <PendingInvites tick={davetTick} />}
      <div className={cx("mb-4 flex-wrap items-center gap-3", kisisel ? "hidden" : "flex")}>
        <Segmented
          value={durum}
          onChange={setDurum}
          options={[
            { value: "aktif", label: "Çalışanlar" },
            { value: "ayrilan", label: "Ayrılanlar" },
          ]}
        />
        <div className="relative w-full max-w-xs">
          <Search size={15} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-2" />
          <Input placeholder="Ad, e-posta, birim, şehir" value={ara} onChange={(e) => setAra(e.target.value)} className="pl-9" />
        </div>
      </div>
      {durum === "aktif" && state.data && <SehirSeridi sayilar={sehirSayilari(state.data.personel)} />}
      <Async state={state}>
        {(d) => {
          const list = filtered(d.personel);
          return (
            <Card>
              {list.length === 0 ? (
                <Empty title={durum === "aktif" ? "Kimse yok" : "Ayrılan personel yok"} />
              ) : (
                <Table
                  head={[
                    "Kişi",
                    "Birim ve şehir",
                    <span className="inline-flex items-center gap-1">
                      Mesai{" "}
                      <Bilgi etiket="Mesai hakkında bilgi">
                        <p>
                          Kartta tanımlı standart giriş-çıkış saatleri ve çalışma günleri. Vardiyalar ekranından bir güne atanan vardiya o günün saatlerinin
                          yerine geçer.
                        </p>
                        <p>“esnek” yazan kişide geç gelme ve erken çıkma uyarısı üretilmez. Serbest uzmanın ve pazarlamacının mesaisi yoktur.</p>
                      </Bilgi>
                    </span>,
                    <span className="inline-flex items-center gap-1">
                      Mola hakkı{" "}
                      <Bilgi etiket="Mola hakkı hakkında bilgi">
                        <p>
                          Kişiye özel süre girildiyse o geçerlidir; yoksa kişinin biriminden başlayıp üst birimlere doğru ilk tanımlı süre uygulanır.
                          Hiçbir yerde tanım yoksa sınır yoktur.
                        </p>
                        <p>Günün toplam molası (öğle arasında sayılan mola dahil) bu süreyi aşarsa kişinin en yakın yöneticisine bildirim gider.</p>
                      </Bilgi>
                    </span>,
                    durum === "aktif" ? "İşe giriş" : "Ayrılış",
                    "",
                  ]}
                >
                  {list.map((p) => (
                    <tr key={p.id} {...tiklanirSatir(() => setSecili(p))}>
                      <Td>
                        <div className="flex items-center gap-2.5">
                          <Avatar name={p.ad_soyad ?? p.crm_personel_id} size={32} />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 font-medium">
                              {p.ad_soyad ?? p.crm_personel_id}
                              {p.genel_mudur && <Crown size={13} className="text-warning-ink" aria-label="Ekibin sahibi" />}
                              {p.sirket_yoneticisi && <Badge tone="info">Yönetici</Badge>}
                            </div>
                            <div className="truncate text-xs text-ink-2">{p.eposta ?? p.crm_personel_id}</div>
                            {p.aktif && p.ayrilis && <div className="text-xs text-warning-ink">Ayrılacak: {tarihKisa(p.ayrilis)}</div>}
                          </div>
                        </div>
                      </Td>
                      <Td>
                        <div>{p.birim?.ad ?? "—"}</div>
                        {p.yonettigi.length > 0 && <div className="text-xs text-ink-2">Yönetici: {p.yonettigi.map((y) => y.ad).join(", ")}</div>}
                        {p.sehir && (
                          <div className="text-xs text-ink-2">
                            {p.sehir} · <span className="tabular">{saatDilimde(new Date(), p.saat_dilimi)}</span>
                          </div>
                        )}
                      </Td>
                      <Td className="whitespace-nowrap">
                        {p.calisma_turu !== "TAM_ZAMANLI" ? (
                          <>
                            <Badge tone="info">{CALISMA_TURU[p.calisma_turu]}</Badge>
                            <div className="mt-0.5 text-xs text-ink-2">Mesai yok</div>
                          </>
                        ) : p.mesai_baslangic ? (
                          <>
                            <div className="tabular">
                              {p.mesai_baslangic}–{p.mesai_bitis}
                              {p.esnek_mesai && <span className="ml-1.5 text-xs text-ink-2">esnek</span>}
                            </div>
                            <div className="text-xs text-ink-2">{gunlerKisa(p.calisma_gunleri)}</div>
                          </>
                        ) : (
                          <span className="text-ink-2">Saat tanımsız</span>
                        )}
                      </Td>
                      <Td className="whitespace-nowrap">
                        {p.calisma_turu !== "TAM_ZAMANLI" ? (
                          <span className="text-ink-2">—</span>
                        ) : p.etkin_mola_dk === null ? (
                          <span className="text-ink-2">Sınır yok</span>
                        ) : (
                          <>
                            <div className="tabular">{p.etkin_mola_dk} dk</div>
                            <div className="text-xs text-ink-2">{p.gunluk_mola_dk === null ? "birimden" : "kişiye özel"}</div>
                          </>
                        )}
                      </Td>
                      <Td className="whitespace-nowrap text-ink-2">{tarihKisa((durum === "aktif" ? p.ise_giris : p.ayrilis) ?? "")}</Td>
                      <Td className="w-8 text-ink-2">
                        <ChevronRight size={16} />
                      </Td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
          );
        }}
      </Async>
      {secili && units.data && offices.data && (
        <PersonDrawer
          key={secili.id}
          kisi={secili}
          yetki={yetki}
          units={units.data.birimler}
          offices={offices.data.ofisler}
          ilkSifre={ilkSifre?.id === secili.id ? ilkSifre.sifre : undefined}
          onClose={() => {
            setSecili(null);
            setIlkSifre(null);
          }}
          onChanged={(k) => {
            if (k) setSecili(k);
            reload();
          }}
        />
      )}
      {yeni && units.data && offices.data && (
        <HireDrawer
          yetki={yetki}
          units={units.data.birimler}
          offices={offices.data.ofisler}
          onClose={() => setYeni(false)}
          onDone={(k, sifre) => {
            setYeni(false);
            reload();
            if (sifre) setIlkSifre({ id: k.id, sifre });
            setSecili(k);
          }}
        />
      )}
      {davet && units.data && (
        <InviteDrawer yetki={yetki} units={units.data.birimler} onClose={() => setDavet(false)} onDone={() => setDavetTick((t) => t + 1)} />
      )}
      <Drawer open={toplu} onClose={() => setToplu(false)} title="Excel'den personel aktar" subtitle="Toplu işe alma; önce doğrulanır, sonra hepsi birden eklenir">
        {toplu && units.data && offices.data && <ImportPanel units={units.data.birimler} offices={offices.data.ofisler} onDone={reload} />}
      </Drawer>
    </>
  );
}

function HoursFields({ v, set, disabled }: {
  v: { mesai_baslangic: string; mesai_bitis: string; calisma_gunleri: number[] };
  set: (p: Partial<{ mesai_baslangic: string; mesai_bitis: string; calisma_gunleri: number[] }>) => void;
  disabled?: boolean;
}) {
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Giriş saati">
          <Input type="time" value={v.mesai_baslangic} disabled={disabled} onChange={(e) => set({ mesai_baslangic: e.target.value })} />
        </Field>
        <Field label="Çıkış saati">
          <Input type="time" value={v.mesai_bitis} disabled={disabled} onChange={(e) => set({ mesai_bitis: e.target.value })} />
        </Field>
      </div>
      <FieldGroup label="Çalışma günleri">
        <ChipToggle options={GUNLER} value={v.calisma_gunleri} disabled={disabled} onChange={(g) => set({ calisma_gunleri: g })} />
      </FieldGroup>
    </>
  );
}

function HireDrawer({ yetki, units, offices, onClose, onDone }: {
  yetki: Yetkim;
  units: ManagedUnit[];
  offices: Offices["ofisler"];
  onClose: () => void;
  onDone: (k: ManagedEmployee, sifre: string) => void;
}) {
  const secenek = unitOptions(units, (u) => u.tur !== "SIRKET" && can(yetki, "PERSONEL_EKLE", u.id));
  const [f, setF] = useState({
    ad_soyad: "",
    eposta: "",
    calisma_turu: "TAM_ZAMANLI" as CalismaTuruT,
    sehir: "",
    birim_id: secenek[0]?.value ?? "",
    ofis_kodu: offices[0]?.kod ?? "",
    mesai_baslangic: "09:00",
    mesai_bitis: "18:00",
    calisma_gunleri: [1, 2, 3, 4, 5],
    ise_giris: bugun(),
    gunluk_mola_dk: "",
    sifre: ekypGirisi() ? "" : randomPassword(),
  });
  // EKYP sign-in: no first password; the person signs in with the EKYP account of this email.
  const ekyp = ekypGirisi();
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const a = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    let k: ManagedEmployee | null = null;
    const serbest = f.calisma_turu !== "TAM_ZAMANLI";
    const yer = sehirBul(f.sehir);
    await a.run(async () => {
      k = await send<ManagedEmployee>("POST", "manage/employees", {
        ad_soyad: f.ad_soyad,
        eposta: f.eposta,
        calisma_turu: f.calisma_turu,
        sehir: f.sehir || null,
        ...(yer && { saat_dilimi: yer.saat_dilimi, ulke: yer.ulke }),
        birim_id: f.birim_id,
        ofis_kodu: f.ofis_kodu || null,
        mesai_baslangic: serbest ? null : f.mesai_baslangic || null,
        mesai_bitis: serbest ? null : f.mesai_bitis || null,
        calisma_gunleri: f.calisma_gunleri,
        ise_giris: f.ise_giris,
        gunluk_mola_dk: serbest || f.gunluk_mola_dk === "" ? null : Number(f.gunluk_mola_dk),
        // Deneme CRM'inde kalır, Zaman Servisine gitmez.
        ...(ekyp ? {} : { sifre: f.sifre }),
      });
    });
    if (k) onDone(k, f.sifre);
  };
  return (
    <Drawer
      open
      onClose={onClose}
      title="İşe al"
      subtitle={
        ekyp
          ? `Kişi kaydedildiği anda ${f.calisma_turu === "TAM_ZAMANLI" ? "panele ve ajana" : "web paneline"} bu e-postaya ait EKYP hesabıyla giriş yapabilir.`
          : `Kişi kaydedildiği anda ${f.calisma_turu === "TAM_ZAMANLI" ? "panele ve ajana" : "web paneline"} bu e-posta ve şifreyle giriş yapabilir.`
      }
    >
      <form onSubmit={submit} className="space-y-4">
        <TurSecimi value={f.calisma_turu} onChange={(v) => set({ calisma_turu: v })} />
        <Field label="Ad soyad">
          <Input required autoFocus value={f.ad_soyad} onChange={(e) => set({ ad_soyad: e.target.value })} />
        </Field>
        <Field label="Şirket e-postası" hint={ekyp ? "Giriş kimliği: kişinin EKYP hesabındaki doğrulanmış e-posta" : "Giriş kimliği"}>
          <Input required type="email" value={f.eposta} onChange={(e) => set({ eposta: e.target.value })} />
        </Field>
        {!ekyp && (
          <Field label="İlk şifre" hint="En az 8 karakter. Kişiye iletin; ilk girişte Hesabım'dan kendi şifresini belirlemesi istenir.">
            <TemporaryPassword required value={f.sifre} onChange={(v) => set({ sifre: v })} />
          </Field>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Birim">
            <Select value={f.birim_id} onChange={(v) => set({ birim_id: v })} options={secenek} />
          </Field>
          <Field label="Ofis">
            <Select value={f.ofis_kodu} onChange={(v) => set({ ofis_kodu: v })} options={offices.map((o) => ({ value: o.kod, label: o.ad }))} placeholder="Ofis yok (uzaktan)" />
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Şehir" hint="Saat dilimi ve ülke şehirden gelir.">
            <Select value={f.sehir} onChange={(v) => set({ sehir: v })} options={SEHIR_SECENEK} placeholder="Belirtilmedi" />
          </Field>
          <Field label={f.calisma_turu === "TAM_ZAMANLI" ? "İşe giriş tarihi" : "Başlangıç tarihi"}>
            <Input type="date" required value={f.ise_giris} onChange={(e) => set({ ise_giris: e.target.value })} />
          </Field>
        </div>
        {f.calisma_turu !== "TAM_ZAMANLI" ? (
          <TurNotu tur={f.calisma_turu} />
        ) : (
          <>
            <HoursFields v={f} set={set} />
            <Field label="Günlük mola hakkı (dk)" hint="Boş bırakılırsa biriminin kuralı uygulanır.">
              <Input type="number" min={0} max={480} value={f.gunluk_mola_dk} onChange={(e) => set({ gunluk_mola_dk: e.target.value })} />
            </Field>
          </>
        )}
        <Feedback a={a} />
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={onClose}>
            Vazgeç
          </Button>
          <Button type="submit" variant="primary" disabled={a.busy || !f.birim_id}>
            {a.busy ? "Kaydediliyor…" : "İşe al"}
          </Button>
        </div>
      </form>
    </Drawer>
  );
}

type PersonTab = "kart" | "mesai" | "yetki" | "cikis";

function PersonDrawer({ kisi, yetki, units, offices, ilkSifre, onClose, onChanged }: {
  kisi: ManagedEmployee;
  yetki: Yetkim;
  units: ManagedUnit[];
  offices: Offices["ofisler"];
  ilkSifre?: string;
  onClose: () => void;
  onChanged: (k?: ManagedEmployee) => void;
}) {
  const birim = kisi.birim?.id ?? null;
  const ben = kisi.id === yetki.employee_id;
  const dokunulmaz = ((kisi.genel_mudur || (kisi.sirket_yoneticisi && !yetki.genel_mudur)) && !ben) || !kisi.aktif;
  const duzenle = (y: Permission) => !dokunulmaz && can(yetki, y, birim) && (!ben || yetki.genel_mudur);
  const yetkiVer = !ben && !kisi.genel_mudur && !kisi.sirket_yoneticisi && kisi.aktif && can(yetki, "YETKI_VER", birim);
  const cikar = !ben && !dokunulmaz && can(yetki, "PERSONEL_CIKAR", birim);
  // Kendi şifresini Hesabım'dan değiştirir; genel müdürün ve ayrılanın şifresi verilmez (deneme CRM'i de denetler).
  // EKYP sign-in: passwords live in EKYP, there is nothing to reset here.
  const sifreVer = !ekypGirisi() && !ben && !dokunulmaz && can(yetki, "PERSONEL_DUZENLE", birim);
  const [tab, setTab] = useState<PersonTab>("kart");
  /** İşten çıkarma ya da çıkışın iptali sonrası bilgi (kart sekmesinde gösterilir). */
  const [bilgi, setBilgi] = useState<string | null>(null);
  const planli = kisi.aktif && kisi.ayrilis !== null;

  return (
    <Drawer
      open
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          {kisi.ad_soyad ?? kisi.crm_personel_id}
          {kisi.genel_mudur && <Badge tone="warning" icon={<Crown size={12} />}>{yetki.sirket.ana ? "Genel müdür" : "Ekibin sahibi"}</Badge>}
          {kisi.sirket_yoneticisi && <Badge tone="info">Yönetici</Badge>}
          {!kisi.aktif && <Badge tone="neutral">Ayrıldı {tarihKisa(kisi.ayrilis ?? "")}</Badge>}
          {planli && <Badge tone="warning">Ayrılacak {tarihKisa(kisi.ayrilis ?? "")}</Badge>}
        </span>
      }
      subtitle={`${kisi.crm_personel_id} · ${kisi.birim?.ad ?? "Birimi yok"}`}
    >
      {bilgi && (
        <div className="mb-4">
          <Notice tone="good">{bilgi}</Notice>
        </div>
      )}
      {ilkSifre && (
        <div className="mb-4">
          <Notice tone="good">
            İşe alındı. Giriş: <strong>{kisi.eposta}</strong> · ilk şifre <code className="rounded bg-ink/5 px-1 font-mono select-all">{ilkSifre}</code>.
            Kişiye iletin; ilk girişte kendi şifresini belirlemesi istenir. Bu şifre bir daha gösterilmez.
          </Notice>
        </div>
      )}
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { value: "kart", label: "Kart" },
          { value: "mesai", label: kisi.calisma_turu === "TAM_ZAMANLI" ? "Mesai ve mola" : "Çalışma türü" },
          { value: "yetki", label: "Yetkiler" },
          { value: "cikis", label: planli ? "Çıkış planı" : "İşten çıkar", hidden: !cikar },
        ]}
      />
      {tab === "kart" && (
        <>
          <CardTab kisi={kisi} units={units} offices={offices} yetki={yetki} edit={duzenle("PERSONEL_DUZENLE")} onChanged={onChanged} />
          {sifreVer && <PasswordReset kisi={kisi} />}
        </>
      )}
      {tab === "mesai" && <HoursTab kisi={kisi} mesai={duzenle("MESAI_DUZENLE")} mola={duzenle("MOLA_DUZENLE")} onChanged={onChanged} />}
      {tab === "yetki" && !ben && !kisi.genel_mudur && kisi.aktif && yetki.genel_mudur && yetki.sirket.tur === "SIRKET" && kisi.calisma_turu !== "PAZARLAMACI" && (
        <AdminRole kisi={kisi} onChanged={onChanged} />
      )}
      {tab === "yetki" && <PermissionsTab key={String(kisi.sirket_yoneticisi)} kisi={kisi} yetki={yetki} units={units} edit={yetkiVer} />}
      {tab === "cikis" && cikar && (
        <TerminateTab
          kisi={kisi}
          onDone={(k, mesaj) => {
            setBilgi(mesaj);
            setTab("kart");
            onChanged(k);
          }}
        />
      )}
    </Drawer>
  );
}

/** Administrator of the team: one switch instead of thirteen permissions. */
function AdminRole({ kisi, onChanged }: { kisi: ManagedEmployee; onChanged: (k?: ManagedEmployee) => void }) {
  const a = useAction();
  const yonetici = kisi.sirket_yoneticisi;
  return (
    <section className="mb-6 rounded-xl p-4 ring-1 ring-hairline">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <h3 className="text-sm font-semibold">{yonetici ? "Bu kişi yönetici" : "Yönetici yap"}</h3>
          <p className="mt-0.5 text-sm text-ink-2">
            Yönetici, ekibin sahibi gibi herkesin çalışma kaydını görür, onay verir, kişi ekler ve çıkarır. Ekibi başkasına devredemez.
          </p>
        </div>
        <Button
          variant={yonetici ? "secondary" : "primary"}
          disabled={a.busy}
          onClick={() => void a.run(async () => onChanged(await send<ManagedEmployee>("PUT", `manage/employees/${kisi.id}/admin`, { yonetici: !yonetici })))}
        >
          <ShieldCheck size={15} /> {yonetici ? "Yöneticiliği kaldır" : "Yönetici yap"}
        </Button>
      </div>
      {a.error && <div className="mt-3"><Feedback a={a} /></div>}
    </section>
  );
}

function ReadOnlyNote({ show }: { show: boolean }) {
  return show ? (
    <div className="mb-4 rounded-lg bg-ink/5 px-3 py-2 text-xs text-ink-2">Bu bilgileri görebilirsin; değiştirme yetkin yok.</div>
  ) : null;
}

function CardTab({ kisi, units, offices, yetki, edit, onChanged }: {
  kisi: ManagedEmployee;
  units: ManagedUnit[];
  offices: Offices["ofisler"];
  yetki: Yetkim;
  edit: boolean;
  onChanged: (k?: ManagedEmployee) => void;
}) {
  const [f, setF] = useState({
    ad_soyad: kisi.ad_soyad ?? "",
    eposta: kisi.eposta ?? "",
    birim_id: kisi.birim?.id ?? "",
    ofis_kodu: kisi.ofis_kodu ?? "",
    sehir: kisi.sehir ?? "",
  });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const a = useAction();
  const secenek = unitOptions(units, (u) => u.tur !== "SIRKET" && (u.id === kisi.birim?.id || can(yetki, "PERSONEL_DUZENLE", u.id)));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body: Record<string, unknown> = {};
    if (f.ad_soyad !== (kisi.ad_soyad ?? "")) body.ad_soyad = f.ad_soyad;
    if (f.eposta !== (kisi.eposta ?? "")) body.eposta = f.eposta;
    if (f.birim_id && f.birim_id !== kisi.birim?.id) body.birim_id = f.birim_id;
    if (f.ofis_kodu !== (kisi.ofis_kodu ?? "")) body.ofis_kodu = f.ofis_kodu || null;
    if (f.sehir !== (kisi.sehir ?? "")) body.sehir = f.sehir || null;
    if (Object.keys(body).length === 0) return;
    await a.run(async () => onChanged(await send<ManagedEmployee>("PATCH", `manage/employees/${kisi.id}`, body)), "Kaydedildi");
  };
  return (
    <form onSubmit={submit} className="space-y-4">
      <ReadOnlyNote show={!edit} />
      <Field label="Ad soyad">
        <Input required value={f.ad_soyad} disabled={!edit} onChange={(e) => set({ ad_soyad: e.target.value })} />
      </Field>
      <Field label="Şirket e-postası" hint="Giriş kimliği; değişirse kişi yeni adresle giriş yapar.">
        <Input required type="email" value={f.eposta} disabled={!edit} onChange={(e) => set({ eposta: e.target.value })} />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Birim" hint="Değişiklik bugünden geçerli.">
          <Select value={f.birim_id} disabled={!edit} onChange={(v) => set({ birim_id: v })} options={secenek} placeholder="—" />
        </Field>
        <Field label="Ofis">
          <Select value={f.ofis_kodu} disabled={!edit} onChange={(v) => set({ ofis_kodu: v })} options={offices.map((o) => ({ value: o.kod, label: o.ad }))} placeholder="Ofis yok (uzaktan)" />
        </Field>
      </div>
      <Field label="Şehir" hint="Saat dilimi Mesai sekmesindedir; şehir değişince orada şehrin dilimine tek tıkla geçilir.">
        <Select
          value={f.sehir}
          disabled={!edit}
          onChange={(v) => set({ sehir: v })}
          options={[...SEHIR_SECENEK, ...(f.sehir && !sehirBul(f.sehir) ? [{ value: f.sehir, label: f.sehir }] : [])]}
          placeholder="Belirtilmedi"
        />
      </Field>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 rounded-lg bg-ink/[0.03] p-3 text-sm">
        <dt className="text-ink-2">Personel no</dt>
        <dd className="font-mono text-xs leading-5">{kisi.crm_personel_id}</dd>
        <dt className="text-ink-2">Çalışma türü</dt>
        <dd>{CALISMA_TURU[kisi.calisma_turu]}</dd>
        <dt className="text-ink-2">{kisi.calisma_turu === "TAM_ZAMANLI" ? "İşe giriş" : "Başlangıç"}</dt>
        <dd>{tarihKisa(kisi.ise_giris ?? "") || "—"}</dd>
        {kisi.yonettigi.length > 0 && (
          <>
            <dt className="text-ink-2">Yöneticisi olduğu</dt>
            <dd>{kisi.yonettigi.map((y) => y.ad).join(", ")}</dd>
          </>
        )}
      </dl>
      <Feedback a={a} />
      {edit && (
        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={a.busy}>
            Kaydet
          </Button>
        </div>
      )}
    </form>
  );
}

function HoursTab({ kisi, mesai, mola, onChanged }: { kisi: ManagedEmployee; mesai: boolean; mola: boolean; onChanged: (k?: ManagedEmployee) => void }) {
  const [f, setF] = useState({
    calisma_turu: kisi.calisma_turu,
    esnek: kisi.esnek_mesai,
    mesai_baslangic: kisi.mesai_baslangic ?? "09:00",
    mesai_bitis: kisi.mesai_bitis ?? "18:00",
    calisma_gunleri: kisi.calisma_gunleri,
    saat_dilimi: kisi.saat_dilimi,
    gunluk_mola_dk: kisi.gunluk_mola_dk === null ? "" : String(kisi.gunluk_mola_dk),
  });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const a = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body: Record<string, unknown> = {};
    const serbest = f.calisma_turu !== "TAM_ZAMANLI";
    if (mesai && f.calisma_turu !== kisi.calisma_turu) body.calisma_turu = f.calisma_turu;
    if (mesai && serbest) {
      // Serbest uzmanın yalnızca saat dilimi kalır; mesai ve mola sunucuda boşaltılır.
      if (f.saat_dilimi !== kisi.saat_dilimi) body.saat_dilimi = f.saat_dilimi;
    } else if (mesai) {
      const bas = f.mesai_baslangic;
      const bit = f.mesai_bitis;
      if (bas !== kisi.mesai_baslangic || bit !== kisi.mesai_bitis) Object.assign(body, { mesai_baslangic: bas, mesai_bitis: bit });
      if (f.esnek !== kisi.esnek_mesai) body.esnek_mesai = f.esnek;
      if ([...f.calisma_gunleri].sort().join() !== [...kisi.calisma_gunleri].sort().join()) body.calisma_gunleri = f.calisma_gunleri;
      if (f.saat_dilimi !== kisi.saat_dilimi) body.saat_dilimi = f.saat_dilimi;
    }
    if (mola && !serbest) {
      const m = f.gunluk_mola_dk === "" ? null : Number(f.gunluk_mola_dk);
      if (m !== kisi.gunluk_mola_dk) body.gunluk_mola_dk = m;
    }
    if (Object.keys(body).length === 0) return;
    await a.run(async () => onChanged(await send<ManagedEmployee>("PATCH", `manage/employees/${kisi.id}`, body)), "Kaydedildi");
  };
  return (
    <form onSubmit={submit} className="space-y-5">
      <ReadOnlyNote show={!mesai} />
      <TurSecimi value={f.calisma_turu} disabled={!mesai} onChange={(v) => set({ calisma_turu: v })} />
      {f.calisma_turu !== "TAM_ZAMANLI" && kisi.calisma_turu === "TAM_ZAMANLI" && (
        <p className="-mt-2 text-xs text-ink-2">
          Kaydedince mesaisi, mola hakkı ve bugünden sonraki vardiyaları silinir. Kayıtlı bilgisayarı varsa önce Sistem → Cihazlar'dan silinmelidir.
          {f.calisma_turu === "PAZARLAMACI" && " Açık görev kartı ya da sonuçlanmamış iş beyanı varsa önce kapatılmalıdır."}
        </p>
      )}
      <TurNotu tur={f.calisma_turu} />
      <SaatDilimi kisi={kisi} value={f.saat_dilimi} disabled={!mesai} onChange={(v) => set({ saat_dilimi: v })} />
      {f.calisma_turu === "TAM_ZAMANLI" && (
        <>
          <section className="space-y-4 border-t border-hairline pt-5">
            <h3 className="text-sm font-semibold">Mesai</h3>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={f.esnek} disabled={!mesai} onChange={(e) => set({ esnek: e.target.checked })} />
              Esnek mesai (geç gelme ve erken çıkma uyarısı üretilmez)
            </label>
            <HoursFields v={f} set={set} disabled={!mesai} />
            {f.esnek && <p className="-mt-2 text-xs text-ink-2">Esnek mesaide saatler yalnızca beklenen süreyi belirler (ör. 09:00–18:00 günde 9 saat).</p>}
            <p className="text-xs text-ink-2">Belirli günler için farklı saat ya da vardiya izni Vardiyalar ekranından atanır.</p>
          </section>
          <section className="space-y-4 border-t border-hairline pt-5">
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <Coffee size={15} /> Mola
            </h3>
            <ReadOnlyNote show={!mola} />
            <Field
              label="Günlük mola hakkı (dk)"
              hint={
                kisi.gunluk_mola_dk === null
                  ? kisi.etkin_mola_dk === null
                    ? "Boş: birimlerinde de kural yok, sınır uygulanmıyor."
                    : `Boş: biriminden ${kisi.etkin_mola_dk} dk uygulanıyor.`
                  : "Kişiye özel. Boş bırakılırsa biriminin kuralı uygulanır."
              }
            >
              <Input type="number" min={0} max={480} value={f.gunluk_mola_dk} disabled={!mola} onChange={(e) => set({ gunluk_mola_dk: e.target.value })} />
            </Field>
            <p className="text-xs text-ink-2">
              Günlük mola bu süreyi aşarsa İstisnalar ekranında "Mola hakkı aşıldı" görünür ve yöneticiye bildirim gider. Öğle arası ofis ayarıdır,
              boşta sayılma eşiği birim ayarıdır (Birimler ve mola).
            </p>
          </section>
        </>
      )}
      <Feedback a={a} />
      {(mesai || mola) && (
        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={a.busy}>
            Kaydet
          </Button>
        </div>
      )}
    </form>
  );
}

/** Saat dilimi; kişinin şehri biliniyorsa ve dilimi farklıysa tek tıkla şehrinkine çevrilir. */
function SaatDilimi({ kisi, value, disabled, onChange }: { kisi: ManagedEmployee; value: string; disabled: boolean; onChange: (v: string) => void }) {
  const yer = kisi.sehir ? sehirBul(kisi.sehir) : undefined;
  return (
    <Field
      label="Saat dilimi"
      hint={
        yer && yer.saat_dilimi !== value && !disabled ? (
          <button type="button" className="text-accent underline-offset-2 hover:underline" onClick={() => onChange(yer.saat_dilimi)}>
            {yer.ad} saat dilimini kullan ({yer.saat_dilimi})
          </button>
        ) : (
          "IANA adı, ör. Europe/Istanbul, Europe/Berlin, America/New_York"
        )
      }
    >
      <Input value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

/** Unutulan şifre: yönetici geçici şifre verir, kişi ilk girişte kendi şifresini belirler. */
function PasswordReset({ kisi }: { kisi: ManagedEmployee }) {
  const [sifre, setSifre] = useState(randomPassword);
  const a = useAction();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void a.run(
      () => setPersonPassword(kisi.id, kisi.crm_personel_id, sifre),
      `Geçici şifre verildi: ${sifre}. Kişiye ilet; girişte kendi şifresini belirlemesi istenir. Kişiye bildirim gitti, işlem denetim kaydına yazıldı.`,
    );
  };
  return (
    <form onSubmit={submit} className="mt-6 space-y-3 border-t border-hairline pt-5">
      <Field label="Yeni geçici şifre" hint="Şifresini unutan ya da hiç şifresi olmayan kişi için. Eski şifresi ve açık oturumları hemen geçersiz olur.">
        <TemporaryPassword required value={sifre} onChange={setSifre} />
      </Field>
      <Feedback a={a} />
      <div className="flex justify-end">
        <Button type="submit" disabled={a.busy}>
          {a.busy ? "Kaydediliyor…" : "Şifreyi ver"}
        </Button>
      </div>
    </form>
  );
}

/**
 * İşten çıkarma: bugün ya da geçmiş bir gün hemen pasifleştirir; ileri bir gün planlanır (kişi o günün
 * sonuna kadar çalışır, plan iptal edilebilir). Sonuç kart sekmesinde bildirilir.
 */
function TerminateTab({ kisi, onDone }: { kisi: ManagedEmployee; onDone: (k: ManagedEmployee | undefined, mesaj: string) => void }) {
  const [ayrilis, setAyrilis] = useState(bugun());
  const [gerekce, setGerekce] = useState("");
  const [onay, setOnay] = useState(false);
  const a = useAction();
  const ad = kisi.ad_soyad ?? kisi.crm_personel_id;
  const ileri = ayrilis > bugun();

  if (kisi.aktif && kisi.ayrilis) {
    const iptal = () =>
      void a.run(async () => {
        const k = await send<ManagedEmployee | null>("DELETE", `manage/employees/${kisi.id}/terminate`);
        onDone(k && typeof k === "object" && "id" in k ? k : undefined, `${ad} için planlanan çıkış iptal edildi; çalışmaya devam ediyor.`);
      });
    return (
      <div className="space-y-4">
        <Notice tone="info">
          Ayrılacak: <strong>{tarihKisa(kisi.ayrilis)}</strong>. {ad} o günün sonuna kadar çalışmaya devam eder; ertesi gün panele ve ajana giriş
          yapamaz, ekip üyeliği kapanır.
        </Notice>
        <Feedback a={a} />
        <div className="flex justify-end">
          <Button disabled={a.busy} onClick={iptal}>
            Çıkışı iptal et
          </Button>
        </div>
      </div>
    );
  }

  const cikar = () =>
    void a.run(async () => {
      const k = await send<ManagedEmployee>("POST", `manage/employees/${kisi.id}/terminate`, { ayrilis, gerekce: gerekce || null });
      onDone(
        k,
        k.aktif
          ? `${ad} ${tarihKisa(ayrilis)} günü ayrılacak; o güne kadar çalışmaya devam eder. Planı “Çıkış planı” sekmesinden iptal edebilirsin.`
          : `${ad} işten çıkarıldı (ayrılış ${tarihKisa(ayrilis)}). Panele ve ajana artık giriş yapamaz.`,
      );
    });
  return (
    <div className="space-y-4">
      <Notice tone="info">
        Kişi ayrılış gününün sonunda pasifleşir: panele ve ajana giriş yapamaz, ajanının gönderdiği kayıtlar reddedilir, ekip üyeliği kapanır,
        verdiği vekaletler sona erer. Geçmiş verisi saklama süresi dolana kadar raporlarda kalır.
      </Notice>
      {kisi.yonettigi.length > 0 && (
        <Notice tone="critical">Önce yöneticisi olduğu birimlere yeni yönetici ata: {kisi.yonettigi.map((y) => y.ad).join(", ")}.</Notice>
      )}
      <Field label="Ayrılış tarihi" hint={ileri ? "İleri tarih: kişi o günün sonuna kadar çalışır; plan iptal edilebilir." : "Son çalışma günü. Bugün ya da geçmiş bir gün hemen uygulanır."}>
        <Input type="date" required value={ayrilis} onChange={(e) => setAyrilis(e.target.value)} />
      </Field>
      <Field label="Not (isteğe bağlı)" hint="Denetim kaydına yazılır.">
        <Input value={gerekce} maxLength={500} onChange={(e) => setGerekce(e.target.value)} />
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={onay} onChange={(e) => setOnay(e.target.checked)} />
        {kisi.ad_soyad} kişisinin işten çıkışını onaylıyorum.
      </label>
      <Feedback a={a} />
      <div className="flex justify-end">
        <Button
          variant="danger"
          disabled={!onay || !ayrilis || a.busy || kisi.yonettigi.length > 0}
          onClick={cikar}
        >
          <UserMinus size={15} /> {ileri ? "Çıkışı planla" : "İşten çıkar"}
        </Button>
      </div>
    </div>
  );
}

// ───────────────────────── Yetkiler (kişi) ─────────────────────────

function scopeText(s: { sirket: boolean; birimler: string[] }, units: ManagedUnit[]): string {
  if (s.sirket) return "Tüm şirket";
  const ad = new Map(units.map((u) => [u.id, u.ad]));
  // Alt birimleri açılmış listede yalnızca en üsttekileri göster.
  const set = new Set(s.birimler);
  const ust = new Map(units.map((u) => [u.id, u.ust_birim_id]));
  const tepe = s.birimler.filter((b) => !set.has(ust.get(b) ?? ""));
  return tepe.map((b) => ad.get(b) ?? "?").join(", ") + (s.birimler.length > tepe.length ? " (alt birimlerle)" : "");
}

function PermissionsTab({ kisi, yetki, units, edit }: { kisi: ManagedEmployee; yetki: Yetkim; units: ManagedUnit[]; edit: boolean }) {
  const etkin = useApi<EmpPerms>(`manage/employees/${kisi.id}/permissions`);
  const liste = useApi<Perms>(edit ? "manage/permissions" : null);
  const a = useAction();
  const [ver, setVer] = useState<{ tur: "sablon" | "yetki"; id: string; kapsam: string }>({ tur: "sablon", id: "", kapsam: kisi.birim?.id ?? "" });
  const reload = () => {
    etkin.reload();
    liste.reload();
  };
  const atamalar = liste.data?.atamalar.filter((x) => x.employee_id === kisi.id) ?? [];
  const kaldirilan = new Set(liste.data?.kaldirilanlar.filter((x) => x.employee_id === kisi.id).map((x) => x.yetki) ?? []);
  const sablonAd = new Map(liste.data?.sablonlar.map((s) => [s.id, s]) ?? []);
  const kapsamSecenek = [
    ...(can(yetki, "YETKI_VER", null) ? [{ value: "", label: "Tüm şirket" }] : []),
    ...unitOptions(units, (u) => can(yetki, "YETKI_VER", u.id)),
  ];
  const secilenYetkiler: Permission[] = ver.tur === "sablon" ? (sablonAd.get(ver.id)?.yetkiler ?? []) : ver.id ? [ver.id as Permission] : [];
  const kapsam = ver.kapsam || null;
  const verilemez = secilenYetkiler.filter((y) => !can(yetki, y, kapsam) || (kapsam !== null && YALNIZ_SIRKET.includes(y)));

  const grant = () =>
    a.run(async () => {
      await send("POST", "manage/permissions/assignments", {
        employee_id: kisi.id,
        ...(ver.tur === "sablon" ? { sablon_id: ver.id } : { yetki: ver.id }),
        birim_id: kapsam,
      });
      setVer((v) => ({ ...v, id: "" }));
      reload();
    }, "Yetki verildi");

  return (
    <div className="space-y-6">
      <Async state={etkin}>
        {(e) => (
          <div>
            <h3 className="mb-2 text-sm font-semibold">Etkin yetkiler</h3>
            {e.genel_mudur && <Notice tone="info">{kisi.genel_mudur ? "Ekibin sahibi" : "Yönetici"} her yetkiye şirket genelinde sahiptir; yetkileri tek tek değiştirilemez.</Notice>}
            <ul className="divide-y divide-hairline">
              {YETKILER.map((y) => {
                const s = e.yetkiler.find((x) => x.yetki === y);
                const kaldir = kaldirilan.has(y);
                return (
                  <li key={y} className="flex items-start gap-3 py-2.5">
                    {s ? <CheckCircle2 size={17} className="mt-0.5 shrink-0 text-good-ink" /> : <Circle size={17} className="mt-0.5 shrink-0 text-axis" />}
                    <div className="min-w-0 flex-1">
                      <div className={cx("text-sm", s ? "font-medium" : "text-ink-2")}>{YETKI[y].ad}</div>
                      <div className="text-xs text-ink-2">
                        {s ? `${scopeText(s, units)} · ${s.kaynaklar.map((k) => KAYNAK[k]).join(", ")}` : kaldir ? "Kaldırıldı (şablondan gelse bile etkisiz)" : YETKI[y].aciklama}
                      </div>
                    </div>
                    {edit && !e.genel_mudur && (s?.kaynaklar.some((k) => k === "SABLON" || k === "ROL") || kaldir) && can(yetki, y, kisi.birim?.id) && (
                      <Button
                        variant="ghost"
                        disabled={a.busy}
                        onClick={() =>
                          void a.run(async () => {
                            await send("PUT", "manage/permissions/revokes", { employee_id: kisi.id, yetki: y, kaldirildi: !kaldir });
                            reload();
                          })
                        }
                      >
                        {kaldir ? "Geri ver" : "Kaldır"}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </Async>

      {edit && liste.data && (
        <>
          <div>
            <h3 className="mb-2 text-sm font-semibold">Verilen şablon ve yetkiler</h3>
            {atamalar.length === 0 ? (
              <p className="text-sm text-ink-2">Henüz yok. Birim yöneticiliği ve genel müdürlükten gelen yetkiler kendiliğindendir.</p>
            ) : (
              <ul className="space-y-2">
                {atamalar.map((x) => (
                  <li key={x.id} className="flex items-center gap-3 rounded-lg bg-ink/[0.03] px-3 py-2">
                    {x.sablon_id ? <ShieldCheck size={16} className="text-accent" /> : <KeyRound size={16} className="text-accent" />}
                    <div className="min-w-0 flex-1 text-sm">
                      <div className="font-medium">{x.sablon_id ? (sablonAd.get(x.sablon_id)?.ad ?? "Şablon") : YETKI[x.yetki!].ad}</div>
                      <div className="text-xs text-ink-2">
                        {x.birim ? x.birim.ad : "Tüm şirket"} · {x.veren?.ad ?? "—"} · {zamanDamgasi(x.zaman)}
                      </div>
                    </div>
                    <button
                      aria-label="Geri al"
                      title="Geri al"
                      disabled={a.busy}
                      className="grid h-8 w-8 place-items-center rounded-lg text-ink-2 hover:bg-critical/10 hover:text-critical-ink"
                      onClick={() =>
                        void a.run(async () => {
                          await send("DELETE", `manage/permissions/assignments/${x.id}`);
                          reload();
                        }, "Geri alındı")
                      }
                    >
                      <Trash2 size={15} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="space-y-3 rounded-xl bg-ink/[0.03] p-4">
            <h3 className="text-sm font-semibold">Yetki ver</h3>
            <Segmented
              value={ver.tur}
              onChange={(t) => setVer((v) => ({ ...v, tur: t, id: "" }))}
              options={[
                { value: "sablon", label: "Şablon" },
                { value: "yetki", label: "Tek yetki" },
              ]}
            />
            <div className="grid grid-cols-2 gap-3">
              <Field label={ver.tur === "sablon" ? "Şablon" : "Yetki"}>
                <Select
                  value={ver.id}
                  onChange={(id) => setVer((v) => ({ ...v, id }))}
                  placeholder="Seç…"
                  options={
                    ver.tur === "sablon"
                      ? liste.data.sablonlar.map((s) => ({ value: s.id, label: s.ad }))
                      : YETKILER.filter((y) => canAny(yetki, y)).map((y) => ({ value: y, label: YETKI[y].ad }))
                  }
                />
              </Field>
              <Field label="Kapsam" hint="Birim seçilirse alt birimleri de kapsar.">
                <Select value={ver.kapsam} onChange={(k) => setVer((v) => ({ ...v, kapsam: k }))} options={kapsamSecenek} />
              </Field>
            </div>
            {secilenYetkiler.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {secilenYetkiler.map((y) => (
                  <Badge key={y} tone={verilemez.includes(y) ? "critical" : "info"}>
                    {YETKI[y].ad}
                  </Badge>
                ))}
              </div>
            )}
            {verilemez.length > 0 && (
              <p className="text-xs text-critical-ink">
                Kırmızı yetkileri bu kapsamda veremezsin: yalnızca sahip olduğun yetkiyi kendi kapsamında verebilirsin; İK, muhasebe ve sistem
                yönetimi yalnızca tüm şirket kapsamıyla verilir.
              </p>
            )}
            <Feedback a={a} />
            <div className="flex justify-end">
              <Button variant="primary" disabled={!ver.id || a.busy || verilemez.length > 0} onClick={() => void grant()}>
                <Plus size={15} /> Ver
              </Button>
            </div>
          </div>
        </>
      )}
      {!edit && <p className="text-xs text-ink-2">Yetki vermek için bu kişinin birimini kapsayan "Yetki ver" yetkin olmalı.</p>}
    </div>
  );
}

// ───────────────────────── Birimler ve mola ─────────────────────────

export function UnitsPage({ yetki }: { yetki: Yetkim }) {
  const units = useApi<Units>("manage/units");
  const offices = useApi<Offices>("manage/offices");
  const people = useApi<Employees>(canAny(yetki, "PERSONEL_GORUNTULE") ? "manage/employees" : null);
  const [secili, setSecili] = useState<ManagedUnit | null>(null);
  const [yeniUst, setYeniUst] = useState<string | null>(null);

  return (
    <>
      <PageHeader
        title="Birimler ve mola"
        description="Organizasyon, birim yöneticileri, günlük mola hakkı ve boşta sayılma eşiği; ofislerin öğle arası."
        bilgi={
          <>
            <p>
              Mola hakkı ve boşta eşiği üst birimden alt birimlere geçer: bir birimde boş bırakılan ayar en yakın tanımlı üst birimden gelir. Kişiye özel mola
              hakkı birimin kuralının yerine geçer.
            </p>
            <p>
              Birim yöneticisi biriminde ve alt birimlerinde personeli görür ve görev atar. Yöneticiyi, üst birimi kapsayan “Birimleri yönet” yetkisi olan
              değiştirir; en üstteki birimin yöneticisi ekibin sahibidir.
            </p>
          </>
        }
      >
        <RefreshButton onClick={units.reload} loading={units.loading} />
      </PageHeader>
      <div className="space-y-6">
        <Async state={units}>
          {(d) => (
            <Card title="Organizasyon">
              <UnitTree
                units={d.birimler}
                yetki={yetki}
                onSelect={setSecili}
                onAdd={(ust) => setYeniUst(ust)}
              />
            </Card>
          )}
        </Async>
        <Async state={offices}>{(o) => <LunchCard offices={o.ofisler} edit={can(yetki, "MOLA_DUZENLE", null)} onSaved={offices.reload} />}</Async>
      </div>
      {secili && units.data && (
        <UnitDrawer
          key={secili.id}
          unit={secili}
          units={units.data.birimler}
          people={people.data?.personel ?? []}
          yetki={yetki}
          onClose={() => setSecili(null)}
          onSaved={(u) => {
            setSecili(u);
            units.reload();
          }}
        />
      )}
      {yeniUst && units.data && (
        <NewUnitDrawer
          ust={units.data.birimler.find((u) => u.id === yeniUst)!}
          people={people.data?.personel ?? []}
          onClose={() => setYeniUst(null)}
          onSaved={() => {
            setYeniUst(null);
            units.reload();
          }}
        />
      )}
    </>
  );
}

const TUR = { SIRKET: "Şirket", DEPARTMAN: "Departman", EKIP: "Ekip" } as const;

function UnitTree({ units, yetki, onSelect, onAdd }: { units: ManagedUnit[]; yetki: Yetkim; onSelect: (u: ManagedUnit) => void; onAdd: (ust: string) => void }) {
  const byId = new Map(units.map((u) => [u.id, u]));
  const rows = unitOptions(units).map((o) => ({ u: byId.get(o.value)!, depth: o.label.length - o.label.trimStart().length }));
  return (
    <Table
      head={[
        "Birim",
        "Yönetici",
        <span className="inline-flex items-center gap-1">
          Kişi{" "}
          <Bilgi etiket="Kişi sayısı hakkında bilgi">
            Yalnızca doğrudan bu birime bağlı aktif çalışanlar sayılır; alt birimlerdeki kişiler dahil değildir.
          </Bilgi>
        </span>,
        <span className="inline-flex items-center gap-1">
          Günlük mola hakkı{" "}
          <Bilgi etiket="Günlük mola hakkı hakkında bilgi">
            <p>Birimdeki herkes için günün toplam mola sınırı; öğle arasında sayılan mola da bu toplama girer.</p>
            <p>Aşılırsa kişinin en yakın yöneticisine bildirim gider. Bu birimde ve üst birimlerinde tanım yoksa sınır yoktur.</p>
          </Bilgi>
        </span>,
        <span className="inline-flex items-center gap-1">
          Boşta eşiği{" "}
          <Bilgi etiket="Boşta eşiği hakkında bilgi">
            <p>
              Klavye ve fare bu süre boyunca kullanılmazsa, son girdiden itibaren geçen süre boşta sayılır. Video ya da sunum gibi ekranı açık tutan bir
              uygulama çalışırken boşta sayılmaz.
            </p>
            <p>Bu birimde ve üst birimlerinde tanım yoksa 15 dakika uygulanır.</p>
          </Bilgi>
        </span>,
        "",
      ]}
    >
      {rows.map(({ u, depth }) => (
        <tr key={u.id} {...tiklanirSatir(() => onSelect(u))}>
          <Td>
            <div className="flex items-center gap-2" style={{ paddingLeft: `${depth * 1.25}rem` }}>
              {u.tur === "SIRKET" ? <Building2 size={15} className="text-accent" /> : <Users size={15} className="text-ink-2" />}
              <span className="font-medium">{u.ad}</span>
              <span className="text-xs text-ink-2">{TUR[u.tur]}</span>
            </div>
          </Td>
          <Td>{u.yonetici?.ad ?? <span className="text-ink-2">—</span>}</Td>
          <Td className="tabular">{u.kisi_sayisi}</Td>
          <Td className="whitespace-nowrap">{u.gunluk_mola_dk === null ? <span className="text-ink-2">üst birimden</span> : `${u.gunluk_mola_dk} dk`}</Td>
          <Td className="whitespace-nowrap">{u.bosta_esigi_sn === null ? <span className="text-ink-2">üst birimden</span> : `${dk(u.bosta_esigi_sn)} dk`}</Td>
          <Td className="w-10">
            {can(yetki, "BIRIM_YONET", u.id) && u.tur !== "EKIP" && (
              <button
                title="Alt birim ekle"
                aria-label="Alt birim ekle"
                className="grid h-8 w-8 place-items-center rounded-lg text-ink-2 hover:bg-accent/10 hover:text-accent"
                onClick={(e) => {
                  e.stopPropagation();
                  onAdd(u.id);
                }}
              >
                <Plus size={15} />
              </button>
            )}
          </Td>
        </tr>
      ))}
    </Table>
  );
}

function UnitDrawer({ unit, units, people, yetki, onClose, onSaved }: {
  unit: ManagedUnit;
  units: ManagedUnit[];
  people: ManagedEmployee[];
  yetki: Yetkim;
  onClose: () => void;
  onSaved: (u: ManagedUnit) => void;
}) {
  const yonet = can(yetki, "BIRIM_YONET", unit.id);
  const yoneticiDegis = unit.ust_birim_id === null ? yetki.sahip : can(yetki, "BIRIM_YONET", unit.ust_birim_id);
  const mola = can(yetki, "MOLA_DUZENLE", unit.id);
  const [f, setF] = useState({
    ad: unit.ad,
    yonetici_id: unit.yonetici?.id ?? "",
    gunluk_mola_dk: unit.gunluk_mola_dk === null ? "" : String(unit.gunluk_mola_dk),
    bosta_dk: dk(unit.bosta_esigi_sn),
  });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const a = useAction();
  const kisiler = people.filter((p) => p.aktif).map((p) => ({ value: p.id, label: p.ad_soyad ?? p.crm_personel_id }));
  if (unit.yonetici && !kisiler.some((k) => k.value === unit.yonetici!.id)) kisiler.unshift({ value: unit.yonetici.id, label: unit.yonetici.ad ?? "—" });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body: Record<string, unknown> = {};
    if (yonet && f.ad !== unit.ad) body.ad = f.ad;
    if (yoneticiDegis && (f.yonetici_id || null) !== (unit.yonetici?.id ?? null)) body.yonetici_id = f.yonetici_id || null;
    if (mola) {
      const m = f.gunluk_mola_dk === "" ? null : Number(f.gunluk_mola_dk);
      if (m !== unit.gunluk_mola_dk) body.gunluk_mola_dk = m;
      const b = f.bosta_dk === "" ? null : Number(f.bosta_dk) * 60;
      if (b !== unit.bosta_esigi_sn) body.bosta_esigi_sn = b;
    }
    if (Object.keys(body).length === 0) return;
    await a.run(async () => onSaved(await send<ManagedUnit>("PATCH", `manage/units/${unit.id}`, body)), "Kaydedildi");
  };
  const ust = units.find((u) => u.id === unit.ust_birim_id);
  return (
    <Drawer open onClose={onClose} title={unit.ad} subtitle={`${TUR[unit.tur]}${ust ? ` · ${ust.ad} altında` : ""} · ${unit.kisi_sayisi} kişi`}>
      <form onSubmit={submit} className="space-y-4">
        {!yonet && !yoneticiDegis && !mola && <ReadOnlyNote show />}
        <Field label="Ad">
          <Input required value={f.ad} disabled={!yonet} onChange={(e) => set({ ad: e.target.value })} />
        </Field>
        <Field
          label="Yönetici"
          hint={
            unit.ust_birim_id === null
              ? "Şirketin yöneticisi genel müdürdür; yalnızca kendisi devredebilir."
              : "Yönetici birimindeki herkesi görür ve onaylarını alır. Değiştirmek için üst birimi kapsayan \"Birimleri yönet\" gerekir."
          }
        >
          <Select value={f.yonetici_id} disabled={!yoneticiDegis} onChange={(v) => set({ yonetici_id: v })} options={kisiler} placeholder="Yönetici yok" />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Günlük mola hakkı (dk)" hint="Boş: üst birimden.">
            <Input type="number" min={0} max={480} value={f.gunluk_mola_dk} disabled={!mola} onChange={(e) => set({ gunluk_mola_dk: e.target.value })} />
          </Field>
          <Field label="Boşta sayılma eşiği (dk)" hint="5–60; boş: üst birimden.">
            <Input type="number" min={5} max={60} value={f.bosta_dk} disabled={!mola} onChange={(e) => set({ bosta_dk: e.target.value })} />
          </Field>
        </div>
        <Feedback a={a} />
        {(yonet || yoneticiDegis || mola) && (
          <div className="flex justify-end">
            <Button type="submit" variant="primary" disabled={a.busy}>
              Kaydet
            </Button>
          </div>
        )}
      </form>
    </Drawer>
  );
}

function NewUnitDrawer({ ust, people, onClose, onSaved }: { ust: ManagedUnit; people: ManagedEmployee[]; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ ad: "", tur: (ust.tur === "SIRKET" ? "DEPARTMAN" : "EKIP") as "DEPARTMAN" | "EKIP", yonetici_id: "" });
  const a = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await a.run(() => send("POST", "manage/units", { ad: f.ad, tur: f.tur, ust_birim_id: ust.id, yonetici_id: f.yonetici_id || null }))) onSaved();
  };
  return (
    <Drawer open onClose={onClose} title="Birim aç" subtitle={`${ust.ad} altında`}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="Ad">
          <Input required autoFocus value={f.ad} onChange={(e) => setF({ ...f, ad: e.target.value })} />
        </Field>
        <FieldGroup label="Tür">
          <Segmented
            value={f.tur}
            onChange={(tur) => setF({ ...f, tur })}
            options={[
              { value: "DEPARTMAN", label: "Departman" },
              { value: "EKIP", label: "Ekip" },
            ]}
          />
        </FieldGroup>
        <Field label="Yönetici">
          <Select
            value={f.yonetici_id}
            onChange={(v) => setF({ ...f, yonetici_id: v })}
            options={people.filter((p) => p.aktif).map((p) => ({ value: p.id, label: p.ad_soyad ?? p.crm_personel_id }))}
            placeholder="Sonra atanacak"
          />
        </Field>
        <Feedback a={a} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Vazgeç
          </Button>
          <Button type="submit" variant="primary" disabled={a.busy}>
            Birimi aç
          </Button>
        </div>
      </form>
    </Drawer>
  );
}

function LunchCard({ offices, edit, onSaved }: { offices: Offices["ofisler"]; edit: boolean; onSaved: () => void }) {
  return (
    <Card
      title="Ofis öğle araları"
      bilgi={
        <>
          <p>
            Bu pencerede başlayan ve 30 dakikadan uzun süren ilk “bilgisayar başında değil” aralığı kişiye sorulmadan mola sayılır; kişi bunu akşam
            raporunda değiştirebilir. Bu süre günlük mola hakkına da girer.
          </p>
          <p>Yarım gün izin öğle arasından bölünür; öğle arası tanımlı değilse gün 13:00'te bölünür.</p>
        </>
      }
    >
      {offices.length === 0 ? (
        <Empty title="Ofis yok" />
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {offices.map((o) => (
            <LunchRow key={o.kod} office={o} edit={edit} onSaved={onSaved} />
          ))}
        </div>
      )}
      {!edit && <p className="mt-3 text-xs text-ink-2">Öğle arasını şirket genelinde "Mola kurallarını belirle" yetkisi olan değiştirir.</p>}
    </Card>
  );
}

function LunchRow({ office, edit, onSaved }: { office: Offices["ofisler"][number]; edit: boolean; onSaved: () => void }) {
  const [bas, setBas] = useState(office.ogle_baslangic ?? "");
  const [bit, setBit] = useState(office.ogle_bitis ?? "");
  const a = useAction();
  const degisti = bas !== (office.ogle_baslangic ?? "") || bit !== (office.ogle_bitis ?? "");
  return (
    <div className="rounded-lg bg-ink/[0.03] p-3">
      <div className="mb-2 flex items-center gap-2 text-sm font-medium">
        <Building2 size={15} className="text-ink-2" /> {office.ad}
        <span className="text-xs font-normal text-ink-2">{office.saat_dilimi}</span>
      </div>
      <div className="flex items-end gap-2">
        <Field label="Başlangıç" className="flex-1">
          <Input type="time" value={bas} disabled={!edit} onChange={(e) => setBas(e.target.value)} />
        </Field>
        <Field label="Bitiş" className="flex-1">
          <Input type="time" value={bit} disabled={!edit} onChange={(e) => setBit(e.target.value)} />
        </Field>
        {edit && (
          <Button
            variant="primary"
            disabled={!degisti || a.busy}
            onClick={() =>
              void a.run(async () => {
                await send("PATCH", `manage/offices/${encodeURIComponent(office.kod)}`, { ogle_baslangic: bas || null, ogle_bitis: bit || null });
                onSaved();
              }, "Kaydedildi")
            }
          >
            Kaydet
          </Button>
        )}
      </div>
      <div className="mt-2">
        <Feedback a={a} />
      </div>
    </div>
  );
}

// ───────────────────────── Yetki şablonları ─────────────────────────

export function PermissionsPage({ yetki }: { yetki: Yetkim }) {
  const state = useApi<Perms>("manage/permissions");
  const people = useApi<Employees>(canAny(yetki, "PERSONEL_GORUNTULE") ? "manage/employees" : null);
  const units = useApi<Units>("manage/units");
  const yonet = can(yetki, "YETKI_VER", null);
  const [duzenle, setDuzenle] = useState<PermissionTemplate | "yeni" | null>(null);

  return (
    <>
      <PageHeader
        title="Yetkiler"
        description="Rol şablonları ve kimin hangi yetkiye sahip olduğu. Kişiye yetki vermek için Personel ekranında kişiyi açıp Yetkiler sekmesini kullan."
        bilgi={
          <>
            <p>
              Kişinin yetkileri şu kaynakların toplamıdır: genel müdürlük (her yetki), birim yöneticiliği (yönettiği birimlerde personeli görme ve görev
              atama), CRM rolü (İK, muhasebe, sistem yönetimi), şablonlar ve kişiye özel tek yetkiler.
            </p>
            <p>
              Şablon bir yetki paketidir: değiştirilince onu taşıyan herkes hemen etkilenir, silinince atamaları da kalkar. Tek yetki yalnızca verildiği kişiyi
              etkiler. Birim kapsamı alt birimleri de kapsar; İK, muhasebe, sistem yönetimi ve pazarlama yalnızca tüm şirket kapsamıyla verilir.
            </p>
            <p>
              Kişinin Yetkiler sekmesindeki “Kaldır”, şablondan ya da CRM rolünden gelen yetkiyi o kişi için etkisiz kılar; birim yöneticiliğinden ve genel
              müdürlükten gelen yetki kaldırılamaz. Kimse kendi yetkisini değiştiremez.
            </p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
        {yonet && (
          <Button variant="primary" onClick={() => setDuzenle("yeni")}>
            <Plus size={15} /> Şablon
          </Button>
        )}
      </PageHeader>
      <Async state={state}>
        {(d) => (
          <div className="space-y-6">
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {d.sablonlar.map((s) => {
                const kac = new Set(d.atamalar.filter((x) => x.sablon_id === s.id).map((x) => x.employee_id)).size;
                return (
                  <Card key={s.id}>
                    <div className="flex items-start gap-3">
                      <div className="grid h-9 w-9 place-items-center rounded-lg bg-accent/12 text-accent">
                        <ShieldCheck size={17} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="font-medium">{s.ad}</div>
                        <div className="text-xs text-ink-2">{s.aciklama ?? "—"}</div>
                      </div>
                      {yonet && (
                        <Button variant="ghost" onClick={() => setDuzenle(s)}>
                          Düzenle
                        </Button>
                      )}
                    </div>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {s.yetkiler.map((y) => (
                        <Badge key={y} tone="neutral">
                          {YETKI[y].ad}
                        </Badge>
                      ))}
                    </div>
                    <div className="mt-3 text-xs text-ink-2">{kac} kişide</div>
                  </Card>
                );
              })}
            </div>
            <Card
              title="Verilen yetkiler"
              bilgi={
                <>
                  <p>
                    Yalnızca şablon ve tek yetki atamaları listelenir; birim yöneticiliğinden, genel müdürlükten ve CRM rolünden gelen yetkiler burada görünmez.
                  </p>
                  <p>
                    Liste, “Yetki ver” yetkinin kapsadığı aktif kişilerle sınırlıdır. Kişinin bütün etkin yetkileri Personel ekranında, Yetkiler sekmesindedir.
                  </p>
                </>
              }
            >
              {d.atamalar.length === 0 ? (
                <Empty title="Henüz kimseye yetki verilmedi">Personel ekranında kişiyi açıp Yetkiler sekmesinden şablon ya da tek yetki ver.</Empty>
              ) : (
                <Table head={["Kişi", "Şablon / yetki", "Kapsam", "Veren", "Zaman"]}>
                  {d.atamalar.map((x) => {
                    const p = people.data?.personel.find((k) => k.id === x.employee_id);
                    return (
                      <tr key={x.id}>
                        <Td className="font-medium">{p?.ad_soyad ?? x.employee_id.slice(0, 8)}</Td>
                        <Td>{x.sablon_id ? (d.sablonlar.find((s) => s.id === x.sablon_id)?.ad ?? "Şablon") : YETKI[x.yetki!].ad}</Td>
                        <Td>{x.birim?.ad ?? "Tüm şirket"}</Td>
                        <Td className="text-ink-2">{x.veren?.ad ?? "—"}</Td>
                        <Td className="whitespace-nowrap text-ink-2">{zamanDamgasi(x.zaman)}</Td>
                      </tr>
                    );
                  })}
                </Table>
              )}
              {d.kaldirilanlar.length > 0 && (
                <p className="mt-3 text-xs text-ink-2">
                  Kaldırılan yetkiler:{" "}
                  {d.kaldirilanlar
                    .map((k) => `${people.data?.personel.find((p) => p.id === k.employee_id)?.ad_soyad ?? "?"} — ${YETKI[k.yetki].ad}`)
                    .join("; ")}
                </p>
              )}
            </Card>
          </div>
        )}
      </Async>
      {duzenle && units.data && (
        <TemplateDrawer
          sablon={duzenle === "yeni" ? null : duzenle}
          yetki={yetki}
          onClose={() => setDuzenle(null)}
          onSaved={() => {
            setDuzenle(null);
            state.reload();
          }}
        />
      )}
    </>
  );
}

function TemplateDrawer({ sablon, yetki, onClose, onSaved }: { sablon: PermissionTemplate | null; yetki: Yetkim; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ ad: sablon?.ad ?? "", aciklama: sablon?.aciklama ?? "", yetkiler: sablon?.yetkiler ?? ([] as Permission[]) });
  const a = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { ad: f.ad, aciklama: f.aciklama || null, yetkiler: f.yetkiler };
    if (await a.run(() => (sablon ? send("PATCH", `manage/permission-templates/${sablon.id}`, body) : send("POST", "manage/permission-templates", body)))) onSaved();
  };
  return (
    <Drawer open onClose={onClose} title={sablon ? `Şablon: ${sablon.ad}` : "Yeni şablon"} subtitle="Şablon değişikliği onu taşıyan herkesi hemen etkiler.">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Ad">
          <Input required value={f.ad} onChange={(e) => setF({ ...f, ad: e.target.value })} />
        </Field>
        <Field label="Açıklama">
          <Input value={f.aciklama} onChange={(e) => setF({ ...f, aciklama: e.target.value })} />
        </Field>
        <fieldset className="space-y-1">
          <legend className="mb-1.5 text-sm font-medium">Yetkiler</legend>
          {YETKILER.map((y) => (
            <label key={y} className={cx("flex items-start gap-3 rounded-lg px-2 py-1.5 hover:bg-ink/[0.03]", !can(yetki, y, null) && "opacity-50")}>
              <input
                type="checkbox"
                className="mt-1"
                disabled={!can(yetki, y, null)}
                checked={f.yetkiler.includes(y)}
                onChange={(e) => setF({ ...f, yetkiler: e.target.checked ? [...f.yetkiler, y] : f.yetkiler.filter((x) => x !== y) })}
              />
              <span>
                <span className="block text-sm">{YETKI[y].ad}</span>
                <span className="block text-xs text-ink-2">{YETKI[y].aciklama}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <Feedback a={a} />
        <div className="flex items-center justify-between gap-2">
          {sablon ? (
            <Button
              variant="ghost"
              disabled={a.busy}
              onClick={() =>
                void a.run(() => send("DELETE", `manage/permission-templates/${sablon.id}`)).then((ok) => ok && onSaved())
              }
            >
              <Trash2 size={15} /> Sil
            </Button>
          ) : (
            <span />
          )}
          <Button type="submit" variant="primary" disabled={a.busy}>
            Kaydet
          </Button>
        </div>
      </form>
    </Drawer>
  );
}

// ───────────────────────── Görevler ─────────────────────────

export function TasksPage({ yetki }: { yetki: Yetkim }) {
  const [durum, setDurum] = useState<"ACIK" | "TAMAMLANDI">("ACIK");
  const state = useApi<Tasks>(`tasks?durum=${durum}`);
  const people = useApi<Employees>(canAny(yetki, "PERSONEL_GORUNTULE") ? "manage/employees" : null);
  const kisiler = useMemo(
    () =>
      (people.data?.personel ?? [])
        // Pazarlamacıya görev kartı atanmaz (sunucu da reddeder).
        .filter((p) => p.calisma_turu !== "PAZARLAMACI" && (p.id === yetki.employee_id || can(yetki, "GOREV_ATA", p.birim?.id)))
        .map((p) => ({ value: p.id, label: p.id === yetki.employee_id ? `${p.ad_soyad} (ben)` : (p.ad_soyad ?? p.crm_personel_id) })),
    [people.data, yetki],
  );
  // Serbest uzmanlar (sabit ücret yalnızca onların kartına konur); personel listesi görülemiyorsa bilinmez (null).
  const serbestler = useMemo(
    () => (people.data ? new Set(people.data.personel.filter((p) => p.calisma_turu === "SERBEST").map((p) => p.id)) : null),
    [people.data],
  );
  // Dış pazarlamacının onaylı satışları (iç ekibe bağlama): kart açılırken satışa bağlanabilir.
  const satislar = useApi<z.infer<typeof SalesResponse>>(canAny(yetki, "GOREV_ATA") || can(yetki, "PAZARLAMA") ? "marketing/sales?gorevsiz=true" : null);
  const satisSecenek = (satislar.data?.satislar ?? []).map((s) => ({
    value: s.id,
    label: `${s.musteri.unvan} — ${s.is.ad}${s.birim?.ad ? ` (${s.birim.ad})` : ""}`,
  }));
  const [f, setF] = useState({ baslik: "", atanan_id: "", story_point: "", ucret: "", para_birimi: "USD", satis_id: hashParam("satis") ?? "" });
  const secSatis = (v: string) => {
    const s = satislar.data?.satislar.find((x) => x.id === v);
    setF({ ...f, satis_id: v, baslik: f.baslik || (s ? `${s.musteri.unvan} — ${s.is.ad}` : "") });
  };
  const ucretli = Boolean(f.atanan_id) && (serbestler?.has(f.atanan_id) ?? false);
  const tutar = Number(f.ucret.replace(",", "."));
  const a = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await a.run(
      () =>
        send("POST", "tasks", {
          id: crypto.randomUUID(),
          baslik: f.baslik,
          ...(f.atanan_id ? { atanan_id: f.atanan_id } : {}),
          ...(f.atanan_id && f.story_point ? { story_point: Number(f.story_point) } : {}),
          ...(ucretli && f.ucret ? { sabit_ucret: { tutar, para_birimi: f.para_birimi } } : {}),
          ...(f.satis_id ? { satis_id: f.satis_id } : {}),
        }),
      "Görev atandı; kişiye bildirim gitti",
    );
    if (ok) {
      setF({ ...f, baslik: "", story_point: "", ucret: "", satis_id: "" });
      state.reload();
      if (f.satis_id) satislar.reload();
    }
  };
  return (
    <>
      <PageHeader
        title="Görevler"
        description="Kendine ya da yetkinin kapsamındaki kişilere görev ata. Atanan kişi görevi ajanın Planım ekranında görür. Story point'i kartı atayan belirler; kişi kendi kartının puanını belirlemez. Serbest uzmanın kartına iş başına sabit ücret konabilir: teslim onaylanınca hakedişine girer, o kartın saati ayrıca ödenmez; kartta onay bekleyen ya da onaylanan beyan varken değişmez."
        bilgi={
          <>
            <p>Görevi atanan, açan, atananın ekip arkadaşları ve yönetici zinciri (vekalet dahil) görür; İK görmez.</p>
            <p>
              Serbest uzmanın ve Açık Görevin kartı “Tamamla” ile kapanmaz: teslim iş beyanında onaylanınca kendiliğinden tamamlanır. Pazarlamacıya görev
              kartı atanmaz.
            </p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Card className="mb-6" title="Görev ata">
        <form onSubmit={submit} className="grid items-end gap-3 md:grid-cols-[1fr_14rem_7rem_13rem_auto]">
          <Field label="Görev">
            <Input required maxLength={200} value={f.baslik} placeholder="Ör. Müşteri teklifini hazırla" onChange={(e) => setF({ ...f, baslik: e.target.value })} />
          </Field>
          <Field label="Kime">
            <Select value={f.atanan_id} onChange={(v) => setF({ ...f, atanan_id: v, story_point: v ? f.story_point : "" })} options={kisiler.filter((k) => k.value !== yetki.employee_id)} placeholder="Kendime" />
          </Field>
          <Field label="Story point">
            <Select value={f.story_point} disabled={!f.atanan_id} onChange={(v) => setF({ ...f, story_point: v })} options={SP_SECENEK} placeholder="—" />
          </Field>
          <Field label="Sabit ücret" hint={f.atanan_id && !ucretli ? "Yalnızca serbest uzmana" : undefined}>
            <div className="flex gap-1.5">
              <Input inputMode="decimal" disabled={!ucretli} value={f.ucret} placeholder="—" onChange={(e) => setF({ ...f, ucret: e.target.value })} />
              <div className="w-24 shrink-0">
                <Select value={f.para_birimi} disabled={!ucretli} onChange={(v) => setF({ ...f, para_birimi: v })} options={PARA_SECENEK} />
              </div>
            </div>
          </Field>
          <Button type="submit" variant="primary" disabled={a.busy || (ucretli && Boolean(f.ucret) && !(tutar > 0))}>
            <Plus size={15} /> Ata
          </Button>
        </form>
        {satisSecenek.length > 0 && (
          <div className="mt-3 max-w-xl">
            <Field label="Pazarlamacının satışı (isteğe bağlı)" hint="Kart satışa bağlanır; pazarlamacı işin durumunu görür. Her satışa bir kart.">
              <Select value={f.satis_id} onChange={secSatis} options={satisSecenek} placeholder="Satışa bağlama" />
            </Field>
          </div>
        )}
        <div className="mt-3">
          <Feedback a={a} />
        </div>
      </Card>
      <div className="mb-4">
        <Segmented
          value={durum}
          onChange={setDurum}
          options={[
            { value: "ACIK", label: "Açık" },
            { value: "TAMAMLANDI", label: "Tamamlanan" },
          ]}
        />
      </div>
      <Async state={state}>
        {(d) => (
          <Card>
            {d.gorevler.length === 0 ? (
              <Empty title={durum === "ACIK" ? "Açık görev yok" : "Tamamlanan görev yok"} />
            ) : (
              <Table
                head={[
                  "Görev",
                  <span className="inline-flex items-center gap-1">
                    SP{" "}
                    <Bilgi etiket="Story point hakkında bilgi">
                      <p>
                        Tamamlanan kartın her story point'i atanan kişiye {BP_KURALI.story_point} Başarı Puanı ve hakedişinde {SP_PRIMI_USD} USD prim
                        kazandırır; sabit ücretli kartta prim ödenmez, puan yine sayılır.
                      </p>
                      <p>Teslimi onaylanan kartın ve Açık Görev kartının puanı değişmez.</p>
                    </Bilgi>
                  </span>,
                  <span className="inline-flex items-center gap-1">
                    Sabit ücret{" "}
                    <Bilgi etiket="Sabit ücret hakkında bilgi">
                      Açık Görev kartına konmaz; onun ücreti ilandaki ödüldür. Atanan kişi kendi kartının ücretini değiştiremez. Ücretli kartı serbest uzman
                      olmayan birine atamadan önce ücreti kaldır.
                    </Bilgi>
                  </span>,
                  "Atanan",
                  "Açan",
                  "Açılış",
                  "",
                ]}
              >
                {d.gorevler.map((g) => (
                  <tr key={g.id}>
                    <Td className="font-medium">
                      {g.baslik} {g.acik_gorev_id && <Badge tone="warning">Açık görev</Badge>}
                    </Td>
                    <Td className="w-28">
                      <TaskSp g={g} me={yetki.employee_id} onDone={state.reload} />
                    </Td>
                    <Td className="whitespace-nowrap">
                      <TaskUcret g={g} me={yetki.employee_id} serbest={serbestler?.has(g.atanan.employee_id) ?? true} onDone={state.reload} />
                    </Td>
                    <Td>{g.atanan.ad_soyad ?? g.atanan.crm_personel_id}</Td>
                    <Td className="text-ink-2">{g.olusturan.ad_soyad ?? g.olusturan.crm_personel_id}</Td>
                    <Td className="whitespace-nowrap text-ink-2">{zamanDamgasi(g.olusturma_zamani)}</Td>
                    <Td className="w-32 text-right">
                      {g.duzenlenebilir && g.durum === "ACIK" && (
                        <TaskDone id={g.id} onDone={state.reload} />
                      )}
                      {g.durum === "TAMAMLANDI" && <Badge tone="good" icon={<CheckCircle2 size={12} />}>Tamamlandı</Badge>}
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

const SP_SECENEK = STORY_POINTS.map((n) => ({ value: String(n), label: `${n} SP` }));
const PARA_SECENEK = PARA_BIRIMLERI.map((p) => ({ value: p, label: p }));

/**
 * Kartın sabit ücreti (iş başına ücret): yalnızca serbest uzmanın kartı; atanan kişi değiştiremez, Açık Görev kartına
 * konmaz. Kartta onay bekleyen ya da onaylanan beyan varsa sunucu reddeder (ücret iş başlamadan anlaşılır).
 */
function TaskUcret({ g, me, serbest, onDone }: { g: Tasks["gorevler"][number]; me: string; serbest: boolean; onDone: () => void }): ReactNode {
  const a = useAction();
  const [acik, setAcik] = useState(false);
  const [f, setF] = useState({ tutar: "", para_birimi: "USD" });
  const kilitli = !g.duzenlenebilir || g.atanan.employee_id === me || g.acik_gorev_id !== null || g.teslim_onaylandi || g.durum !== "ACIK" || !serbest;
  const goster = g.sabit_ucret ? <UcretRozeti u={g.sabit_ucret} /> : <span className="text-ink-2">—</span>;
  if (kilitli) return goster;
  const kaydet = (sabit_ucret: { tutar: number; para_birimi: string } | null) =>
    void a.run(() => send("PATCH", `tasks/${g.id}`, { sabit_ucret })).then((ok) => {
      if (!ok) return;
      setAcik(false);
      onDone();
    });
  const tutar = Number(f.tutar.replace(",", "."));
  if (!acik) {
    return (
      <div className="flex items-center gap-1.5">
        {goster}
        <Button
          variant="ghost"
          aria-label="Sabit ücreti düzenle"
          onClick={() => {
            setF(g.sabit_ucret ? { tutar: String(g.sabit_ucret.tutar).replace(".", ","), para_birimi: g.sabit_ucret.para_birimi } : { tutar: "", para_birimi: "USD" });
            setAcik(true);
          }}
        >
          <Pencil size={13} />
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        <div className="w-24">
          <Input inputMode="decimal" value={f.tutar} placeholder="Tutar" onChange={(e) => setF({ ...f, tutar: e.target.value })} />
        </div>
        <div className="w-20">
          <Select value={f.para_birimi} onChange={(v) => setF({ ...f, para_birimi: v })} options={PARA_SECENEK} />
        </div>
        <Button variant="primary" disabled={a.busy || !(tutar > 0)} onClick={() => kaydet({ tutar, para_birimi: f.para_birimi })}>
          Kaydet
        </Button>
        {g.sabit_ucret && (
          <Button disabled={a.busy} onClick={() => kaydet(null)}>
            Kaldır
          </Button>
        )}
        <Button variant="ghost" onClick={() => setAcik(false)}>
          Vazgeç
        </Button>
      </div>
      {g.sabit_ucret && <div className="text-xs text-ink-2">Şu an {para(g.sabit_ucret.tutar, g.sabit_ucret.para_birimi)}</div>}
      {a.error && <div className="text-xs text-critical-ink">{a.error}</div>}
    </div>
  );
}

/** Kartın puanı: atanan kişi değiştiremez; Açık Görev kartında ve teslimi onaylanan kartta kilitli. */
function TaskSp({ g, me, onDone }: { g: Tasks["gorevler"][number]; me: string; onDone: () => void }): ReactNode {
  const a = useAction();
  const kilitli = !g.duzenlenebilir || g.atanan.employee_id === me || g.acik_gorev_id !== null || g.teslim_onaylandi || g.durum !== "ACIK";
  if (kilitli) return g.story_point === null ? <span className="text-ink-2">—</span> : <SpRozeti sp={g.story_point} />;
  return (
    <div>
      <Select
        value={g.story_point === null ? "" : String(g.story_point)}
        disabled={a.busy}
        placeholder="—"
        options={SP_SECENEK}
        onChange={(v) => void a.run(() => send("PATCH", `tasks/${g.id}`, { story_point: v ? Number(v) : null })).then((ok) => ok && onDone())}
      />
      {a.error && <div className="text-xs text-critical-ink">{a.error}</div>}
    </div>
  );
}

function TaskDone({ id, onDone }: { id: string; onDone: () => void }): ReactNode {
  const a = useAction();
  return (
    <Button variant="ghost" disabled={a.busy} onClick={() => void a.run(() => send("PATCH", `tasks/${id}`, { durum: "TAMAMLANDI" })).then((ok) => ok && onDone())}>
      <CheckCircle2 size={15} /> Tamamla
    </Button>
  );
}
