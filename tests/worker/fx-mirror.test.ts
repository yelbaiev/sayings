import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { rateCount, ratesSince, storeRates } from "../../worker/fx";

/**
 * What the device's rate mirror is built from: rates by date, and how many there are in all.
 *
 * The count is what lets a phone notice rates stored for dates *behind* the newest one it holds —
 * the pull by date alone can never show it those.
 */

const usd = (onDate: string, rate: number) =>
  ({ onDate, quote: "USD", rate, source: "nbu" }) as const;

beforeEach(async () => {
  await env.DB.prepare(`DELETE FROM fx_rates WHERE on_date > '1970-01-01'`).run();
});

describe("the rates a device mirrors", () => {
  it("a pull by date misses a rate stored later for an earlier date; the count gives it away", async () => {
    await storeRates(env.DB, [usd("2026-11-20", 41), usd("2026-11-21", 41.1)], "UAH");
    const before = await rateCount(env.DB);

    // The phone now holds everything up to the 21st. A backfill then fills in 2021.
    await storeRates(env.DB, [usd("2021-03-01", 27.9)], "UAH");

    const fromNewest = await ratesSince(env.DB, "2026-11-14");
    expect(fromNewest.map((row) => row.on_date)).toEqual(["2026-11-20", "2026-11-21"]);
    expect(await rateCount(env.DB)).toBe(before + 1);
  });

  it("counts exactly what a pull from the beginning returns", async () => {
    await storeRates(env.DB, [usd("2021-03-01", 27.9), usd("2026-11-21", 41.1)], "UAH");
    expect(await rateCount(env.DB)).toBe((await ratesSince(env.DB, "1970-01-01")).length);
  });

  it("does not grow when a day is fetched again", async () => {
    await storeRates(env.DB, [usd("2026-11-21", 41.1)], "UAH");
    const before = await rateCount(env.DB);
    await storeRates(env.DB, [usd("2026-11-21", 41.15)], "UAH");
    expect(await rateCount(env.DB)).toBe(before);
  });
});
