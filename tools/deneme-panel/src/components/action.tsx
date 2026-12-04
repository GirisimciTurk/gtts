import { useCallback, useState } from "react";
import { ApiError } from "../api";
import { Notice } from "./ui";

export const errText = (e: unknown) => (e instanceof ApiError ? e.message : "İşlem yapılamadı");

/** Bir yazma işlemi: meşgul durumu, hata ve başarı iletisi. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const run = useCallback(async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      await fn();
      if (ok) setDone(ok);
      return true;
    } catch (e) {
      setError(errText(e));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, done, run, clear: () => (setError(null), setDone(null)) };
}

export function Feedback({ a }: { a: ReturnType<typeof useAction> }) {
  if (a.error) return <Notice tone="critical">{a.error}</Notice>;
  if (a.done) return <Notice tone="good">{a.done}</Notice>;
  return null;
}
