import type { Me } from "~/lib/api";

/**
 * The last profile `/api/me` returned, kept so the app can open with no network.
 *
 * The ledger is already on the device; what was missing was the one small answer the whole UI waits
 * for — who is signed in and which currency the household reports in. Without it a cold start in a
 * basement shop showed "Failed to fetch" in front of five years of local data.
 *
 * localStorage rather than Dexie: it is read synchronously before the first render, so a returning
 * user never sees the blank frame at all. It holds nothing the mirror does not already hold.
 */

const KEY = "sayings:me";

export function readCachedMe(): Me | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Me> | null;
    // Just enough shape to know it is a profile. Anything else is treated as no cache.
    if (!parsed || typeof parsed.id !== "string" || typeof parsed.base_currency !== "string") {
      return null;
    }
    return parsed as Me;
  } catch {
    return null;
  }
}

export function cacheMe(me: Me): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(me));
  } catch {
    // Private mode or a full quota: the app still works online, it just cannot cold-start offline.
  }
}

/** Called on sign-out and whenever the server says this browser is not signed in. */
export function clearCachedMe(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing to clear.
  }
}
