import { useEffect, useState } from "react";
import { useApp } from "~/app/AppContext";
import { acknowledgeConflicts, subscribeToSync, type SyncSnapshot } from "~/db/sync-client";
import { startReauth } from "~/lib/api";
import { formatRelativeTime } from "~/lib/format";
import { cn } from "~/lib/cn";

/**
 * Sync state, shown only when it needs attention.
 *
 * For an offline-first app holding the household's finances, the user must never have to wonder
 * whether their data made it. It used to say "just now" on every screen, all the time — and a
 * message that is always there stops being read. Now it appears when something is not done:
 * offline, entries still waiting to go, or no sync for a while. When all is well the header is
 * quiet, and a screen reader still hears the state through a hidden status.
 *
 * It also says the things that used to be counted and never shown: a session that needs signing in
 * again, an entry the server refused, sync that keeps failing, and an edit that lost to a newer one
 * from the other phone. Each of those was a way for the two phones to disagree with nothing on
 * screen to say so.
 */

/** Past this, a quiet "synced" becomes worth saying out loud, with how long ago. */
const STALE_MS = 60 * 60_000;
/** One failed attempt is a tunnel. This many in a row is worth a word. */
const FAILING_AFTER = 3;

const PILL =
  "inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-xs text-muted-foreground";
export function SyncPill() {
  const { t, locale } = useApp();
  const [snapshot, setSnapshot] = useState<SyncSnapshot | null>(null);
  // A ticking clock rather than Date.now() in render. Besides being the pure way to do it,
  // it is what makes the label age from "just now" to "5 minutes ago" without a re-render
  // happening to come along.
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => subscribeToSync(setSnapshot), []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  if (!snapshot) return null;

  const { status, pending, rejected, failures, healedConflicts, lastSyncedAt } = snapshot;

  /** The dot is the message: green synced, pulsing while syncing, amber pending, red offline. */
  let dot = "bg-income";
  let label: string;
  // Whether the pill is worth showing. Everything else is the normal, healthy state.
  let visible = true;
  /** What a tap does, for the two states a tap can do something about. */
  let action: (() => void) | null = null;

  if (status === "offline") {
    dot = "bg-expense";
    label = t("sync.offline");
  } else if (status === "reauth") {
    dot = "bg-expense";
    label = t("sync.signIn");
    action = startReauth;
  } else if (rejected > 0) {
    // Ahead of "pending": these are not on their way, and the repair is in Settings.
    dot = "bg-expense";
    label = t("sync.rejected", { count: rejected });
  } else if (failures >= FAILING_AFTER) {
    dot = "bg-warning";
    label = pending > 0 ? `${t("sync.failing")} · ${t("sync.pending", { count: pending })}` : t("sync.failing");
  } else if (pending > 0) {
    // Syncing *something the person entered* is worth seeing; a background poll is not.
    dot = status === "syncing" ? "animate-pulse bg-transfer" : "bg-warning";
    label = status === "syncing" ? t("sync.syncing") : t("sync.pending", { count: pending });
  } else if (healedConflicts > 0) {
    dot = "bg-warning";
    label = t("sync.replaced", { count: healedConflicts });
    action = acknowledgeConflicts;
  } else if (lastSyncedAt && now - lastSyncedAt > STALE_MS) {
    dot = "bg-warning";
    label = t("sync.lastSynced", { time: formatRelativeTime(lastSyncedAt, locale, now) });
  } else {
    visible = false;
    label = lastSyncedAt ? t("sync.justNow") : t("sync.syncing");
  }

  if (!visible) {
    return (
      <span className="sr-only" role="status">
        {`${t("sync.synced")}: ${label}`}
      </span>
    );
  }

  const content = (
    <>
      <span className={cn("size-[7px] shrink-0 rounded-full", dot)} aria-hidden />
      {label}
    </>
  );

  if (action) {
    return (
      <button type="button" className={cn(PILL, "min-h-11 cursor-pointer")} onClick={action}>
        {content}
      </button>
    );
  }

  return (
    <span
      className={PILL}
      role="status"
      // The visible text is deliberately terse — the dot's colour already says "synced" — but
      // screen readers get the full sentence, where colour conveys nothing.
      aria-label={`${t("sync.synced")}: ${label}`}
    >
      {content}
    </span>
  );
}
