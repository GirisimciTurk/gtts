import { PRIVACY_NOTICE_URL, PROCESSING_AGREEMENT_URL, type CompanyInvite, type CompanyInvitesResponse, type ManagedUnit, type PendingInvite } from "@gtts/api";
import type { z } from "zod";
import { Building2, Check, ChevronsUpDown, LogOut, Mail, Trash2, User } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { answerInvite, createCompany, openCompany, send, useApi, type CompanyState, type Me, type Setup } from "../api";
import { Feedback, useAction } from "../components/action";
import { Badge, Button, Card, Drawer, Field, Input, Select } from "../components/ui";
import { tarihKisa, yerelTarih } from "../format";
import { can, canAny, unitOptions, type Yetkim } from "../manage";

/**
 * Companies (15 Dec 2026): first run after the EKYP sign-in (create a company, join with an invitation or use
 * SyncHUB alone), switching between companies, and inviting people. The gateway holds the chosen company in the
 * session; after a change the page loads again so that nothing of the previous company stays on screen.
 */
const reopen = () => {
  window.location.hash = "";
  window.location.reload();
};

function LegalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener" className="font-medium text-accent hover:underline">
      {children}
    </a>
  );
}

const KISISEL_ACIKLAMA = "Bilgisayarının çalışma saatlerini yalnızca kendin için tut. Kimse davet edilemez, kayıtlarını senden başkası görmez.";

function Invites({ davetler, onDeclined }: { davetler: PendingInvite[]; onDeclined: () => void }) {
  const a = useAction();
  return (
    <div className="space-y-3">
      {davetler.map((d) => (
        <div key={d.id} className="rounded-xl bg-accent/5 p-4 ring-1 ring-accent/20">
          <div className="flex items-start gap-3">
            <Mail size={18} className="mt-0.5 shrink-0 text-accent" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">{d.sirket_adi}</div>
              <p className="mt-0.5 text-sm text-ink-2">
                {d.davet_eden} seni davet etti · {tarihKisa(yerelTarih(d.bitis))} tarihine kadar geçerli
              </p>
              <p className="mt-2 text-sm text-ink-2">
                Katılırsan yöneticilerin ve insan kaynakları, bilgisayarını bağladıktan sonraki çalışma saatlerini görür.{" "}
                <LegalLink href={PRIVACY_NOTICE_URL}>Aydınlatma metni</LegalLink>
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button variant="primary" disabled={a.busy} onClick={() => void a.run(() => answerInvite(d.id, true)).then((ok) => ok && reopen())}>
                  Katıl
                </Button>
                <Button disabled={a.busy} onClick={() => void a.run(() => answerInvite(d.id, false)).then((ok) => ok && onDeclined())}>
                  Reddet
                </Button>
              </div>
            </div>
          </div>
        </div>
      ))}
      <Feedback a={a} />
    </div>
  );
}

export function CreateCompany({ autoFocus }: { autoFocus?: boolean }) {
  const [ad, setAd] = useState("");
  const [kabul, setKabul] = useState(false);
  const a = useAction();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void a.run(() => createCompany("SIRKET", ad.trim())).then((ok) => ok && reopen());
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      <Field label="Ekip ya da şirket adı">
        <Input required minLength={2} maxLength={120} autoFocus={autoFocus} autoComplete="organization" value={ad} onChange={(e) => setAd(e.target.value)} />
      </Field>
      <label className="flex items-start gap-2.5 text-sm text-ink-2">
        <input type="checkbox" required checked={kabul} onChange={(e) => setKabul(e.target.checked)} className="mt-0.5 size-4 shrink-0 accent-accent" />
        <span>
          <LegalLink href={PROCESSING_AGREEMENT_URL}>Veri işleme sözleşmesini</LegalLink> ekibim ya da şirketim adına kabul ediyorum. Ekleyeceğim
          kişileri, bilgisayarlarını bağlamadan önce bilgilendireceğim.
        </span>
      </label>
      <Feedback a={a} />
      <Button type="submit" variant="primary" disabled={a.busy || !kabul || ad.trim().length < 2}>
        {a.busy ? "Kuruluyor…" : "Kur"}
      </Button>
    </form>
  );
}

function PersonalSpace() {
  const a = useAction();
  return (
    <div className="space-y-3">
      <p className="text-sm">
        <LegalLink href={PRIVACY_NOTICE_URL}>Aydınlatma metni</LegalLink>
      </p>
      <Feedback a={a} />
      <Button disabled={a.busy} onClick={() => void a.run(() => createCompany("KISISEL")).then((ok) => ok && reopen())}>
        {a.busy ? "Açılıyor…" : "Tek başıma kullan"}
      </Button>
    </div>
  );
}

function Choice({ icon, title, text, children }: { icon: ReactNode; title: string; text: string; children: ReactNode }) {
  return (
    <section className="rounded-2xl bg-surface p-6 ring-1 ring-black/5 shadow-sm dark:ring-white/10">
      <div className="flex items-center gap-2.5 text-accent">
        {icon}
        <h2 className="font-semibold text-ink">{title}</h2>
      </div>
      <p className="mt-2 mb-4 text-sm text-ink-2">{text}</p>
      {children}
    </section>
  );
}

/** First run: the EKYP account has no company in SyncHUB yet. */
export function SetupPage({ setup, logo, onReload, onSignOut }: { setup: Setup; logo: string; onReload: () => void; onSignOut: () => void }) {
  const { davetler, sirket_kurulabilir: acik } = setup;
  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-10">
      <header className="mb-8 flex items-center gap-4">
        <img src={logo} alt="" className="h-14 w-14 rounded-2xl ring-1 ring-black/10 dark:ring-white/10" />
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-semibold">Hoş geldin, {setup.ad_soyad}</h1>
          <p className="truncate text-sm text-ink-2">{setup.eposta}</p>
        </div>
        <Button onClick={onSignOut}>
          <LogOut size={15} /> Çıkış
        </Button>
      </header>
      <p className="mb-5 text-ink-2">
        {davetler.length > 0 ? "Seni bekleyen bir davet var." : acik ? "SyncHUB'ı nasıl kullanacaksın?" : "Hesabın henüz bir ekibe ya da şirkete bağlı değil."}
      </p>
      <div className="space-y-5">
        {davetler.length > 0 && <Invites davetler={davetler} onDeclined={onReload} />}
        {acik && (
          <div className="grid gap-5 sm:grid-cols-2">
            <Choice icon={<Building2 size={18} />} title="Ekip ya da şirket kur" text="Birlikte çalıştıklarını davet et; çalışma saatleri, izin, görev ve puantaj tek yerde. Yöneticisi sen olursun.">
              <CreateCompany />
            </Choice>
            <Choice icon={<User size={18} />} title="Tek başıma" text={KISISEL_ACIKLAMA}>
              <PersonalSpace />
            </Choice>
          </div>
        )}
        {davetler.length === 0 && (
          <div className="rounded-2xl p-5 text-sm text-ink-2 ring-1 ring-hairline">
            <strong className="text-ink">Bir ekibe mi katılacaksın?</strong> Yöneticinden seni {setup.eposta} adresiyle davet etmesini iste. Davet gelince burada görünür.{" "}
            <button type="button" className="font-medium text-accent hover:underline" onClick={onReload}>
              Yeniden denetle
            </button>
          </div>
        )}
      </div>
    </main>
  );
}

/** Company name in the menu; opens the list of the person's companies. Nothing to choose = nothing shown. */
export function CompanySwitcher({ me, ad, onReload }: { me: Me; ad: string; onReload: () => void }) {
  const [open, setOpen] = useState(false);
  const c: CompanyState = { sirket_id: me.sirket_id ?? null, sirketler: me.sirketler ?? [], davetler: me.davetler ?? [], sirket_kurulabilir: me.sirket_kurulabilir ?? false };
  const a = useAction();
  if (c.sirketler.length < 2 && c.davetler.length === 0 && !c.sirket_kurulabilir) return null;
  const kisiselVar = c.sirketler.some((s) => s.tur === "KISISEL");
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        className="flex h-10 w-full items-center gap-2.5 rounded-lg px-3 text-left text-sm font-medium ring-1 ring-hairline hover:bg-ink/5"
      >
        <Building2 size={16} className="shrink-0 text-ink-2" />
        <span className="min-w-0 flex-1 truncate">{ad}</span>
        {c.davetler.length > 0 && <Badge tone="info">{c.davetler.length} davet</Badge>}
        <ChevronsUpDown size={14} className="shrink-0 text-ink-2" />
      </button>
      <Drawer open={open} onClose={() => setOpen(false)} title="Ekiplerim ve şirketlerim" subtitle="Her birinin kayıtları ayrıdır; biri diğerini görmez, davetsiz kimse giremez.">
        <div className="space-y-6">
          {c.davetler.length > 0 && <Invites davetler={c.davetler} onDeclined={onReload} />}
          <ul className="space-y-2">
            {c.sirketler.map((s) => {
              const secili = s.id === c.sirket_id;
              return (
                <li key={s.id}>
                  <button
                    type="button"
                    disabled={a.busy || secili || s.askida}
                    aria-current={secili || undefined}
                    onClick={() => void a.run(() => openCompany(s.id)).then((ok) => ok && reopen())}
                    className="flex w-full items-center gap-3 rounded-xl px-4 py-3 text-left ring-1 ring-hairline enabled:hover:bg-ink/5"
                  >
                    {s.tur === "KISISEL" ? <User size={17} className="text-ink-2" /> : <Building2 size={17} className="text-ink-2" />}
                    <span className="min-w-0 flex-1 truncate font-medium">{s.ad}</span>
                    {s.askida ? <Badge tone="warning">Askıya alındı</Badge> : s.tur === "SIRKET" && <Badge tone={s.yonetici ? "info" : "neutral"}>{s.yonetici ? "Yönetici" : "Üye"}</Badge>}
                    {secili && <Check size={17} className="text-accent" aria-label="Açık olan" />}
                  </button>
                </li>
              );
            })}
          </ul>
          <Feedback a={a} />
          {c.sirket_kurulabilir && (
            <Card title="Yeni ekip ya da şirket kur">
              <CreateCompany />
            </Card>
          )}
          {c.sirket_kurulabilir && !kisiselVar && (
            <Card title="Tek başıma kullan">
              <p className="mb-3 text-sm text-ink-2">{KISISEL_ACIKLAMA}</p>
              <PersonalSpace />
            </Card>
          )}
        </div>
      </Drawer>
    </>
  );
}

type Davetler = z.infer<typeof CompanyInvitesResponse>;

/** Invitations sent and waiting; only for those who may add people. */
export function PendingInvites({ tick }: { tick: number }) {
  const state = useApi<Davetler>(`manage/invites?t=${tick}`);
  const a = useAction();
  const davetler = state.data?.davetler ?? [];
  if (davetler.length === 0) return null;
  return (
    <Card title="Bekleyen davetler" className="mb-5">
      <ul className="divide-y divide-hairline">
        {davetler.map((d) => (
          <li key={d.id} className="flex items-center gap-3 py-2.5 text-sm">
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{d.eposta}</div>
              <div className="text-xs text-ink-2">
                {d.birim.ad} · {tarihKisa(yerelTarih(d.bitis))} tarihine kadar
              </div>
            </div>
            <Button disabled={a.busy} onClick={() => void a.run(() => send("DELETE", `manage/invites/${d.id}`)).then((ok) => ok && state.reload())}>
              <Trash2 size={14} /> İptal et
            </Button>
          </li>
        ))}
      </ul>
      <Feedback a={a} />
    </Card>
  );
}

/** Invite by the email of the person's EKYP account; the employee record is created when they accept. */
export function InviteDrawer({ yetki, units, onClose, onDone }: { yetki: Yetkim; units: ManagedUnit[]; onClose: () => void; onDone: () => void }) {
  const secenek = unitOptions(units, (u) => u.tur !== "SIRKET" && can(yetki, "PERSONEL_EKLE", u.id));
  const [eposta, setEposta] = useState("");
  const [birim, setBirim] = useState<string>(secenek[0]?.value ?? "");
  const a = useAction();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    let d: CompanyInvite | null = null;
    void a
      .run(async () => {
        d = await send<CompanyInvite>("POST", "manage/invites", { eposta: eposta.trim(), birim_id: birim });
      }, "Davet hazır. Kişi EKYP'den SyncHUB'ı açınca daveti görür.")
      .then(() => {
        if (!d) return;
        setEposta("");
        onDone();
      });
  };
  return (
    <Drawer open onClose={onClose} title="Davet et" subtitle="Kişi daveti kabul edince birime eklenir; kabul etmeden hiçbir kaydı tutulmaz.">
      <form onSubmit={submit} className="space-y-4">
        <Field label="EKYP e-postası" hint="Kişinin EKYP hesabındaki doğrulanmış e-posta. Hesabı yoksa önce EKYP'ye bu adresle kayıt olmalı.">
          <Input required type="email" autoFocus value={eposta} onChange={(e) => setEposta(e.target.value)} />
        </Field>
        <Field label="Birim">
          <Select value={birim} onChange={setBirim} options={secenek} />
        </Field>
        <Feedback a={a} />
        <Button type="submit" variant="primary" disabled={a.busy || !birim}>
          {a.busy ? "Gönderiliyor…" : "Davet et"}
        </Button>
      </form>
    </Drawer>
  );
}

export const canInvite = (y: Yetkim) => y.sirket.tur === "SIRKET" && canAny(y, "PERSONEL_EKLE");
