import type { Currency } from "@shared/currency";
import { useEffect, type Dispatch, type SetStateAction } from "react";
import {
  pressBackspace,
  pressDecimal,
  pressDigit,
  pressEquals,
  pressOperator,
  type Expression,
  type Operator,
} from "~/lib/calc";

/**
 * Physical keyboard entry for the amount.
 *
 * Without this the app is unusable with a mouse: the amount is a button that opens an on-screen
 * keypad, so entering 1550 on a computer meant clicking four keys on a phone dialler. The keypad
 * is right for a thumb and absurd for someone sitting at a keyboard.
 *
 * Reuses the same `calc.ts` functions the on-screen keys call, so both paths share one tested
 * implementation of the arithmetic and the currency's digit limit.
 *
 * Not gated on pointer type: an iPad with a keyboard attached should behave the same way.
 *
 * `onEnter` is what Enter does, or null while the entry cannot be saved.
 */
export function useAmountKeyboard(
  currency: Currency,
  setExpression: Dispatch<SetStateAction<Expression>>,
  onEnter: (() => void) | null,
): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // The note field and the search box are real text inputs. Their keystrokes are theirs.
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
      // Escape belongs to the sheet, which closes on it; modified keys belong to the browser.
      if (event.key === "Escape" || event.metaKey || event.ctrlKey || event.altKey) return;

      if (/^[0-9]$/.test(event.key)) {
        event.preventDefault();
        setExpression((current) => pressDigit(current, event.key, currency));
        return;
      }

      // Both separators, whichever the keyboard produces and whichever the locale expects.
      if (event.key === "." || event.key === ",") {
        event.preventDefault();
        setExpression((current) => pressDecimal(current, currency));
        return;
      }

      if (event.key === "+" || event.key === "-" || event.key === "*" || event.key === "/") {
        event.preventDefault();
        const operator = event.key satisfies Operator;
        setExpression((current) => pressOperator(current, operator));
        return;
      }

      // The display shows the working until this key, so a hardware keyboard needs it as much as
      // the pad does. Enter is not it: Enter saves.
      if (event.key === "=") {
        event.preventDefault();
        setExpression((current) => pressEquals(current, currency));
        return;
      }

      if (event.key === "Backspace") {
        event.preventDefault();
        setExpression(pressBackspace);
        return;
      }

      // Enter saves, but only from the sheet's own surface — never while a button is focused, or
      // it would fire that button and save at the same time.
      if (event.key === "Enter" && onEnter && !(active instanceof HTMLButtonElement)) {
        event.preventDefault();
        onEnter();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
    // No dependency array on purpose. The handler closes over `currency` and `onEnter`, which
    // change as the form is filled in, and `onEnter` is a new function every render — so a
    // dependency list would either be a lie or list everything. Re-binding one document listener
    // per render is cheap, and cleanup runs in the same commit as setup, so there is no window
    // where the keyboard is dead.
  });
}
