/** Akşam raporundaki "Bugün ne başardın?" yanıtları; yanıt yoksa hiçbir şey görünmez. */
export function BasariListesi({ baslik, basarilar }: { baslik: string; basarilar: string[] }) {
  if (!basarilar.length) return null;
  return (
    <div className="rounded-lg bg-ink/4 p-3 text-sm">
      <div className="text-xs font-medium text-ink-2">{baslik}</div>
      <ul className="mt-1 list-disc space-y-1 pl-5 break-words whitespace-pre-line">
        {basarilar.map((b, i) => (
          <li key={i}>{b}</li>
        ))}
      </ul>
    </div>
  );
}
