import { describe, expect, it } from "vitest";
import { mapLimit } from "../src/map-limit.js";

const bekle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("mapLimit", () => {
  it("aynı anda en fazla sınır kadar iş koşar; sonuç girdi sırasındadır", async () => {
    let calisan = 0;
    let enCok = 0;
    const out = await mapLimit([5, 1, 4, 2, 3, 1, 2, 5, 1, 3], 4, async (ms, i) => {
      calisan++;
      enCok = Math.max(enCok, calisan);
      await bekle(ms);
      calisan--;
      return i * 10;
    });
    expect(out).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
    expect(enCok).toBe(4);
    expect(await mapLimit([], 4, async () => 1)).toEqual([]);
  });

  it("hata olunca yeni iş başlatılmaz ve ilk hata döner", async () => {
    const baslayan: number[] = [];
    await expect(
      mapLimit([0, 1, 2, 3, 4, 5, 6, 7], 2, async (x) => {
        baslayan.push(x);
        await bekle(1);
        if (x === 1) throw new Error("bozuk");
        return x;
      }),
    ).rejects.toThrow("bozuk");
    await bekle(20);
    expect(baslayan.length).toBeLessThanOrEqual(3);
  });
});
