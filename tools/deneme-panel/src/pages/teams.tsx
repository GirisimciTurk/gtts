import type { Team, TeamChange, TeamDetail, TeamMember, TeamsResponse } from "@gtts/api";
import { Crown, Lock, LockOpen, Monitor, Plus, Search, ShieldCheck } from "lucide-react";
import { useState, type FormEvent } from "react";
import { changeTeam, getTeam, getTeams, openCompany, useRequest, type Me } from "../api";
import { Feedback, useAction } from "../components/action";
import { Async, Avatar, Badge, Button, Card, Drawer, Empty, Field, Input, Notice, PageHeader, RefreshButton, Segmented, Stat, Table, Td, tiklanirSatir } from "../components/ui";
import { goreli, tarihYilli, yerelTarih } from "../format";
import { git } from "../nav";
import { CreateCompany } from "./company";

/**
 * All teams (16 Dec 2026 decision), only for the EKYP management account opened from the EKYP admin panel: who runs
 * each team, how big it is and whether it is in use. Working hours stay with the team; to see them the account has to
 * be a member of it.
 */
const loadTeams = () => getTeams();
type Suzgec = "hepsi" | "etkin" | "askida";

const sonGorulme = (z: string | null) => (z ? goreli(z) : "Hiç bağlanmadı");

export function TeamsPage({ me, reloadMe }: { me: Me; reloadMe: () => void }) {
  const state = useRequest<TeamsResponse>("ekipler", loadTeams);
  const [ara, setAra] = useState("");
  const [suzgec, setSuzgec] = useState<Suzgec>("hepsi");
  const [secili, setSecili] = useState<string | null>(null);
  const [yeni, setYeni] = useState(false);
  const uygun = (e: Team) => {
    const q = ara.trim().toLocaleLowerCase("tr");
    if (suzgec !== "hepsi" && (suzgec === "askida") !== (e.askiya_alinma !== null)) return false;
    return !q || [e.ad, e.sahip?.ad, e.sahip?.eposta].some((v) => v?.toLocaleLowerCase("tr").includes(q));
  };
  return (
    <>
      <PageHeader
        title="Bütün ekipler"
        description="SyncHUB'da kurulan ekip ve şirketler: kim yönetiyor, kaç kişi, kullanılıyor mu."
        bilgi={
          <>
            <p>Buradan bir ekibin adını, yöneticilerini ve sahibini değiştirebilir, ekibi askıya alabilirsin. Yaptığın değişiklik ekibin denetim kaydına “EKYP yönetimi” olarak yazılır.</p>
            <p>Çalışma saatleri burada görünmez: o kayıtların sahibi ekibin kendisidir. Üyesi olduğun ekibin saatlerini ekibi açınca görürsün.</p>
          </>
        }
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
        <Button variant="primary" onClick={() => setYeni(true)}>
          <Plus size={15} /> Ekip kur
        </Button>
      </PageHeader>
      <Async state={state}>
        {(d) => {
          const liste = d.ekipler.filter(uygun);
          const askida = d.ekipler.filter((e) => e.askiya_alinma).length;
          const toplam = (f: (e: Team) => number) => d.ekipler.reduce((n, e) => n + f(e), 0);
          return (
            <div className="space-y-5">
              <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                <Stat label="Ekip ve şirket" value={d.ekipler.length} hint={askida ? `${askida} tanesi askıda` : undefined} tone="warning" />
                <Stat label="Ekiplerdeki kişi" value={toplam((e) => e.kisi)} />
                <Stat label="Bağlı bilgisayar" value={toplam((e) => e.cihaz)} />
                <Stat label="Tek başına kullanan" value={d.kisisel_alan} hint="Kişisel alanlar yalnızca sayılır" />
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <Segmented<Suzgec>
                  value={suzgec}
                  onChange={setSuzgec}
                  options={[
                    { value: "hepsi", label: "Hepsi" },
                    { value: "etkin", label: "Açık" },
                    { value: "askida", label: "Askıda" },
                  ]}
                />
                <div className="relative w-full max-w-xs">
                  <Search size={15} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-2" />
                  <Input aria-label="Ekip ara" placeholder="Ekip ya da sahibi" value={ara} onChange={(e) => setAra(e.target.value)} className="pl-9" />
                </div>
              </div>
              <Card>
                {liste.length === 0 ? (
                  <Empty title="Ekip bulunamadı" />
                ) : (
                  <Table stack head={["Ekip", "Sahibi", "Kişi", "Bilgisayar", "Son bağlantı"]}>
                    {liste.map((e) => (
                      <tr key={e.id} {...tiklanirSatir(() => setSecili(e.id))}>
                        <Td>
                          <div className="flex flex-wrap items-center gap-2 font-medium">
                            {e.ad}
                            {e.id === me.sirket_id && <Badge tone="info">Açık olan</Badge>}
                            {e.askiya_alinma && <Badge tone="warning">Askıda</Badge>}
                          </div>
                          <div className="text-xs text-ink-2">Kuruluş: {tarihYilli(yerelTarih(e.kurulus))}</div>
                        </Td>
                        <Td>
                          {e.sahip ? (
                            <>
                              <div>{e.sahip.ad ?? "—"}</div>
                              <div className="text-xs text-ink-2">{e.sahip.eposta}</div>
                            </>
                          ) : (
                            <Badge tone="warning">Sahibi yok</Badge>
                          )}
                        </Td>
                        <Td label="Kişi">
                          {e.kisi}
                          {e.davet > 0 && <span className="text-xs text-ink-2"> · {e.davet} davet bekliyor</span>}
                        </Td>
                        <Td label="Bilgisayar">{e.cihaz}</Td>
                        <Td label="Son bağlantı" className="whitespace-nowrap text-ink-2">{sonGorulme(e.son_baglanti)}</Td>
                      </tr>
                    ))}
                  </Table>
                )}
              </Card>
            </div>
          );
        }}
      </Async>
      {secili && (
        <TeamDrawer
          key={secili}
          id={secili}
          me={me}
          onClose={() => setSecili(null)}
          onChanged={() => {
            state.reload();
            reloadMe(); // the name may be in the menu too
          }}
        />
      )}
      <Drawer open={yeni} onClose={() => setYeni(false)} title="Ekip ya da şirket kur" subtitle="Sahibi sen olursun. Kişileri davet edip yönetici yapabilir, sonra ekibi devredebilirsin.">
        <CreateCompany autoFocus />
      </Drawer>
    </>
  );
}

const ROL: Record<TeamMember["rol"], string> = { SAHIP: "Sahibi", YONETICI: "Yönetici", UYE: "Üye" };

function TeamDrawer({ id, me, onClose, onChanged }: { id: string; me: Me; onClose: () => void; onChanged: () => void }) {
  const state = useRequest<TeamDetail>(id, getTeam);
  const [son, setSon] = useState<TeamDetail | null>(null);
  const a = useAction();
  const d = son ?? state.data;
  const degistir = (c: TeamChange, ok: string) =>
    a.run(async () => {
      setSon(await changeTeam(id, c));
      onChanged();
    }, ok);
  const uyesi = me.sirketler?.some((s) => s.id === id && !s.askida);
  return (
    <Drawer open onClose={onClose} title={d?.ekip.ad ?? "Ekip"} subtitle={d && `${d.ekip.kisi} kişi · ${d.ekip.cihaz} bilgisayar · son bağlantı ${sonGorulme(d.ekip.son_baglanti).toLocaleLowerCase("tr")}`}>
      {!d ? (
        <Async state={state}>{() => null}</Async>
      ) : (
        <div className="space-y-6">
          {d.ekip.askiya_alinma && (
            <Notice tone="critical">
              Askıda ({tarihYilli(yerelTarih(d.ekip.askiya_alinma))}). {d.ekip.aski_gerekce && `Neden: ${d.ekip.aski_gerekce.replace(/[.!?]$/, "")}. `}Kimse giremez, bilgisayarlar kayıt yapmaz; kayıtlar duruyor.
            </Notice>
          )}
          {uyesi && d.ekip.id !== me.sirket_id && (
            <Button
              variant="primary"
              disabled={a.busy}
              onClick={() =>
                void a.run(() => openCompany(id)).then((ok) => {
                  if (!ok) return;
                  git("ozet");
                  window.location.reload();
                })
              }
            >
              Ekibi aç
            </Button>
          )}
          <Feedback a={a} />
          <section>
            <h3 className="mb-1 text-sm font-semibold">Üyeler</h3>
            <ul className="divide-y divide-hairline">
              {d.uyeler.map((u) => (
                <Member key={u.id} u={u} ana={d.ekip.ana} busy={a.busy} degistir={degistir} />
              ))}
            </ul>
          </section>
          <RenameForm key={d.ekip.ad} ad={d.ekip.ad} busy={a.busy} onSave={(ad) => void degistir({ islem: "AD", ad }, "Ad değişti")} />
          {!d.ekip.ana && <Suspend askida={d.ekip.askiya_alinma !== null} busy={a.busy} degistir={degistir} />}
        </div>
      )}
    </Drawer>
  );
}

type Degistir = (c: TeamChange, ok: string) => Promise<boolean>;

function Member({ u, ana, busy, degistir }: { u: TeamMember; ana: boolean; busy: boolean; degistir: Degistir }) {
  const [devret, setDevret] = useState(false);
  const ad = u.ad ?? u.eposta ?? "—";
  return (
    <li className="py-3">
      <div className="flex items-center gap-3">
        <Avatar name={ad} size={32} />
        <div className="min-w-0 flex-1 text-sm">
          <div className="flex flex-wrap items-center gap-1.5 font-medium">
            {ad}
            {u.rol !== "UYE" && (
              <Badge tone={u.rol === "SAHIP" ? "warning" : "info"} icon={u.rol === "SAHIP" ? <Crown size={12} /> : <ShieldCheck size={12} />}>
                {ROL[u.rol]}
              </Badge>
            )}
          </div>
          <div className="truncate text-xs text-ink-2">{[u.eposta, u.birim].filter(Boolean).join(" · ")}</div>
          <div className="flex items-center gap-1 text-xs text-ink-2">
            <Monitor size={12} /> {u.cihaz === 0 ? "Bilgisayarı bağlı değil" : sonGorulme(u.son_baglanti)}
          </div>
        </div>
      </div>
      {u.rol !== "SAHIP" && u.atanabilir && (
        <div className="mt-2 flex flex-wrap gap-2 pl-11">
          <Button disabled={busy} onClick={() => void degistir({ islem: "YONETICI", employee_id: u.id, yonetici: u.rol === "UYE" }, u.rol === "UYE" ? `${ad} artık yönetici` : `${ad} artık yönetici değil`)}>
            {u.rol === "UYE" ? "Yönetici yap" : "Yöneticiliği kaldır"}
          </Button>
          {!ana &&
            (devret ? (
              <>
                <Button variant="primary" disabled={busy} onClick={() => void degistir({ islem: "SAHIP", employee_id: u.id }, `Ekibin yeni sahibi: ${ad}`).then(() => setDevret(false))}>
                  Evet, ekibi devret
                </Button>
                <Button onClick={() => setDevret(false)}>Vazgeç</Button>
              </>
            ) : (
              <Button onClick={() => setDevret(true)}>Ekibin sahibi yap</Button>
            ))}
        </div>
      )}
    </li>
  );
}

export function RenameForm({ ad, busy, onSave }: { ad: string; busy: boolean; onSave: (ad: string) => void }) {
  const [v, setV] = useState(ad);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSave(v.trim());
  };
  return (
    <form onSubmit={submit} className="flex items-end gap-2">
      <Field label="Ekibin adı" className="min-w-0 flex-1">
        <Input required minLength={2} maxLength={120} value={v} onChange={(e) => setV(e.target.value)} />
      </Field>
      <Button type="submit" disabled={busy || v.trim().length < 2 || v.trim() === ad}>
        Kaydet
      </Button>
    </form>
  );
}

function Suspend({ askida, busy, degistir }: { askida: boolean; busy: boolean; degistir: Degistir }) {
  const [acik, setAcik] = useState(false);
  const [gerekce, setGerekce] = useState("");
  if (askida)
    return (
      <Button disabled={busy} onClick={() => void degistir({ islem: "ASKI", askida: false }, "Ekip yeniden açıldı")}>
        <LockOpen size={15} /> Yeniden aç
      </Button>
    );
  if (!acik)
    return (
      <Button onClick={() => setAcik(true)}>
        <Lock size={15} /> Askıya al
      </Button>
    );
  return (
    <form
      className="space-y-3 rounded-xl p-4 ring-1 ring-hairline"
      onSubmit={(e) => {
        e.preventDefault();
        void degistir({ islem: "ASKI", askida: true, gerekce: gerekce.trim() }, "Ekip askıya alındı").then((ok) => ok && setAcik(false));
      }}
    >
      <p className="text-sm text-ink-2">Ekipten kimse SyncHUB'da bu ekibi açamaz ve bilgisayarları kayıt yapmaz. Hiçbir kayıt silinmez; ekibi istediğin zaman yeniden açarsın.</p>
      <Field label="Neden (isteğe bağlı)" hint="Ekibin denetim kaydında görünür.">
        <Input maxLength={300} autoFocus value={gerekce} onChange={(e) => setGerekce(e.target.value)} />
      </Field>
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={busy}>
          Askıya al
        </Button>
        <Button onClick={() => setAcik(false)}>Vazgeç</Button>
      </div>
    </form>
  );
}
