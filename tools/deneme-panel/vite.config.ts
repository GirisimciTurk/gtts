import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Panel deneme CRM'inin /panel/ yolunda sunulur (önekli: /deneme-crm/panel/); adresler göreli.
// Geliştirme: deneme CRM'i :9100'de çalışırken `pnpm dev` istekleri ona iletir.
export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "^/(ben|api/|giris|cikis|sifre|personel-sifre)": {
        target: process.env.DENEME_CRM ?? "http://localhost:9100",
        changeOrigin: true,
        rewrite: (p) => `/panel${p}`,
      },
    },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
