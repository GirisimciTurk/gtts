import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Entegrasyon testleri aynı test veritabanını sıfırlar; dosyalar sırayla çalışır.
    fileParallelism: false,
  },
});
