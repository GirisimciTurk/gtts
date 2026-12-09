/**
 * Vardiyalar: şablonlar ve haftalık çizelge. Sunucu: /manage/shift-templates, /manage/shifts.
 * Hücreler seçilip (kişi × gün) aynı işlem uygulanır: vardiya ata, vardiya izni, varsayılana döndür.
 */
import type { ShiftScheduleResponse, ShiftTemplatesResponse } from "@gtts/api";
import type { z } from "zod";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { send, useApi } from "../api";
import { Feedback, useAction } from "../components/action";
import { Async, Badge, Bilgi, Button, Card, Empty, Field, Input, PageHeader, RefreshButton, Select, Table, Td } from "../components/ui";
import { bugun, gunEkle, tarihKisa } from "../format";
import { canAny, type Yetkim } from "../manage";

type Templates = z.infer<typeof ShiftTemplatesResponse>;
type Template = Templates["sablonlar"][number];
type Schedule = ShiftScheduleResponse;
type Person = Schedule["kisiler"][number];

export function showShifts(y: Yetkim): boolean {
  return canAny(y, "MESAI_DUZENLE") || canAny(y, "PERSONEL_GORUNTULE");
}

/** Haftanın Pazartesi'si (yerel). */
function pazartesi(t: string): string {
  const g = new Date(`${t}T12:00:00`).getDay(); // 0 Pazar
  return gunEkle(t, g === 0 ? -6 : 1 - g);
}

const isoGun = (t: string) => {
  const g = new Date(`${t}T12:00:00`).getDay();
  return g === 0 ? 7 : g;
};

const anahtar = (kisi: string, tarih: string) => `${kisi}|${tarih}`;

export function ShiftsPage({ yetki }: { yetki: Yetkim }) {
  const [hafta, setHafta] = useState(() => pazartesi(bugun()));
  const templates = useApi<Templates>("manage/shift-templates");
  const plan = useApi<Schedule>(`manage/shifts?from=${hafta}&gun=7`);
  const yonetir = canAny(yetki, "MESAI_DUZENLE");
  return (
    <>
      <PageHeader
        title="Vardiyalar"
        description="Belirli günler için kişinin mesaisini değiştirin: vardiya atayın ya da o gün çalışılmayacağını (vardiya izni) işaretleyin. Ataması olmayan gün kişinin varsayılan mesaisiyle hesaplanır."
        bilgi={
          <>
            <p>Vardiya atanan gün, kişinin normalde tatil olan günü olsa bile çalışma günü sayılır; geç gelme ve erken çıkma vardiya saatlerine göre aranır.</p>
            <p>
              Bilgisayar takibi de o günün saatlerine uyar: vardiyadan 1 saat önce başlar, bitişinden 2 saat sonra durur; vardiya izni verilen günde hiç
              açılmaz.
            </p>
            <p>Serbest uzmanlar ve pazarlamacılar listede yer almaz; her değişiklik denetim kaydına yazılır.</p>
          </>
        }
      >
        <div className="flex items-center gap-1">
          <Button aria-label="Önceki hafta" onClick={() => setHafta(gunEkle(hafta, -7))}>
            <ChevronLeft size={15} />
          </Button>
          <span className="min-w-44 text-center text-sm font-medium tabular">
            {tarihKisa(hafta)} – {tarihKisa(gunEkle(hafta, 6))}
          </span>
          <Button aria-label="Sonraki hafta" onClick={() => setHafta(gunEkle(hafta, 7))}>
            <ChevronRight size={15} />
          </Button>
        </div>
        <RefreshButton
          onClick={() => {
            plan.reload();
            templates.reload();
          }}
          loading={plan.loading}
        />
      </PageHeader>
      <div className="space-y-6">
        <Async state={templates}>
          {(t) => (
            <Async state={plan}>
              {(p) => <ScheduleGrid plan={p} templates={t.sablonlar} onChanged={plan.reload} />}
            </Async>
          )}
        </Async>
        <Async state={templates}>{(t) => <TemplatesCard list={t.sablonlar} yonetir={yonetir} onChanged={templates.reload} />}</Async>
      </div>
    </>
  );
}

function Hucre({ p, tarih, t }: { p: Person; tarih: string; t: Map<string, Template> }) {
  const atama = p.atamalar.find((a) => a.tarih === tarih);
  if (atama) {
    if (atama.shift_id === null) return <span className="text-xs font-medium text-warning-ink">Vardiya izni</span>;
    const s = t.get(atama.shift_id);
    return (
      <span className="block leading-tight">
        <span className="block text-xs font-semibold text-accent">{s?.ad ?? "Vardiya"}</span>
        {s && (
          <span className="block text-xs tabular text-ink-2">
            {s.baslangic}–{s.bitis}
          </span>
        )}
      </span>
    );
  }
  if (!p.calisma_gunleri.includes(isoGun(tarih))) return <span className="text-xs text-ink-2">Tatil</span>;
  return <span className="text-xs tabular text-ink-2">{p.mesai_baslangic ? `${p.mesai_baslangic}–${p.mesai_bitis}` : "Mesai"}</span>;
}

function ScheduleGrid({ plan, templates, onChanged }: { plan: Schedule; templates: Template[]; onChanged: () => void }) {
  const [secili, setSecili] = useState<Set<string>>(new Set());
  const [sablon, setSablon] = useState("");
  const a = useAction();
  const t = useMemo(() => new Map(templates.map((x) => [x.id, x])), [templates]);
  const aktif = templates.filter((x) => x.aktif);
  const bugunT = bugun();

  const degistir = (keys: string[]) =>
    setSecili((s) => {
      const n = new Set(s);
      const hepsi = keys.every((k) => n.has(k));
      for (const k of keys) {
        if (hepsi) n.delete(k);
        else n.add(k);
      }
      return n;
    });
  const duzenlenir = plan.kisiler.filter((k) => k.duzenleyebilir);

  const uygula = async (islem: "VARDIYA" | "IZIN" | "VARSAYILAN") => {
    // Seçimi kişiye göre gruplar: aynı gün kümesi olanlar tek istekte gider.
    const gruplar = new Map<string, { kisiler: string[]; tarihler: string[] }>();
    for (const k of plan.kisiler) {
      const tarihler = plan.gunler.filter((g) => secili.has(anahtar(k.employee_id, g)));
      if (!tarihler.length) continue;
      const g = gruplar.get(tarihler.join()) ?? { kisiler: [], tarihler };
      g.kisiler.push(k.employee_id);
      gruplar.set(tarihler.join(), g);
    }
    const ok = await a.run(async () => {
      let n = 0;
      for (const g of gruplar.values()) {
        const r = await send<{ degisen: number }>("PUT", "manage/shifts", {
          employee_ids: g.kisiler,
          tarihler: g.tarihler,
          islem,
          ...(islem === "VARDIYA" ? { shift_id: sablon } : {}),
        });
        n += r.degisen;
      }
      return n;
    }, islem === "VARSAYILAN" ? "Atamalar kaldırıldı" : "Kaydedildi; geçmiş günler yeniden hesaplanıyor");
    if (ok) {
      setSecili(new Set());
      onChanged();
    }
  };

  if (plan.kisiler.length === 0)
    return (
      <Card>
        <Empty title="Görebileceğin personel yok" />
      </Card>
    );

  return (
    <Card>
      {duzenlenir.length > 0 && (
        <div className="mb-4 flex flex-wrap items-end gap-3 border-b border-hairline pb-4">
          <div className="min-w-56">
            <Field label={`Seçili ${secili.size} hücre`}>
              <Select
                value={sablon}
                onChange={setSablon}
                placeholder={aktif.length ? "Vardiya seç" : "Önce vardiya şablonu ekleyin"}
                options={aktif.map((x) => ({ value: x.id, label: `${x.ad} (${x.baslangic}–${x.bitis})` }))}
              />
            </Field>
          </div>
          <Button variant="primary" disabled={a.busy || !secili.size || !sablon} onClick={() => void uygula("VARDIYA")}>
            Vardiyayı ata
          </Button>
          <Button disabled={a.busy || !secili.size} onClick={() => void uygula("IZIN")}>
            Vardiya izni
          </Button>
          <Button disabled={a.busy || !secili.size} onClick={() => void uygula("VARSAYILAN")}>
            Varsayılana döndür
          </Button>
          {secili.size > 0 && (
            <button className="text-xs text-ink-2 underline" onClick={() => setSecili(new Set())}>
              Seçimi temizle
            </button>
          )}
          <div className="w-full empty:hidden">
            <Feedback a={a} />
          </div>
        </div>
      )}
      <div className="overflow-x-auto">
        <Table
          head={[
            <span className="inline-flex items-center gap-1">
              Personel
              <Bilgi etiket="Personel sütunu hakkında bilgi">
                Adının yanında “esnek” yazan kişide geç gelme ve erken çıkma aranmaz; beklenen çalışma süresi aynı kalır. Adı tıklanamayan kişinin vardiyası
                değiştirilemez: kişinin biriminde mesai düzenleme yetkisi gerekir ve genel müdür dışında kimse kendi vardiyasını değiştiremez.
              </Bilgi>
            </span>,
            ...plan.gunler.map((g) => (
              <button
                key={g}
                className={`whitespace-nowrap ${g === bugunT ? "text-accent" : ""} ${duzenlenir.length ? "hover:underline" : ""}`}
                disabled={!duzenlenir.length}
                onClick={() => degistir(duzenlenir.map((k) => anahtar(k.employee_id, g)))}
              >
                {tarihKisa(g)}
              </button>
            )),
          ]}
        >
          {plan.kisiler.map((k) => (
            <tr key={k.employee_id}>
              <Td>
                <button
                  className="text-left disabled:cursor-default"
                  disabled={!k.duzenleyebilir}
                  onClick={() => degistir(plan.gunler.map((g) => anahtar(k.employee_id, g)))}
                >
                  <div className="font-medium whitespace-nowrap">
                    {k.ad_soyad ?? k.crm_personel_id}
                    {k.esnek_mesai && (
                      <span className="ml-1.5">
                        <Badge tone="neutral">esnek</Badge>
                      </span>
                    )}
                  </div>
                  <div className="text-xs whitespace-nowrap text-ink-2">{k.birim ?? "—"}</div>
                </button>
              </Td>
              {plan.gunler.map((g) => {
                const key = anahtar(k.employee_id, g);
                const on = secili.has(key);
                return (
                  <td key={g} className="p-1">
                    <button
                      disabled={!k.duzenleyebilir}
                      onClick={() => degistir([key])}
                      className={`block h-12 w-full min-w-24 rounded-md px-2 text-left transition ${
                        on ? "bg-accent/15 ring-2 ring-accent" : k.duzenleyebilir ? "hover:bg-ink/[0.04]" : ""
                      } ${g === bugunT ? "bg-accent/[0.04]" : ""}`}
                    >
                      <Hucre p={k} tarih={g} t={t} />
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </Table>
      </div>
      <p className="mt-3 text-xs text-ink-2">
        Hücreye tıklayarak seçin; gün başlığı bütün sütunu, kişi adı bütün haftayı seçer. Geçmiş günlerde değişiklik o günleri yeniden hesaplatır; onaylı izinlerin düşülen günü
        değişmez.
      </p>
    </Card>
  );
}

function TemplatesCard({ list, yonetir, onChanged }: { list: Template[]; yonetir: boolean; onChanged: () => void }) {
  const [yeni, setYeni] = useState({ ad: "", baslangic: "08:00", bitis: "16:00" });
  const a = useAction();
  const ekle = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await a.run(() => send("POST", "manage/shift-templates", { ...yeni, ad: yeni.ad.trim() }), "Vardiya şablonu eklendi");
    if (ok) {
      setYeni({ ...yeni, ad: "" });
      onChanged();
    }
  };
  const degistir = (id: string, b: object) => void a.run(() => send("PATCH", `manage/shift-templates/${id}`, b)).then((ok) => ok && onChanged());
  return (
    <Card
      title="Vardiya şablonları"
      bilgi={
        <>
          <p>
            Şablonları mesai düzenleme yetkisi olanlar ekler ve değiştirir. Şablon silinmez; pasifleştirilen şablon yeni atamada seçilemez, daha önce atandığı
            günler olduğu gibi kalır.
          </p>
          <p>Yetki alanı dışındaki birimlerde de atanmış bir şablonun saatlerini yalnızca şirket genelinde mesai düzenleme yetkisi olan değiştirebilir.</p>
        </>
      }
    >
      {list.length === 0 ? (
        <Empty title="Henüz vardiya şablonu yok">Ör. Sabah 06:00–14:00, Akşam 14:00–22:00, Gece 22:00–04:00.</Empty>
      ) : (
        <Table head={["Vardiya", "Saatler", "Süre", "Durum", ""]}>
          {list.map((s) => {
            const [bh, bm] = s.baslangic.split(":").map(Number);
            const [eh, em] = s.bitis.split(":").map(Number);
            let dk = eh! * 60 + em! - (bh! * 60 + bm!);
            if (dk <= 0) dk += 24 * 60;
            return (
              <tr key={s.id} className={s.aktif ? "" : "opacity-60"}>
                <Td className="font-medium">{s.ad}</Td>
                <Td className="tabular">
                  {s.baslangic}–{s.bitis}
                  {s.bitis < s.baslangic && <span className="ml-1.5 text-xs text-ink-2">ertesi gün</span>}
                </Td>
                <Td className="tabular text-ink-2">
                  {Math.floor(dk / 60)} sa{dk % 60 ? ` ${dk % 60} dk` : ""}
                </Td>
                <Td>{s.aktif ? <Badge tone="good">Etkin</Badge> : <Badge tone="neutral">Pasif</Badge>}</Td>
                <Td className="text-right">
                  {yonetir && (
                    <Button disabled={a.busy} onClick={() => degistir(s.id, { aktif: !s.aktif })}>
                      {s.aktif ? "Pasifleştir" : "Etkinleştir"}
                    </Button>
                  )}
                </Td>
              </tr>
            );
          })}
        </Table>
      )}
      {yonetir && (
        <form onSubmit={ekle} className="mt-5 grid items-end gap-3 border-t border-hairline pt-5 md:grid-cols-[1fr_9rem_9rem_auto]">
          <Field label="Yeni vardiya">
            <Input required maxLength={60} placeholder="Ör. Gece" value={yeni.ad} onChange={(e) => setYeni({ ...yeni, ad: e.target.value })} />
          </Field>
          <Field label="Başlangıç">
            <Input type="time" required value={yeni.baslangic} onChange={(e) => setYeni({ ...yeni, baslangic: e.target.value })} />
          </Field>
          <Field label="Bitiş">
            <Input type="time" required value={yeni.bitis} onChange={(e) => setYeni({ ...yeni, bitis: e.target.value })} />
          </Field>
          <Button type="submit" disabled={a.busy}>
            <Plus size={15} /> Ekle
          </Button>
        </form>
      )}
      <p className="mt-3 text-xs text-ink-2">
        İş günü 05:00'te başlar: vardiya 05:00'ten önce başlayamaz; gece yarısını geçen vardiya en geç 05:00'te biter. Saat değişikliği şablonun atandığı bütün günleri etkiler.
      </p>
      <div className="mt-3 empty:hidden">
        <Feedback a={a} />
      </div>
    </Card>
  );
}
