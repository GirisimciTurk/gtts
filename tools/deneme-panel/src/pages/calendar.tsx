/**
 * Tatil takvimi ve izin türleri (İK). Sunucu: GET/PUT /holidays, GET/POST/PATCH /leave-types.
 * Türkiye takvimi sabit tarihli resmi tatillerle gelir; dini bayramları İK girer ve takvimi onaylar.
 */
import type { HolidaysResponse, LeaveTypesAdminResponse, ManagedOfficesResponse } from "@gtts/api";
import type { z } from "zod";
import { CalendarCheck, Plus, Save, Trash2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { send, useApi } from "../api";
import { Feedback, useAction } from "../components/action";
import { Async, Badge, Button, Card, Empty, Field, Input, Notice, PageHeader, Segmented, Select, Table, Td } from "../components/ui";
import { tarihKisa, zamanDamgasi } from "../format";
import { can, type Yetkim } from "../manage";

type Holidays = z.infer<typeof HolidaysResponse>;
type Holiday = Holidays["tatiller"][number];
type LeaveTypes = z.infer<typeof LeaveTypesAdminResponse>;
type Offices = z.infer<typeof ManagedOfficesResponse>;

interface Satir {
  tarih: string;
  ad: string;
  kapsam: "TAM" | "OGLEDEN_SONRA";
  baslangic_saati: string | null;
  tur: "RESMI" | "SIRKET";
  ofis_kodu: string | null;
  sabit?: boolean;
}

const toSatir = (h: Holiday): Satir => ({
  tarih: h.tarih,
  ad: h.ad,
  kapsam: h.kapsam,
  baslangic_saati: h.baslangic_saati?.slice(0, 5) ?? null,
  tur: h.tur,
  ofis_kodu: h.ofis_kodu,
  sabit: h.sabit,
});

export function showCalendar(y: Yetkim): boolean {
  return can(y, "IK");
}

export function CalendarPage() {
  const buYil = new Date().getFullYear();
  const [yil, setYil] = useState(String(buYil));
  return (
    <>
      <PageHeader
        title="Tatiller ve izin türleri"
        description="Resmi ve şirket tatilleri beklenen çalışmayı ve izin düşümünü belirler. Sabit tarihli resmi tatiller hazır gelir; Ramazan ve Kurban bayramlarını (arifeleriyle) girip takvimi onaylayın."
      >
        <Segmented
          value={yil}
          onChange={setYil}
          options={[buYil - 1, buYil, buYil + 1].map((y) => ({ value: String(y), label: String(y) }))}
        />
      </PageHeader>
      <div className="space-y-6">
        <HolidayEditor key={yil} yil={Number(yil)} />
        <LeaveTypesCard />
      </div>
    </>
  );
}

function HolidayEditor({ yil }: { yil: number }) {
  const state = useApi<Holidays>(`holidays?yil=${yil}`);
  const offices = useApi<Offices>("manage/offices");
  const [liste, setListe] = useState<Satir[]>([]);
  const [degisti, setDegisti] = useState(false);
  const [yeni, setYeni] = useState<Satir>({ tarih: `${yil}-01-01`, ad: "", kapsam: "TAM", baslangic_saati: null, tur: "RESMI", ofis_kodu: null });
  const a = useAction();
  useEffect(() => {
    if (state.data) {
      setListe(state.data.tatiller.map(toSatir));
      setDegisti(false);
    }
  }, [state.data]);

  const ekle = (e: FormEvent) => {
    e.preventDefault();
    if (!yeni.tarih.startsWith(String(yil))) return;
    setListe((l) => [...l, { ...yeni, ad: yeni.ad.trim() }].sort((x, y) => x.tarih.localeCompare(y.tarih)));
    setYeni({ ...yeni, ad: "" });
    setDegisti(true);
  };
  const kaydet = (onayla: boolean) =>
    a.run(
      async () => {
        await send("PUT", `holidays?yil=${yil}`, {
          onayla,
          tatiller: liste.map(({ sabit: _s, ...t }) => ({
            ...t,
            baslangic_saati: t.kapsam === "OGLEDEN_SONRA" ? (t.baslangic_saati ?? "13:00") : null,
            ofis_kodu: t.ofis_kodu || null,
          })),
        });
        state.reload();
      },
      onayla ? "Takvim kaydedildi ve onaylandı" : "Takvim kaydedildi; değişen günler yeniden hesaplanıyor",
    );
  const ofisAdi = (k: string | null) => (k ? (offices.data?.ofisler.find((o) => o.kod === k)?.ad ?? k) : "Bütün şirket");

  return (
    <Async state={state}>
      {(d) => (
        <Card
          title={`${yil} tatil takvimi`}
          action={
            d.takvim.onaylandi ? (
              <Badge tone="good" icon={<CalendarCheck size={12} />}>
                Onaylandı{d.takvim.onay_zamani ? ` · ${zamanDamgasi(d.takvim.onay_zamani)}` : ""}
              </Badge>
            ) : (
              <Badge tone="warning">Onay bekliyor</Badge>
            )
          }
        >
          {d.hatirlatmalar.filter((h) => h.yil === yil).map((h) => (
            <div key={`${h.yil}-${h.ulke}`} className="mb-3">
              <Notice tone="info">{h.mesaj}</Notice>
            </div>
          ))}
          {liste.length === 0 ? (
            <Empty title="Bu yıl için tatil yok" />
          ) : (
            <Table head={["Tarih", "Tatil", "Kapsam", "Tür", "Ofis", ""]}>
              {liste.map((t, i) => (
                <tr key={`${t.tarih}-${t.ad}-${i}`}>
                  <Td className="whitespace-nowrap">{tarihKisa(t.tarih)}</Td>
                  <Td className="font-medium">
                    {t.ad}
                    {t.sabit && <span className="ml-2 text-xs font-normal text-ink-2">hazır</span>}
                  </Td>
                  <Td className="whitespace-nowrap">{t.kapsam === "TAM" ? "Tam gün" : `${t.baslangic_saati ?? "13:00"}'ten sonra`}</Td>
                  <Td>{t.tur === "RESMI" ? "Resmi" : "Şirket"}</Td>
                  <Td className="text-ink-2">{ofisAdi(t.ofis_kodu)}</Td>
                  <Td className="text-right">
                    <button
                      aria-label="Kaldır"
                      className="rounded-md p-1.5 text-ink-2 hover:bg-critical/10 hover:text-critical-ink"
                      onClick={() => {
                        setListe((l) => l.filter((_, j) => j !== i));
                        setDegisti(true);
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </Td>
                </tr>
              ))}
            </Table>
          )}
          <form onSubmit={ekle} className="mt-5 grid items-end gap-3 border-t border-hairline pt-5 md:grid-cols-[10rem_1fr_11rem_8rem_11rem_auto]">
            <Field label="Tarih">
              <Input type="date" required min={`${yil}-01-01`} max={`${yil}-12-31`} value={yeni.tarih} onChange={(e) => setYeni({ ...yeni, tarih: e.target.value })} />
            </Field>
            <Field label="Tatil adı">
              <Input required maxLength={100} placeholder="Ör. Ramazan Bayramı 1. gün" value={yeni.ad} onChange={(e) => setYeni({ ...yeni, ad: e.target.value })} />
            </Field>
            <Field label="Kapsam">
              <Select
                value={yeni.kapsam}
                onChange={(v) => setYeni({ ...yeni, kapsam: v as Satir["kapsam"], baslangic_saati: v === "TAM" ? null : "13:00" })}
                options={[
                  { value: "TAM", label: "Tam gün" },
                  { value: "OGLEDEN_SONRA", label: "Öğleden sonra (arife)" },
                ]}
              />
            </Field>
            <Field label="Tür">
              <Select
                value={yeni.tur}
                onChange={(v) => setYeni({ ...yeni, tur: v as Satir["tur"] })}
                options={[
                  { value: "RESMI", label: "Resmi" },
                  { value: "SIRKET", label: "Şirket" },
                ]}
              />
            </Field>
            <Field label="Ofis">
              <Select
                value={yeni.ofis_kodu ?? ""}
                onChange={(v) => setYeni({ ...yeni, ofis_kodu: v || null })}
                placeholder="Bütün şirket"
                options={(offices.data?.ofisler ?? []).map((o) => ({ value: o.kod, label: o.ad }))}
              />
            </Field>
            <Button type="submit">
              <Plus size={15} /> Ekle
            </Button>
          </form>
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <Button variant="primary" disabled={a.busy || (!degisti && d.takvim.onaylandi)} onClick={() => void kaydet(!d.takvim.onaylandi)}>
              {d.takvim.onaylandi ? <Save size={15} /> : <CalendarCheck size={15} />} {d.takvim.onaylandi ? "Kaydet" : "Kaydet ve onayla"}
            </Button>
            {!d.takvim.onaylandi && (
              <Button disabled={a.busy || !degisti} onClick={() => void kaydet(false)}>
                Onaylamadan kaydet
              </Button>
            )}
            {degisti && <span className="text-xs text-warning-ink">Kaydedilmemiş değişiklik var</span>}
          </div>
          <div className="mt-3">
            <Feedback a={a} />
          </div>
        </Card>
      )}
    </Async>
  );
}

const BIRIM = { GUN: "Gün", YARIM_GUN: "Yarım gün", SAAT: "Saat" } as const;

function LeaveTypesCard() {
  const state = useApi<LeaveTypes>("leave-types?hepsi=true");
  const [yeni, setYeni] = useState({ ad: "", birim: "GUN", bakiyeden_duser: false, ozel_nitelikli: false });
  const a = useAction();
  const ekle = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await a.run(() => send("POST", "leave-types", { ...yeni, ad: yeni.ad.trim() }), "İzin türü eklendi");
    if (ok) {
      setYeni({ ...yeni, ad: "" });
      state.reload();
    }
  };
  const degistir = (id: number, b: object) => void a.run(() => send("PATCH", `leave-types/${id}`, b)).then((ok) => ok && state.reload());
  return (
    <Async state={state}>
      {(d) => (
        <Card title="İzin türleri">
          <Table head={["Tür", "Birim", "Bakiyeden düşer", "Özel nitelikli", "Durum", ""]}>
            {d.turler.map((t) => (
              <tr key={t.id} className={t.aktif ? "" : "opacity-60"}>
                <Td className="font-medium">{t.ad}</Td>
                <Td>{BIRIM[t.birim]}</Td>
                <Td>
                  <label className="inline-flex items-center gap-2">
                    <input type="checkbox" checked={t.bakiyeden_duser} disabled={a.busy} onChange={(e) => degistir(t.id, { bakiyeden_duser: e.target.checked })} />
                    {t.bakiyeden_duser ? "Evet" : "Hayır"}
                  </label>
                </Td>
                <Td className="text-ink-2">{t.ozel_nitelikli ? "Evet (İK onaylar)" : "Hayır"}</Td>
                <Td>{t.aktif ? <Badge tone="good">Etkin</Badge> : <Badge tone="neutral">Pasif</Badge>}</Td>
                <Td className="text-right">
                  <Button disabled={a.busy} onClick={() => degistir(t.id, { aktif: !t.aktif })}>
                    {t.aktif ? "Pasifleştir" : "Etkinleştir"}
                  </Button>
                </Td>
              </tr>
            ))}
          </Table>
          <form onSubmit={ekle} className="mt-5 grid items-end gap-3 border-t border-hairline pt-5 md:grid-cols-[1fr_10rem_auto_auto_auto]">
            <Field label="Yeni tür">
              <Input required maxLength={100} placeholder="Ör. Evlilik izni" value={yeni.ad} onChange={(e) => setYeni({ ...yeni, ad: e.target.value })} />
            </Field>
            <Field label="Birim">
              <Select value={yeni.birim} onChange={(v) => setYeni({ ...yeni, birim: v })} options={Object.entries(BIRIM).map(([value, label]) => ({ value, label }))} />
            </Field>
            <label className="flex h-10 items-center gap-2 text-sm">
              <input type="checkbox" checked={yeni.bakiyeden_duser} onChange={(e) => setYeni({ ...yeni, bakiyeden_duser: e.target.checked })} />
              Bakiyeden düşer
            </label>
            <label className="flex h-10 items-center gap-2 text-sm">
              <input type="checkbox" checked={yeni.ozel_nitelikli} onChange={(e) => setYeni({ ...yeni, ozel_nitelikli: e.target.checked })} />
              Özel nitelikli
            </label>
            <Button type="submit" disabled={a.busy}>
              <Plus size={15} /> Ekle
            </Button>
          </form>
          <p className="mt-3 text-xs text-ink-2">Birim ve özel nitelik sonradan değişmez. Bakiyeden düşme değişikliği yalnızca yeni talepleri etkiler.</p>
          <div className="mt-3">
            <Feedback a={a} />
          </div>
        </Card>
      )}
    </Async>
  );
}
