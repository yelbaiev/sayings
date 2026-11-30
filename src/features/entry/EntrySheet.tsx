import { convertMinor } from "@shared/money";
import { type Currency } from "@shared/currency";
import type { TxKind } from "@shared/money";
import type { Transaction } from "@shared/schema";
import { useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "~/app/AppContext";
import { getDevicePrefs, setDevicePrefs, type DevicePrefs } from "~/db/dexie";
import { newId, put, putMany, remove } from "~/db/mutations";
import { buildTransaction } from "~/db/transaction-row";
import { useAccounts, useCategories, useMembers, useTransactions } from "~/db/queries";
import { EMPTY_EXPRESSION, evaluate, fromMinor, type Expression } from "~/lib/calc";
import { Button } from "~/ui/Button";
import { addDaysIso, formatMoney, todayIso } from "~/lib/format";
import { findLikelyDuplicate, resolveAccountId } from "~/lib/predict";
import { Chip, Sheet, type ToastSpec } from "~/ui";
import { cn } from "~/lib/cn";
import { HoldButton } from "~/ui/HoldButton";
import { CARD } from "~/ui/recipes";
import { AmountDisplay } from "./AmountDisplay";
import { Keypad } from "./Keypad";
import { KindSwitch } from "./KindSwitch";
import { EntryRow } from "./EntryRow";
import { makeRecurring } from "./make-recurring";
import { AccountSheet, CategorySheet } from "./PickerSheets";
import { RateField, formatRate } from "./RateField";
import { DateChip } from "./DateChip";
import { ReceiptField } from "./ReceiptField";
import { SplitSheet } from "./SplitSheet";
import { TransferDestination } from "./TransferDestination";
import { useAmountKeyboard } from "./useAmountKeyboard";
import { useEntryRate } from "./useEntryRate";
import { haptic } from "~/lib/haptics";

/**
 * The amount-first entry sheet.
 *
 * The order is deliberate: the amount is what must not be got wrong and is freshest in
 * memory at the till, while the category and account can usually be predicted. In the common
 * case that makes an entry "type the number, tap a tile, tap save" — around three seconds,
 * with no typing beyond the amount.
 *
 * The save is optimistic and never awaits the network. See src/db/mutations.ts.
 *
 * This file holds the form's state and its two saves. The parts with a life of their own are
 * beside it: the rate (useEntryRate), the hardware keyboard (useAmountKeyboard), the amount block
 * (AmountDisplay), the kind switch, a transfer's destination, and "make recurring".
 */

/* Seven, not six: the grid is four columns and the "All" button occupies a cell, so six left a
   single empty slot in the second row. Seven fills both rows exactly. */

export function EntrySheet({
  editing,
  initialKind,
  contextAccountId,
  onClose,
  onSaved,
}: {
  editing?: Transaction | undefined;
  /** Preselects the kind, for the e/i/t keyboard shortcuts. Ignored when editing. */
  initialKind?: TxKind | undefined;
  /** The account whose transactions are being viewed, if any — see resolveAccountId. */
  contextAccountId?: string | null | undefined;
  onClose: () => void;
  onSaved: (toast?: ToastSpec) => void;
}) {
  const { t, me, locale, baseCurrency } = useApp();
  const liveAccounts = useAccounts();
  const everyAccount = useAccounts(true);
  /*
   * The accounts on offer, plus the ones this entry is already on if they have since been archived.
   *
   * The list used to be live accounts only, with "not found" falling back to the first of them. So
   * opening an old entry on a closed card to fix its note, and saving, moved it to another account
   * and re-read its amount in that account's currency — a thousand hryvnias became a thousand euros.
   */
  const accounts = useMemo(() => {
    if (!editing) return liveAccounts;
    const kept = everyAccount.filter(
      (a) =>
        a.archived !== 0 && (a.id === editing.account_id || a.id === editing.to_account_id),
    );
    return kept.length ? [...liveAccounts, ...kept] : liveAccounts;
  }, [liveAccounts, everyAccount, editing]);
  const allCategories = useCategories();
  const members = useMembers();
  const transactions = useTransactions();

  const [kind, setKind] = useState<TxKind>(editing?.kind ?? initialKind ?? "expense");
  // Seeded from the row being edited. Previously this always started empty, so opening an
  // existing transaction showed 0 while its category and account were correctly preselected —
  // and saving would have overwritten a real amount with whatever was retyped.
  const [expression, setExpression] = useState<Expression>(() =>
    editing ? fromMinor(editing.amount_minor, editing.currency as Currency) : EMPTY_EXPRESSION,
  );
  const [categoryId, setCategoryId] = useState<string | null>(editing?.category_id ?? null);
  const [accountOverride, setAccountOverride] = useState<string | null>(
    editing?.account_id ?? null,
  );
  const [toAccountId, setToAccountId] = useState<string | null>(editing?.to_account_id ?? null);
  /* The destination leg of a cross-currency transfer, in its own account's minor units. */
  const [toAmountMinor, setToAmountMinor] = useState<number | null>(
    editing?.to_amount_minor ?? null,
  );
  const [occurredOn, setOccurredOn] = useState(editing?.occurred_on ?? todayIso());
  const [note, setNote] = useState(editing?.note ?? "");
  const [receiptKey, setReceiptKey] = useState<string | null>(editing?.receipt_key ?? null);
  /**
   * Closed until the amount field is tapped.
   *
   * The keypad occupies the bottom third of the sheet, so leaving it up hides the date, category
   * and note fields and makes the form look like it only has one input. One extra tap on the
   * amount buys a form you can actually see.
   */
  const [keypadOpen, setKeypadOpen] = useState(false);
  const [splitting, setSplitting] = useState(false);
  /**
   * Which picker is open, if any.
   *
   * A picker is a sheet over the form rather than an expansion inside it, so this changes what is on
   * top of the screen and never what the form beneath it measures. That is the property the layout
   * depends on: with the form's height fixed, the keypad below it cannot push a field out of view.
   */
  const [picker, setPicker] = useState<null | "account" | "to" | "category">(null);
  const [prefs, setPrefs] = useState<DevicePrefs | null>(null);
  // Captured once when the sheet opens: the duplicate window is relative to that moment,
  // and reading the clock during render would make the memo impure.
  const [nowMs] = useState(() => Date.now());

  // Preselect the account this category was last paid from. Derived rather than stored in an
  // effect: an effect that setStates on every category change causes a cascading render, and
  // the value is a pure function of (category, history, prefs) anyway. An explicit tap wins.
  const predictedAccountId = useMemo(
    () =>
      resolveAccountId({
        contextAccountId,
        categoryId,
        lastByCategory: prefs?.lastAccountByCategory,
        defaultAccountId: me.default_account_id ?? null,
        transactions,
        /*
         * Accounts excluded from totals are never *predicted*, only ever chosen deliberately.
         *
         * "История Saldo" holds imported and hand-entered history and is excluded from balances.
         * Without this filter, logging one historical grocery run against it would teach
         * lastAccountByCategory that groceries belong to Saldo — and the next real grocery
         * expense would silently land in an account that does not move any balance. Still fully
         * selectable in the picker below; just never offered on its own.
         */
        availableIds: accounts.filter((a) => a.exclude_from_totals === 0).map((a) => a.id),
      }),
    [contextAccountId, categoryId, prefs, me.default_account_id, transactions, accounts],
  );

  const accountId = accountOverride ?? predictedAccountId;
  /*
   * A new entry starts on the first account when nothing better is known. An existing one never
   * does: if its account cannot be found — deleted, or not loaded yet — there is no account, the
   * form asks for one, and Save stays off until it has it.
   */
  const account = accounts.find((a) => a.id === accountId) ?? (editing ? undefined : accounts[0]);
  // Never the source itself. The "to" picker already leaves the source out, but the source can be
  // changed afterwards; a transfer from an account to itself fails the server's schema and, being
  // in the outbox, blocked every sync after it. Read as unchosen, it asks for a destination instead.
  const toAccount = accounts.find((a) => a.id === toAccountId && a.id !== account?.id);
  const currency: Currency = (account?.currency as Currency) ?? baseCurrency;

  const { resolvedRate, rateText, manualRate, rateOpen, setRateOpen, typeRate, resetRate, rateToSave } =
    useEntryRate({ currency, occurredOn, baseCurrency, editing });
  const amountMinor = evaluate(expression, currency);
  /** What this costs the household, at whatever rate is in force — source or corrected. */
  const convertedMinor = useMemo(
    () => convertMinor(amountMinor, manualRate ?? resolvedRate?.rate ?? 1, currency, baseCurrency),
    [amountMinor, manualRate, resolvedRate, currency, baseCurrency],
  );

  /*
   * In seeded order, on purpose — never re-ranked by usage.
   *
   * The decay-weighted ranking that ordered the old quick tiles made sense when only six
   * categories fit on screen: the six had to be the right six. The picker sheet shows all of
   * them, so what speed comes from now is the finger knowing where a tile lives — and a
   * ranking that promotes last week's habit moves every tile below it. A stable grid is
   * slower on day one and faster every day after.
   */
  const pickerCategories = useMemo(
    () => (kind === "transfer" ? [] : allCategories.filter((c) => c.kind === kind)),
    [allCategories, kind],
  );

  const selectedCategory = allCategories.find((c) => c.id === categoryId);

  useEffect(() => {
    void getDevicePrefs().then(setPrefs);
  }, []);

  // Warn if the other person just logged something that looks like the same thing. Derived,
  // not stored: it is a pure function of the current form and the local rows. Never blocking —
  // a false positive must cost a glance, not a lost entry.
  const duplicateWarning = useMemo(() => {
    if (editing || amountMinor <= 0) return null;

    const hit = findLikelyDuplicate(transactions, {
      categoryId,
      amountMinor,
      occurredOn,
      authorId: me.id,
    });
    if (!hit) return null;

    const other = members.find((m) => m.id === hit.memberId);
    const category = allCategories.find((c) => c.id === hit.transaction.category_id);
    return t("entry.duplicateWarning", {
      name: other?.display_name ?? "",
      amount: formatMoney(hit.transaction.amount_minor, hit.transaction.currency, locale),
      category: category?.name ?? "",
      ago: t("date.minutesAgo", {
        count: Math.max(1, Math.round((nowMs - hit.transaction.updated_at) / 60_000)),
      }),
    });
  }, [
    editing,
    amountMinor,
    categoryId,
    occurredOn,
    transactions,
    members,
    allCategories,
    me.id,
    t,
    locale,
    nowMs,
  ]);

  const needsDestination = kind === "transfer";
  const crossCurrency =
    needsDestination && toAccount && account && toAccount.currency !== account.currency;

  const canSave =
    amountMinor > 0 &&
    Boolean(account) &&
    (needsDestination
      ? Boolean(toAccount) && (!crossCurrency || (toAmountMinor ?? 0) > 0)
      : Boolean(categoryId));

  // Declared below; a function declaration, so it is in scope here.
  useAmountKeyboard(currency, setExpression, canSave ? () => void handleSave() : null);

  /**
   * Writes a split as one transaction per line, all sharing a `split_parent_id`.
   *
   * Separate rows rather than a parent plus children, because every report already aggregates by
   * category and would need special-casing otherwise — and the lines sum to the original by
   * construction, since SplitSheet refuses to confirm until the remainder is zero.
   */
  /** One save at a time. A second tap while the first is being written made a second entry. */
  const saving = useRef(false);

  async function handleSplitSave(lines: { categoryId: string; amountMinor: number }[]) {
    if (!account || saving.current) return;
    saving.current = true;

    try {
      // The rate on screen, typed correction included — the same rule handleSave follows below.
      const resolved = await rateToSave();
      const parentId = editing?.split_parent_id ?? newId();

      const rows: { table: "transactions"; row: Record<string, unknown> }[] = lines.map((line) => ({
        table: "transactions" as const,
        row: buildTransaction({
          id: newId(),
          // Splitting the other person's entry must not re-attribute every line to whoever split it.
          createdBy: editing ? (editing.created_by ?? editing.updated_by ?? null) : me.id,
          kind,
          occurredOn,
          accountId: account.id,
          categoryId: line.categoryId,
          amountMinor: line.amountMinor,
          currency,
          rate: manualRate ?? resolved.rate,
          estimated: resolved.estimated,
          manual: manualRate !== null,
          baseCurrency,
          note: note.trim() || null,
          splitParentId: parentId,
          // The same photo on every line. A split is one receipt spread across categories, so each
          // row points at the one object rather than the receipt belonging to whichever line
          // happened to be first.
          receiptKey,
        }),
      }));

      /*
       * The lines and the removal of the entry they replace, in one write. As two, a tab closed
       * between them left both — the original and its split — and every total counted it twice.
       */
      if (editing) rows.push({ table: "transactions", row: { ...editing, deleted: 1 } });

      await putMany(rows, me);
      haptic("confirm");

      setSplitting(false);
      onSaved();
    } finally {
      saving.current = false;
    }
  }

  async function handleSave() {
    if (!canSave || !account || saving.current) return;
    saving.current = true;

    try {
      // The rate already on screen, typed correction included — see useEntryRate.
      const resolved = await rateToSave();

      const row = buildTransaction({
        id: editing?.id ?? newId(),
        // Preserved through edits, stamped fresh on creation. The fallback to updated_by covers a
        // row edited before its mirror learnt the new column.
        createdBy: editing ? (editing.created_by ?? editing.updated_by ?? null) : me.id,
        kind,
        occurredOn,
        accountId: account.id,
        categoryId,
        amountMinor,
        currency,
        to: needsDestination
          ? {
              accountId: toAccount!.id,
              amountMinor: crossCurrency ? (toAmountMinor ?? 0) : amountMinor,
              currency: toAccount!.currency,
            }
          : null,
        rate: manualRate ?? resolved.rate,
        estimated: resolved.estimated,
        manual: manualRate !== null,
        baseCurrency,
        note: note.trim() || null,
        payee: editing?.payee ?? null,
        splitParentId: editing?.split_parent_id ?? null,
        receiptKey,
        importHash: editing?.import_hash ?? null,
      });

      await put("transactions", row as never, me);
      haptic("confirm");

      // Remember the pairing for next time. Device-local: it is a habit of this phone's owner.
      // Not recorded for excluded accounts — backfilling history must not retrain the predictions
      // used for everyday entry.
      if (categoryId && account.exclude_from_totals === 0) {
        const prefs = await getDevicePrefs();
        await setDevicePrefs({
          lastAccountByCategory: { ...prefs.lastAccountByCategory, [categoryId]: account.id },
        });
      }

      // The sheet closing and the row appearing in the list are the confirmation; the undo cloud
      // retired once deletion got its own hold-to-confirm safeguard.
      onSaved();
    } finally {
      saving.current = false;
    }
  }

  const today = todayIso();
  const yesterday = addDaysIso(today, -1);

  /**
   * The date, as three chips on one line.
   *
   * Not a row that opens a picker, unlike the fields below it, and the exception is earned: nine
   * entries in ten are today or yesterday, and those are one tap here against three through a sheet.
   * The calendar behind the third chip covers the rest without costing the common case anything.
   */
  const dateRow = (
    <div className="mt-3 flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]">
      <Chip active={occurredOn === today} onClick={() => setOccurredOn(today)}>
        {t("entry.today")}
      </Chip>
      <Chip active={occurredOn === yesterday} onClick={() => setOccurredOn(yesterday)}>
        {t("entry.yesterday")}
      </Chip>
      {/* The native input on a phone, a calendar of our own on a desktop — see DateChip. */}
      <DateChip
        value={occurredOn}
        max={today}
        onChange={setOccurredOn}
        pickLabel={t("entry.pickDate")}
      />
    </div>
  );

  const accountRow = (
    <EntryRow
      icon={account?.icon ?? "💳"}
      color={account?.color}
      label={needsDestination ? t("entry.from") : t("entry.account")}
      value={account?.name}
      placeholder={t("entry.account")}
      onClick={() => setPicker("account")}
    />
  );

  const toRow = needsDestination ? (
    <TransferDestination
      toAccount={toAccount}
      crossCurrency={Boolean(crossCurrency)}
      toAmountMinor={toAmountMinor}
      onAmountChange={setToAmountMinor}
      onPick={() => setPicker("to")}
    />
  ) : null;

  const categoryRow = (
    <EntryRow
      icon={selectedCategory?.icon ?? "🏷️"}
      color={selectedCategory?.color}
      label={t("entry.category")}
      value={selectedCategory?.name}
      placeholder={t("entry.chooseCategory")}
      onClick={() => setPicker("category")}
    />
  );

  /**
   * The note, typed in place.
   *
   * Under the amount rather than at the foot of the form, which is where it was: a comment is the
   * second thing anyone adds after the number, and it had been sitting below two pickers where the
   * keypad reached it.
   */
  const noteRow = (
    <input
      type="text"
      className="mt-3 w-full rounded-none border-0 border-b border-border bg-transparent py-2.5 focus:border-b-primary focus:outline-none"
      value={note}
      onChange={(event) => setNote(event.target.value)}
      onFocus={() => setKeypadOpen(false)}
      placeholder={t("entry.notePlaceholder")}
      aria-label={t("entry.note")}
    />
  );

  /** Deletes and closes, leaving the undo on the toast — the same contract as a swipe. */
  async function handleDelete(tx: Transaction) {
    await remove("transactions", tx.id, me);
    onSaved();
  }

  /** Makes a monthly schedule out of the saved entry — see make-recurring.ts. */
  async function handleMakeRecurring(tx: Transaction) {
    const category = allCategories.find((c) => c.id === tx.category_id);
    const label = tx.note?.trim() || category?.name || t(`kind.${tx.kind}`);
    if (!(await makeRecurring(tx, label, me))) return;
    onSaved({ message: t("entry.madeRecurring", { label }) });
  }

  /**
   * The bar between the form and the keypad: optional things on the left, Save on the right.
   *
   * Save lives here rather than inside the keypad, and that is the fix for having had two of them —
   * a key on the pad and a button in the footer, so the control that commits the entry moved
   * depending on whether the pad happened to be open. One button, always in the same place, whatever
   * else is on screen.
   */
  /*
   * The bar holds what belongs to the entry being typed — photo, split, Save — and nothing else.
   * With "make recurring" here too, editing a transaction put four non-shrinking controls on one
   * line and Save printed over its neighbour (buttons are whitespace-nowrap by design; the fix for
   * an overflowing bar is fewer things on it, not smaller taps). Actions on the *existing* row —
   * make recurring, delete — live at the end of the form with each other.
   */
  const actionBar = (
    <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-2.5">
      <div className="flex min-w-0 items-center gap-2 overflow-x-auto [scrollbar-width:none]">
        <ReceiptField receiptKey={receiptKey} onChange={setReceiptKey} />

        {/* Only once there is an amount to divide, and never for transfers, which move money
            rather than spend it on anything. */}
        {!needsDestination && amountMinor > 0 && (
          <Button variant="ghost" size="sm" onClick={() => setSplitting(true)}>
            {t("entry.split")}
          </Button>
        )}
      </div>

      <Button
        variant="primary"
        layoutClassName="shrink-0"
        disabled={!canSave}
        onClick={() => void handleSave()}
      >
        {t("entry.save")}
      </Button>
    </div>
  );

  /*
   * Delete stays in the body, at the end, and deliberately not on the bar beside Save. A destructive
   * control next to the one the thumb reaches for to commit is the neighbour problem — and unlike
   * everything else on the bar, this one cannot be undone by pressing it again.
   */
  const deleteRow = editing ? (
    <div className="mt-4 flex items-center justify-between gap-3">
      {/* Acts on the saved row, like delete — and unlike everything on the bar. Opposite ends:
          the constructive action must not sit where a thumb reaching for delete lands. */}
      {editing.kind !== "transfer" && editing.category_id ? (
        <Button variant="ghost" size="sm" onClick={() => void handleMakeRecurring(editing)}>
          {t("entry.makeRecurring")}
        </Button>
      ) : (
        <span />
      )}
      <HoldButton onConfirm={() => void handleDelete(editing)}>{t("history.delete")}</HoldButton>
    </div>
  ) : null;

  // Changing the kind clears the category: an expense category means nothing on an income.
  const kindSwitch = (
    <KindSwitch
      kind={kind}
      onChange={(next) => {
        setKind(next);
        setCategoryId(null);
      }}
    />
  );

  return (
    <Sheet
      title={editing ? t("history.edit") : t("nav.add")}
      titleControl={kindSwitch}
      /* Full screen always, at the user's request: a content-height sheet meant scrolling to reach
         the category row whenever the keypad was up, and a form that scrolls is a form that hides. */
      fill
      onClose={onClose}
      footer={
        <>
          {actionBar}
          {keypadOpen && (
            <Keypad expression={expression} currency={currency} onChange={setExpression} />
          )}
        </>
      }
    >
      <AmountDisplay
        kind={kind}
        expression={expression}
        currency={currency}
        convertedMinor={convertedMinor}
        rateEdited={manualRate !== null}
        keypadOpen={keypadOpen}
        onOpenKeypad={() => {
          setKeypadOpen(true);
          setRateOpen(false);
        }}
        onOpenRate={() => setRateOpen(true)}
      />

      {noteRow}
      {dateRow}

      {/* The fields that open a picker, grouped: one card, one border, no gaps to read as breaks. */}
      <div className="mt-3 overflow-hidden rounded-lg border border-border bg-card [&>*+*]:border-t [&>*+*]:border-border">
        {accountRow}
        {needsDestination ? toRow : categoryRow}
      </div>

      {deleteRow}

      {duplicateWarning && (
        <div
          className={cn(CARD, "mt-3 border-warning")}
          role="status"
        >
          <div className="text-xs">{duplicateWarning}</div>
        </div>
      )}

      {/*
        The rate, in a sheet like the other pickers rather than expanding under the amount.
        Opened by tapping the converted figure — where someone who disagrees with it is already
        looking — and opened unasked when no rate was published for the date, because a guess nobody
        can see is a guess nobody can fix.
      */}
      {currency !== baseCurrency &&
        (rateOpen || (rateText === null && resolvedRate?.estimated && amountMinor > 0)) && (
          <Sheet title={t("entry.rate", { quote: currency, base: baseCurrency })} onClose={() => setRateOpen(false)}>
            <RateField
              amountMinor={amountMinor}
              currency={currency}
              rate={rateText ?? (resolvedRate ? formatRate(resolvedRate.rate) : "")}
              estimated={rateText === null && (resolvedRate?.estimated ?? true)}
              edited={rateText !== null}
              onChange={typeRate}
              onReset={resetRate}
            />
          </Sheet>
        )}

      {picker === "category" && (
        <CategorySheet
          categories={pickerCategories}
          selectedId={categoryId}
          onSelect={setCategoryId}
          onClose={() => setPicker(null)}
        />
      )}

      {picker === "account" && (
        <AccountSheet
          title={needsDestination ? t("entry.from") : t("entry.account")}
          accounts={accounts}
          selectedId={accountId}
          baseCurrency={baseCurrency}
          onSelect={setAccountOverride}
          onClose={() => setPicker(null)}
        />
      )}

      {picker === "to" && (
        <AccountSheet
          title={t("entry.to")}
          accounts={accounts.filter((a) => a.id !== accountId)}
          selectedId={toAccountId}
          baseCurrency={baseCurrency}
          onSelect={setToAccountId}
          onClose={() => setPicker(null)}
        />
      )}

      {splitting && (
        <SplitSheet
          totalMinor={amountMinor}
          currency={currency}
          kind={kind === "income" ? "income" : "expense"}
          categories={pickerCategories}
          onClose={() => setSplitting(false)}
          onConfirm={(lines) => void handleSplitSave(lines)}
        />
      )}

      {!canSave && amountMinor > 0 && (
        <p className="text-xs text-muted-foreground">
          {needsDestination ? t("entry.needDestination") : t("entry.needCategory")}
        </p>
      )}
    </Sheet>
  );
}

