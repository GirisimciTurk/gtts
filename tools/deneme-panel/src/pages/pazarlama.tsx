import type { MarketersResponse, MyOfferingsResponse, SalesOffering, SalesOfferingsResponse } from "@gtts/api";
import type { z } from "zod";
import { Pencil } from "lucide-react";
import { Fragment, useState, type FormEvent } from "react";
import { send, useApi, type Loaded } from "../api";
import { Async, Badge, Button, Card, ChipToggle, Empty, Field, Input, Notice, PageHeader, RefreshButton, Select, Table, Tabs, Td, Textarea } from "../components/ui";
import { Feedback, useAction } from "../components/action";
import { tarihKisa } from "../format";
import { hashParam } from "../nav";

/**
 * Dış pazarlamacı (kullanıcı kararı, 9 Aralık 2026). Pazarlamacı şirket dışından satış getirir, tahsilatın yüzdesi kadar
 * komisyon alır. Pazarlamacının alanı (Satabileceğim işler) ve PAZARLAMA yetkisinin ekranı (Yönetim → Pazarlama).
 */

type Katalog = z.infer<typeof SalesOfferingsResponse>;
type Pazarlamacilar = z.infer<typeof MarketersResponse>;
type Islerim = z.infer<typeof MyOfferingsResponse>;

/** Komisyon oranı Türkçe yazımla: %12,5. */
export const oranMetni = (n: number) => `%${n.toLocaleString("tr-TR", { maximumFractionDigits: 2 })}`;
const sayi = (v: string) => Number(v.replace(",", "."));

// ───────────── Pazarlamacı: Satabileceğim işler ─────────────

export function SatisIslerimPage() {
  const state = useApi<Islerim>("marketing/me/offerings");
  return (
    <>
      <PageHeader
        title="Satabileceğim işler"
        description="Şirketin sana açtığı işler ve komisyon oranların. Komisyon müşterinin ödediği tutarın yüzdesidir: tahsilat yapıldıkça doğar ve aylık hakedişine girer; para gelmeden komisyon doğmaz."
      >
        <RefreshButton onClick={state.reload} loading={state.loading} />
      </PageHeader>
      <Async state={state}>
        {(d) =>
          d.isler.length === 0 ? (
            <Card>
              <Empty title="Henüz sana açılmış iş yok">Pazarlama yöneticin seni bir işle eşleyince burada görünür ve bildirim alırsın.</Empty>
            </Card>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {d.isler.map((i) => (
                <Card key={i.id}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-semibold">{i.ad}</div>
                      <div className="mt-0.5 text-xs text-ink-2">
                        {i.birim ? `İşi yapan: ${i.birim}` : "İşi yapan birim belirlenmedi"} · {tarihKisa(i.eslesme.slice(0, 10))} tarihinden beri
                      </div>
                    </div>
                    <Badge tone="good">{oranMetni(i.komisyon_orani)} komisyon</Badge>
                  </div>
                  {i.aciklama && <p className="mt-3 text-sm whitespace-pre-line text-ink-2">{i.aciklama}</p>}
                </Card>
              ))}
            </div>
          )
        }
      </Async>
    </>
  );
}

// ───────────── Yönetim → Pazarlama (PAZARLAMA yetkisi) ─────────────

type Sekme = "katalog" | "pazarlamacilar";

export function PazarlamaPage() {
  const [sekme, setSekme] = useState<Sekme>(hashParam("sekme") === "pazarlamacilar" ? "pazarlamacilar" : "katalog");
  const katalog = useApi<Katalog>("marketing/offerings");
  return (
    <>
      <PageHeader
        title="Pazarlama"
        description="Dış pazarlamacıların satabileceği işler ve komisyon oranları. Komisyon tahsilatın yüzdesidir; oran değişikliği yalnızca sonraki satışları etkiler. Pazarlamacıyı Personel → Yeni kişi'den çalışma türü Pazarlamacı seçerek ekle, sonra burada işlere eşle."
      >
        <RefreshButton onClick={katalog.reload} loading={katalog.loading} />
      </PageHeader>
      <Tabs<Sekme>
        value={sekme}
        onChange={setSekme}
        tabs={[
          { value: "katalog", label: "İş kataloğu" },
          { value: "pazarlamacilar", label: "Pazarlamacılar" },
        ]}
      />
      {sekme === "katalog" ? <KatalogSekmesi state={katalog} /> : <PazarlamacilarSekmesi katalog={katalog} />}
    </>
  );
}

function KatalogSekmesi({ state }: { state: Loaded<Katalog> }) {
  const [duzenlenen, setDuzenlenen] = useState<string | null>(null);
  return (
    <Async state={state}>
      {(d) => (
        <div className="space-y-6">
          <Card title="Kataloğa iş ekle">
            <IsFormu birimler={d.birimler} onDone={state.reload} />
          </Card>
          <Card>
            {d.isler.length === 0 ? (
              <Empty title="Katalog boş">Pazarlamacıların satabileceği ilk işi yukarıdan ekle.</Empty>
            ) : (
              <Table stack head={["İş", "Komisyon", "İşi yapan birim", "Pazarlamacılar", "Durum", ""]}>
                {d.isler.map((i) => (
                  <Fragment key={i.id}>
                    <tr>
                      <Td className="font-medium">
                        {i.ad}
                        {i.aciklama && <div className="line-clamp-2 max-w-md text-xs font-normal text-ink-2">{i.aciklama}</div>}
                      </Td>
                      <Td label="Komisyon" className="tabular-nums">{oranMetni(i.komisyon_orani)}</Td>
                      <Td label="İşi yapan birim">{i.birim?.ad ?? <span className="text-ink-2">—</span>}</Td>
                      <Td label="Pazarlamacılar">
                        {i.pazarlamacilar.length ? i.pazarlamacilar.map((p) => p.ad_soyad ?? "?").join(", ") : <span className="text-ink-2">Eşlenmedi</span>}
                      </Td>
                      <Td label="Durum">{i.aktif ? <Badge tone="good">Satışta</Badge> : <Badge tone="neutral">Pasif</Badge>}</Td>
                      <Td className="w-8">
                        <button type="button" aria-label={`${i.ad} düzenle`} className="text-ink-2 hover:text-ink" onClick={() => setDuzenlenen(duzenlenen === i.id ? null : i.id)}>
                          <Pencil size={14} />
                        </button>
                      </Td>
                    </tr>
                    {duzenlenen === i.id && (
                      <tr>
                        <td colSpan={6} className="bg-ink/3 px-4 py-4">
                          <IsFormu
                            is={i}
                            birimler={d.birimler}
                            onDone={() => {
                              setDuzenlenen(null);
                              state.reload();
                            }}
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </Table>
            )}
          </Card>
        </div>
      )}
    </Async>
  );
}

/** Yeni iş (is yoksa) ya da düzenleme; düzenlemede yalnızca değişen alanlar gönderilir. */
function IsFormu({ is, birimler, onDone }: { is?: SalesOffering; birimler: Katalog["birimler"]; onDone: () => void }) {
  const bos = { ad: "", aciklama: "", oran: "", birim_id: "", aktif: true };
  const ilk = is ? { ad: is.ad, aciklama: is.aciklama, oran: String(is.komisyon_orani).replace(".", ","), birim_id: is.birim?.id ?? "", aktif: is.aktif } : bos;
  const [f, setF] = useState(ilk);
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const a = useAction();
  const kaydet = async (e: FormEvent) => {
    e.preventDefault();
    const birim_id = f.birim_id || null;
    if (!is) {
      const ok = await a.run(
        () => send("POST", "marketing/offerings", { ad: f.ad, aciklama: f.aciklama, komisyon_orani: sayi(f.oran), birim_id }),
        "İş kataloğa eklendi; şimdi Pazarlamacılar sekmesinden eşleyebilirsin",
      );
      if (ok) {
        setF(bos);
        onDone();
      }
      return;
    }
    const govde: Record<string, unknown> = {};
    if (f.ad !== is.ad) govde.ad = f.ad;
    if (f.aciklama !== is.aciklama) govde.aciklama = f.aciklama;
    if (sayi(f.oran) !== is.komisyon_orani) govde.komisyon_orani = sayi(f.oran);
    if (birim_id !== (is.birim?.id ?? null)) govde.birim_id = birim_id;
    if (f.aktif !== is.aktif) govde.aktif = f.aktif;
    if (Object.keys(govde).length === 0) return onDone();
    if (await a.run(() => send("PATCH", `marketing/offerings/${is.id}`, govde))) onDone();
  };
  return (
    <form onSubmit={kaydet} className="space-y-4">
      <div className="grid gap-3 md:grid-cols-3">
        <Field label="İş adı">
          <Input required minLength={3} maxLength={120} placeholder="Ör. Kurumsal web sitesi" value={f.ad} onChange={(e) => set({ ad: e.target.value })} />
        </Field>
        <Field label="Komisyon (tahsilatın %)" hint="Ör. 10 ya da 12,5">
          <Input required inputMode="decimal" placeholder="10" value={f.oran} onChange={(e) => set({ oran: e.target.value })} />
        </Field>
        <Field label="İşi yapan birim" hint="Satış onaylanınca bu birime bağlanır.">
          <Select value={f.birim_id} onChange={(v) => set({ birim_id: v })} placeholder="Belirtilmedi" options={birimler.map((b) => ({ value: b.id, label: b.ad }))} />
        </Field>
      </div>
      <Field label="Tanıtım" hint="Pazarlamacı müşteriye anlatırken kullanır: kapsam, süre, fiyat aralığı.">
        <Textarea rows={3} maxLength={4000} value={f.aciklama} onChange={(e) => set({ aciklama: e.target.value })} />
      </Field>
      {is && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={f.aktif} onChange={(e) => set({ aktif: e.target.checked })} />
          Satışta (pasif iş pazarlamacıların listesinden düşer, yeni satış bildirilemez)
        </label>
      )}
      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={a.busy}>
          {is ? "Kaydet" : "Ekle"}
        </Button>
        <Feedback a={a} />
      </div>
    </form>
  );
}

function PazarlamacilarSekmesi({ katalog }: { katalog: Loaded<Katalog> }) {
  const state = useApi<Pazarlamacilar>("marketing/marketers");
  return (
    <Async state={state}>
      {(d) =>
        d.pazarlamacilar.length === 0 ? (
          <Card>
            <Empty title="Henüz pazarlamacı yok">Personel → Yeni kişi'den çalışma türü Pazarlamacı seçerek ekle; panele e-posta ve şifreyle girer.</Empty>
          </Card>
        ) : (
          <div className="space-y-4">
            {!katalog.data?.isler.some((i) => i.aktif) && <Notice tone="info">Katalogda satışta iş yok: önce İş kataloğu sekmesinden iş ekle.</Notice>}
            {d.pazarlamacilar.map((m) => (
              <Eslestirme key={m.calisan.employee_id} m={m} isler={katalog.data?.isler ?? []} onDone={() => (state.reload(), katalog.reload())} />
            ))}
          </div>
        )
      }
    </Async>
  );
}

function Eslestirme({ m, isler, onDone }: { m: Pazarlamacilar["pazarlamacilar"][number]; isler: SalesOffering[]; onDone: () => void }) {
  const mevcut = m.isler.map((i) => i.id);
  const [secili, setSecili] = useState<string[]>(mevcut);
  const a = useAction();
  // Satıştaki işler ve kişinin zaten eşlendiği pasif işler (pasif işe yeni eşleşme yapılmaz).
  const secenekler = isler.filter((i) => i.aktif || mevcut.includes(i.id)).map((i) => ({ value: i.id, label: i.aktif ? `${i.ad} · ${oranMetni(i.komisyon_orani)}` : `${i.ad} (pasif)` }));
  const degisti = [...secili].sort().join() !== [...mevcut].sort().join();
  const kaydet = () => void a.run(() => send("PUT", `marketing/marketers/${m.calisan.employee_id}/offerings`, { is_idleri: secili }), "Eşleşmeler kaydedildi").then((ok) => ok && onDone());
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="font-semibold">{m.calisan.ad_soyad ?? m.crm_personel_id}</div>
          <div className="text-xs text-ink-2">{[m.eposta, m.calisan.sehir].filter(Boolean).join(" · ")}</div>
        </div>
        <Badge tone={mevcut.length ? "info" : "neutral"}>{mevcut.length ? `${mevcut.length} iş` : "Eşlenmedi"}</Badge>
      </div>
      <div className="mt-4">{secenekler.length ? <ChipToggle options={secenekler} value={secili} onChange={setSecili} /> : <span className="text-sm text-ink-2">Satışta iş yok</span>}</div>
      <div className="mt-4 flex items-center gap-3">
        <Button variant="primary" disabled={!degisti || a.busy} onClick={kaydet}>
          Kaydet
        </Button>
        {degisti && <span className="text-xs text-ink-2">Yeni eklenen işler için pazarlamacıya bildirim gider.</span>}
        <Feedback a={a} />
      </div>
    </Card>
  );
}
