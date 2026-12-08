import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { reportError } from "./api";
import { eklentiHatasi } from "./hata";
import "./index.css";

// Yakalanmamış hatalar hata kaydına (Sistem → Hatalar); tarayıcı eklentilerinin hataları dışında.
window.addEventListener("error", (e) => {
  const yigin = (e.error as Error | undefined)?.stack;
  if (eklentiHatasi(e.filename, yigin)) return;
  reportError("HATA", e.message || "betik hatası", { dosya: e.filename?.split("/").pop(), satir: e.lineno, sutun: e.colno, yigin });
});
window.addEventListener("unhandledrejection", (e) => {
  const r = e.reason as { message?: string; stack?: string; status?: number } | undefined;
  // Zaman Servisinin iş kuralı yanıtları (4xx) hata değildir; sunucu hataları sunucuda zaten kaydedilir.
  if (typeof r?.status === "number" || eklentiHatasi(undefined, r?.stack)) return;
  reportError("HATA", r?.message ?? String(e.reason), { tur: "yakalanmamış söz reddi", yigin: r?.stack });
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
