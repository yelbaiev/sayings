import type { Currency } from "@shared/currency";
import type { Transaction } from "@shared/schema";
import { useEffect, useState } from "react";
import { rateFor } from "~/lib/fx";

/**
 * The exchange rate an entry will be saved with: the one from our sources, and the one typed over it.
 *
 * Both are tagged with what they are a rate *for*, and the tag is the point. A rate is only
 * meaningful for one currency on one date, and all three of those move while the sheet is open —
 * switching to a euro card, then to a dollar one, then changing the date. Untagged, the previous
 * answer stays in state looking current: a euro rate applied to a dollar amount is not an error, it
 * is a number 7% wrong that nothing questions.
 *
 * Tagging also removes the need to clear either one in an effect, which is where the cascading
 * render would have come from.
 */
export function useEntryRate({
  currency,
  occurredOn,
  baseCurrency,
  editing,
}: {
  currency: Currency;
  occurredOn: string;
  baseCurrency: Currency;
  editing?: Transaction | undefined;
}) {
  const [sourceRate, setSourceRate] = useState<{
    for: string;
    rate: number;
    estimated: boolean;
  } | null>(null);
  /** Whether the rate editor is showing. Closed by default: seeing the figure is the common need. */
  const [rateOpen, setRateOpen] = useState(false);
  const [manualEntry, setManualEntry] = useState<{ currency: Currency; text: string } | null>(
    // An existing transaction whose rate was corrected by hand keeps that correction, and keeps it as
    // a correction: reverting to the reference rate has to be a deliberate act.
    editing?.fx_source === "manual"
      ? { currency: editing.currency as Currency, text: String(editing.fx_rate) }
      : null,
  );

  /** What a rate in state has to be a rate for, to still be the right one. */
  const rateKey = `${currency}:${occurredOn}:${baseCurrency}`;

  useEffect(() => {
    let live = true;
    // Called even when the currency is the base, where it answers 1 with no I/O. One path rather than
    // a synchronous branch that sets state during the effect — which is what triggers a cascade.
    void rateFor(currency, occurredOn, baseCurrency).then((found) => {
      if (live) setSourceRate({ for: rateKey, ...found });
    });
    return () => {
      live = false;
    };
  }, [currency, occurredOn, baseCurrency, rateKey]);

  /*
   * Derived rather than stored so the field and the save can never disagree — the bug this shape
   * prevents is a rate shown on screen and a different one written to the row.
   */
  const resolvedRate = sourceRate?.for === rateKey ? sourceRate : null;
  const rateText = manualEntry?.currency === currency ? manualEntry.text : null;
  const typedRate = rateText === null ? null : Number(rateText.replace(",", "."));
  const manualRate =
    typedRate !== null && Number.isFinite(typedRate) && typedRate > 0 ? typedRate : null;

  return {
    /** The source's rate for this currency and date, or null until it has been looked up. */
    resolvedRate,
    /** The rate as typed, or null when nobody has typed one for this currency. */
    rateText,
    /** The typed rate as a usable number, or null. */
    manualRate,
    rateOpen,
    setRateOpen,
    typeRate: (text: string) => setManualEntry({ currency, text }),
    resetRate: () => setManualEntry(null),
    /**
     * The rate to save with: the one already on screen, not a fresh lookup.
     *
     * Re-fetching at save would discard a correction the person just typed — and would do it
     * silently, because the saved amount would still look plausible. The lookup is only for the
     * case where the effect has not resolved yet, which the sheet's own state machine makes nearly
     * impossible.
     */
    rateToSave: async () => resolvedRate ?? (await rateFor(currency, occurredOn, baseCurrency)),
  };
}
