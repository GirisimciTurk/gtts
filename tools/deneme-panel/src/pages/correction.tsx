/**
 * Kendi günüm için düzeltme talebi (POST /corrections). Talep doğrudan yöneticiye gider; onaylanınca
 * ayrı kayıt olarak eklenir, ham veri değişmez. Saatler iş gününün (05:00–05:00) içinde ve geçmişte olmalı.
 */
import type { MyDayResponse } from "@gtts/api";
import { Send } from "lucide-react";
import { useState, type FormEvent } from "react";
import { send } from "../api";
import { Feedback, useAction } from "../components/action";
import { Button, Field, Input, Notice, Select } from "../components/ui";
import { gunEkle, saat } from "../format";

type Baglam = MyDayResponse["duzeltme_baglami"];
type Tur = "MESAI" | "SINIFLANDIRMA" | "GOREV" | "SAHA";

export const DUZELTME_TURU: Record<Tur, string> = {
  MESAI: "Geliş / çıkış saati",
  SINIFLANDIRMA: "Toplantı, mola ya da diğer",
  GOREV: "Göreve yaz",
  SAHA: "Müşterideydim",
};

/** İş günü 05:00'te başlar: 05:00'ten önceki saat ertesi takvim gününe düşer. */
function an(tarih: string, hhmm: string): string {
  const gun = hhmm < "05:00" ? gunEkle(tarih, 1) : tarih;
  return new Date(`${gun}T${hhmm}:00`).toISOString();
}

export function CorrectionForm({ tarih, baglam, gelis, cikis, onDone }: { tarih: string; baglam: Baglam; gelis: string | null; cikis: string | null; onDone: () => void }) {
  const [tur, setTur] = useState<Tur>("MESAI");
  const [f, setF] = useState({
    gelis: gelis ? saat(gelis) : "",
    cikis: cikis ? saat(cikis) : "",
    bas: "",
    bit: "",
    kategori: "TOPLANTI",
    task_id: baglam.gorevler[0]?.id ?? "",
    musteri: "",
    not: "",
    gerekce: "",
  });
  const a = useAction();
  const enGec = saat(baglam.en_gec);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const aralik = () => ({ baslangic: an(tarih, f.bas), bitis: an(tarih, f.bit) });
    const degisiklik =
      tur === "MESAI"
        ? { tur, gelis: f.gelis ? an(tarih, f.gelis) : null, cikis: f.cikis ? an(tarih, f.cikis) : null }
        : tur === "SINIFLANDIRMA"
          ? { tur, aralik: aralik(), kategori: f.kategori }
          : tur === "GOREV"
            ? { tur, aralik: aralik(), task_id: f.task_id }
            : { tur, aralik: aralik(), crm_musteri_id: f.musteri.trim() || null, not_metni: f.not.trim() || null };
    const ok = await a.run(() => send("POST", "corrections", { tarih, degisiklik, gerekce: f.gerekce.trim() }), "Talep yöneticine gönderildi");
    if (ok) setTimeout(onDone, 1200);
  };

  if (!baglam.acik) return <Notice tone="info">Bu gün henüz başlamadı; düzeltme yalnızca geçmiş saatler için açılabilir.</Notice>;

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="Ne düzeltilsin">
        <Select value={tur} onChange={(v) => setTur(v as Tur)} options={(Object.keys(DUZELTME_TURU) as Tur[]).filter((t) => t !== "GOREV" || baglam.gorevler.length > 0).map((t) => ({ value: t, label: DUZELTME_TURU[t] }))} />
      </Field>
      {tur === "MESAI" ? (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Geliş">
            <Input type="time" value={f.gelis} onChange={(e) => setF({ ...f, gelis: e.target.value })} />
          </Field>
          <Field label="Çıkış">
            <Input type="time" value={f.cikis} onChange={(e) => setF({ ...f, cikis: e.target.value })} />
          </Field>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Başlangıç">
            <Input type="time" required value={f.bas} onChange={(e) => setF({ ...f, bas: e.target.value })} />
          </Field>
          <Field label="Bitiş">
            <Input type="time" required value={f.bit} onChange={(e) => setF({ ...f, bit: e.target.value })} />
          </Field>
        </div>
      )}
      <p className="-mt-2 text-xs text-ink-2">İş günü 05:00'te başlar; en geç {enGec}. Gece yarısından sonraki saatler ertesi sabah 05:00'e kadar bu güne sayılır.</p>
      {tur === "SINIFLANDIRMA" && (
        <Field label="Bu aralık">
          <Select
            value={f.kategori}
            onChange={(v) => setF({ ...f, kategori: v })}
            options={[
              { value: "TOPLANTI", label: "Toplantıydı" },
              { value: "MOLA", label: "Molaydı" },
              { value: "DIGER", label: "Diğer (iş dışı)" },
            ]}
          />
        </Field>
      )}
      {tur === "GOREV" && (
        <Field label="Görev">
          <Select value={f.task_id} onChange={(v) => setF({ ...f, task_id: v })} options={baglam.gorevler.map((g) => ({ value: g.id, label: g.baslik }))} />
        </Field>
      )}
      {tur === "SAHA" && (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Müşteri (isteğe bağlı)">
            <Input maxLength={100} value={f.musteri} onChange={(e) => setF({ ...f, musteri: e.target.value })} />
          </Field>
          <Field label="Not (isteğe bağlı)">
            <Input maxLength={500} value={f.not} onChange={(e) => setF({ ...f, not: e.target.value })} />
          </Field>
        </div>
      )}
      <Field label="Gerekçe" hint="Yöneticin bu açıklamayı görür.">
        <Input required maxLength={1000} value={f.gerekce} placeholder="Ör. Ajan kapalıydı, 08:45'te geldim" onChange={(e) => setF({ ...f, gerekce: e.target.value })} />
      </Field>
      <Feedback a={a} />
      <Button type="submit" variant="primary" disabled={a.busy || !!a.done}>
        <Send size={15} /> Talebi gönder
      </Button>
    </form>
  );
}
