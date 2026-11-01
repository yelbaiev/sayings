import { convertMinor } from "@shared/money";
import type { Currency } from "@shared/currency";
import { useLiveQuery } from "dexie-react-hooks";
import { useCallback } from "react";
import { db } from "./dexie";

/**
 * The most recent rate held for each currency, for *current* figures like a net-worth total.
 *
 * Deliberately not used for historical reports: those read each transaction's own snapshotted
 * rate, so last year's totals do not move when today's rate does.
 */
export function useLatestRates(base: Currency): Map<string, number> {
  return (
    useLiveQuery(async () => {
      const rows = await db.fxRates.orderBy("on_date").toArray();
      const latest = new Map<string, number>([[base, 1]]);
      // Ascending by date, so the last write per currency wins.
      for (const row of rows) latest.set(row.quote, row.rate);
      return latest;
    }, [base]) ?? new Map<string, number>([[base, 1]])
  );
}

/** Converts to the household base currency at today's rate. Returns null if no rate is held. */
export function toBaseAtLatest(
  minor: number,
  currency: Currency,
  rates: Map<string, number>,
  base: Currency,
): number | null {
  if (currency === base) return minor;
  const rate = rates.get(currency);
  if (!rate) return null;
  return convertMinor(minor, rate, currency, base);
}

/**
 * Base currency to another, at today's rate. Null when no rate is held for it.
 *
 * The mirror of `toBaseAtLatest`, and the reason both exist rather than one with a flag: the map
 * holds base-per-quote, so one multiplies and the other divides, and a single function taking a
 * direction is a function whose call sites read the same whichever way they are wrong.
 */
export function fromBaseAtLatest(
  minor: number,
  currency: Currency,
  rates: Map<string, number>,
  base: Currency,
): number | null {
  if (currency === base) return minor;
  const rate = rates.get(currency);
  if (!rate) return null;
  return convertMinor(minor, 1 / rate, base, currency);
}

/**
 * Any currency to any other at today's rate, through the base. Null when either side has no rate.
 * For figures shown in every household currency at once — a budget limit as it is typed.
 */
export function useConvertAtLatest(
  base: Currency,
): (minor: number, from: Currency, to: Currency) => number | null {
  const rates = useLatestRates(base);
  return useCallback(
    (minor: number, from: Currency, to: Currency) => {
      if (from === to) return minor;
      const inBase = toBaseAtLatest(minor, from, rates, base);
      return inBase === null ? null : fromBaseAtLatest(inBase, to, rates, base);
    },
    [rates, base],
  );
}

/**
 * `toBaseAtLatest` bound to today's rates, for engines that take a converter — budget limits set in a
 * second currency. Stable while the rates are, so it can sit in a memo's dependencies.
 */
export function useToBase(base: Currency): (minor: number, currency: string) => number | null {
  const rates = useLatestRates(base);
  return useCallback(
    (minor: number, currency: string) => toBaseAtLatest(minor, currency as Currency, rates, base),
    [rates, base],
  );
}
