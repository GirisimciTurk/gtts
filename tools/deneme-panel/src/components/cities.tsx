import { Clock3 } from "lucide-react";
import { useEffect, useState } from "react";
import { CAKISMA, saatDilimde, SEHIRLER, yerelAn } from "../sehirler";

/** Yarım dakikada bir ve sekmeye dönünce yenilenen "şimdi". */
function useSimdi(): Date {
  const [simdi, setSimdi] = useState(() => new Date());
  useEffect(() => {
    const z = setInterval(() => setSimdi(new Date()), 30_000);
    const gor = () => document.visibilityState === "visible" && setSimdi(new Date());
    document.addEventListener("visibilitychange", gor);
    return () => {
      clearInterval(z);
      document.removeEventListener("visibilitychange", gor);
    };
  }, []);
  return simdi;
}

/**
 * Dört şehrin yerel saati ve Altın Çakışma Penceresinin her şehirdeki karşılığı (yaz saati hesaba katılır).
 * `sayilar` verilirse şehir başına kişi sayısı da yazılır.
 */
export function SehirSeridi({ sayilar }: { sayilar?: Map<string, number> }) {
  const simdi = useSimdi();
  // Pencerenin günü İstanbul takvimiyle (Boston'da akşam olsa da İstanbul'un o günü).
  const gun = new Intl.DateTimeFormat("en-CA", { timeZone: CAKISMA.saat_dilimi }).format(simdi);
  const bas = yerelAn(gun, CAKISMA.baslangic, CAKISMA.saat_dilimi);
  const bit = yerelAn(gun, CAKISMA.bitis, CAKISMA.saat_dilimi);
  const acik = simdi >= bas && simdi < bit;
  return (
    <section className="mb-4 rounded-xl bg-surface p-4 ring-1 ring-black/5 dark:ring-white/10" aria-label="Şehirler ve Altın Çakışma Penceresi">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Clock3 size={15} /> Altın Çakışma Penceresi
          <span className={acik ? "rounded-full bg-good/12 px-2 py-0.5 text-xs text-good-ink" : "rounded-full bg-ink-2/12 px-2 py-0.5 text-xs text-ink-2"}>
            {acik ? "Şu an açık" : "Şu an kapalı"}
          </span>
        </h2>
        <p className="text-xs text-ink-2">Tam zamanlılar için ortak toplantı saati; serbest uzmanlar için gönüllü iletişim aralığı, zorunlu değil.</p>
      </div>
      <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {SEHIRLER.map((s) => (
          <li key={s.ad} className="rounded-lg bg-ink/[0.03] px-3 py-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-sm font-medium">{s.ad}</span>
              <span className="tabular text-lg leading-6 font-semibold">{saatDilimde(simdi, s.saat_dilimi)}</span>
            </div>
            <div className="mt-0.5 flex items-baseline justify-between gap-2 text-xs text-ink-2">
              <span className="tabular whitespace-nowrap">
                {saatDilimde(bas, s.saat_dilimi)}–{saatDilimde(bit, s.saat_dilimi)}
              </span>
              {sayilar && <span className="whitespace-nowrap">{sayilar.get(s.ad) ?? 0} kişi</span>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
