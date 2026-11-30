import { afterEach, describe, expect, it, vi } from "vitest";
import { ecb } from "../../worker/fx/ecb";
import { fetchRatesForDate } from "../../worker/fx";
import { nbu } from "../../worker/fx/nbu";

/**
 * The two rate sources, against the shapes their upstreams actually return.
 *
 * Nothing here reaches the network. What is being pinned is the reading of a response: a wrong
 * field, a missed "per 100 units" or an un-inverted quote produces a plausible number that goes
 * straight into every total, and no later step questions it.
 */

function respondWith(handler: (url: string) => unknown, status = 200) {
  const seen: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      seen.push(String(input));
      return new Response(JSON.stringify(handler(String(input))), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("NBU", () => {
  // The shape of bank.gov.ua/NBU_Exchange/exchange_site, figures from 2026-08-04.
  const published = [
    { cc: "USD", rate: 44.7876, units: 1, rate_per_unit: 44.7876, exchangedate: "04.08.2026" },
    { cc: "EUR", rate: 51.6423, units: 1, rate_per_unit: 51.6423, exchangedate: "04.08.2026" },
    { cc: "HUF", rate: 12.9, units: 100, rate_per_unit: 0.129, exchangedate: "04.08.2026" },
  ];

  it("asks for the date in NBU's own form", async () => {
    const seen = respondWith(() => published);
    await nbu.fetch("2026-08-04", ["USD"]);
    expect(seen[0]).toContain("date=20260804");
    expect(seen[0]).toContain("json");
  });

  it("returns hryvnia per one unit of each currency asked for, and only those", async () => {
    respondWith(() => published);
    const rates = await nbu.fetch("2026-08-04", ["USD", "EUR"]);
    expect([...rates]).toEqual([
      ["USD", 44.7876],
      ["EUR", 51.6423],
    ]);
  });

  it("reads a currency quoted per 100 units as per one", async () => {
    respondWith(() => published);
    expect((await nbu.fetch("2026-08-04", ["HUF"])).get("HUF")).toBe(0.129);
  });

  it("divides by the units itself when the per-unit figure is missing", async () => {
    respondWith(() => [{ cc: "HUF", rate: 12.9, units: 100 }]);
    expect((await nbu.fetch("2026-08-04", ["HUF"])).get("HUF")).toBeCloseTo(0.129, 10);
  });

  it("leaves out a currency it has no usable figure for, without failing the day", async () => {
    respondWith(() => [
      { cc: "USD", rate_per_unit: 44.7876 },
      { cc: "EUR", rate_per_unit: 0 },
      { cc: "PLN", rate: 11.2 },
    ]);
    const rates = await nbu.fetch("2026-08-04", ["USD", "EUR", "PLN", "CHF"]);
    expect([...rates.keys()]).toEqual(["USD"]);
  });

  it("fails loudly on an error status or a body that is not a list", async () => {
    respondWith(() => ({ message: "down" }), 503);
    await expect(nbu.fetch("2026-08-04", ["USD"])).rejects.toThrow("NBU responded 503");
    respondWith(() => ({ message: "maintenance" }));
    await expect(nbu.fetch("2026-08-04", ["USD"])).rejects.toThrow("unexpected shape");
  });
});

describe("ECB", () => {
  // The shape of api.frankfurter.app/<date>: units of each currency per one euro.
  const published = { base: "EUR", date: "2026-08-04", rates: { USD: 1.16, PLN: 4.25 } };

  it("asks for the date with the euro as base and only the currencies wanted", async () => {
    const seen = respondWith(() => published);
    await ecb.fetch("2026-08-04", ["USD", "EUR", "PLN"]);
    expect(seen[0]).toBe("https://api.frankfurter.app/2026-08-04?base=EUR&symbols=USD,PLN");
  });

  it("inverts each figure to euro per one unit", async () => {
    respondWith(() => published);
    const rates = await ecb.fetch("2026-08-04", ["USD", "PLN"]);
    expect(rates.get("USD")).toBeCloseTo(1 / 1.16, 12);
    expect(rates.get("PLN")).toBeCloseTo(1 / 4.25, 12);
  });

  it("makes no request when only the euro is asked for", async () => {
    const seen = respondWith(() => published);
    expect((await ecb.fetch("2026-08-04", ["EUR"])).size).toBe(0);
    expect(seen).toHaveLength(0);
  });

  it("leaves out a currency the response does not carry or carries as nonsense", async () => {
    respondWith(() => ({ rates: { USD: 1.16, PLN: 0 } }));
    const rates = await ecb.fetch("2026-08-04", ["USD", "PLN", "CHF"]);
    expect([...rates.keys()]).toEqual(["USD"]);
  });

  it("fails loudly on an error status or a body without rates", async () => {
    respondWith(() => ({}), 404);
    await expect(ecb.fetch("2026-08-04", ["USD"])).rejects.toThrow("Frankfurter responded 404");
    respondWith(() => ({ message: "not found" }));
    await expect(ecb.fetch("2026-08-04", ["USD"])).rejects.toThrow("unexpected shape");
  });
});

describe("a day's rates for a household", () => {
  const nbuDay = [
    { cc: "USD", rate_per_unit: 44.7876 },
    { cc: "EUR", rate_per_unit: 51.6423 },
  ];

  it("in hryvnia: straight from NBU, one request", async () => {
    const seen = respondWith(() => nbuDay);
    const rates = await fetchRatesForDate("2026-08-04", ["USD", "EUR"], "UAH");
    expect(seen).toHaveLength(1);
    expect(rates).toEqual([
      { onDate: "2026-08-04", quote: "USD", rate: 44.7876, source: "nbu" },
      { onDate: "2026-08-04", quote: "EUR", rate: 51.6423, source: "nbu" },
    ]);
  });

  it("in euro, holding hryvnia: cross-rated through NBU, the right way up", async () => {
    respondWith((url) => (url.includes("bank.gov.ua") ? nbuDay : { rates: { USD: 1.16 } }));
    const rates = await fetchRatesForDate("2026-08-04", ["UAH", "USD"], "EUR");
    const uah = rates.find((rate) => rate.quote === "UAH")!;
    const usd = rates.find((rate) => rate.quote === "USD")!;

    // One hryvnia is about two euro cents. Inverted, this would be 51.64.
    expect(uah.rate).toBeCloseTo(1 / 51.6423, 10);
    expect(uah.source).toBe("nbu");
    expect(usd.rate).toBeCloseTo(1 / 1.16, 10);
    expect(usd.source).toBe("ecb");
  });

  it("in dollars, holding euro: the ECB's own pivot is priced too", async () => {
    respondWith(() => ({ rates: { USD: 1.16 } }));
    const rates = await fetchRatesForDate("2026-08-04", ["EUR"], "USD");
    expect(rates).toHaveLength(1);
    expect(rates[0]!.rate).toBeCloseTo(1.16, 10);
  });

  it("keeps one source's rates when the other is down", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) =>
        String(input).includes("bank.gov.ua")
          ? new Response("down", { status: 503 })
          : new Response(JSON.stringify({ rates: { USD: 1.16 } }), {
              headers: { "content-type": "application/json" },
            }),
      ),
    );
    const rates = await fetchRatesForDate("2026-08-04", ["UAH", "USD"], "EUR");
    expect(rates.map((rate) => rate.quote)).toEqual(["USD"]);
  });
});
