import type { AccountQuota, QuotaLimit } from "../gateway/protocol.ts";
import { shortNumber } from "../shared.ts";
import { moment } from "../time.ts";

/**
 * Writes an amount of money, such as "$9.20".
 */
const dollars = new Intl.NumberFormat("en", { style: "currency", currency: "USD" });

/**
 * What the tooltip and the list show instead of quotas if there are none.
 */
export const NO_QUOTAS = {
  title: "OMP reports no quotas for your accounts",
  hint: "Run `omp usage` in a terminal to see what OMP knows about them.",
};

/**
 * The heading of an account, such as "anthropic · me@example.com · Max 20x".
 */
export function accountTitle(account: AccountQuota): string {
  return [account.provider, account.account, account.plan].filter((part) => part !== undefined).join(" · ");
}

/**
 * The name of a limit. The kind of model and the period are added unless the name
 * mentions them already.
 */
export function limitTitle(limit: QuotaLimit): string {
  const { label, tier, window } = limit;
  const missing = [tier, window].filter(
    (part) =>
      part !== undefined && !label.toLowerCase().includes(part.toLowerCase()) && !/^(usage|quota) window$/i.test(part),
  );
  return missing.length === 0 ? label : `${label} (${missing.join(", ")})`;
}

/**
 * How much of a limit is used, such as "62% used". Balances without a total show what is
 * left or spent instead, such as "$9.20 left".
 *
 * Premium requests or AI credits that a Copilot plan doesn't limit have no numbers.
 * OMP only says so in a note.
 */
export function usedText(limit: QuotaLimit): string {
  const { usedFraction, used, remaining, unit, notes } = limit;

  if (usedFraction !== undefined) {
    const percent = usedFraction * 100;
    // Rounding must not make a limit look used up, or untouched, when it is not.
    const shown = percent > 99 && percent < 100 ? 99 : percent > 0 && percent < 1 ? "<1" : Math.round(percent);
    return `${shown}% used`;
  }

  if (remaining !== undefined) {
    return `${amount(remaining, unit)} left`;
  }

  if (used !== undefined) {
    return `${amount(used, unit)} used`;
  }

  return notes.includes("Unlimited") ? "Unlimited" : "Unknown";
}

/**
 * When a limit resets, such as "resets Dec 25, 20:45". It names a moment instead of a
 * countdown, because the text stays on screen while time passes. Returns `undefined` if
 * the moment is unknown or over.
 */
export function resetText(limit: QuotaLimit, now: number = Date.now()): string | undefined {
  const { resetsAt, resetLabel } = limit;
  return resetsAt === undefined || resetsAt <= now ? undefined : `${resetLabel ?? "resets"} ${moment(resetsAt, now)}`;
}

/**
 * Describes an account's saved resets in three parts, such as "2 saved resets", "1 usable
 * now" and "next expires Jan 3, 20:45". The last one is missing if no expiry is known, or
 * if it is over. The list has one entry, or none if there are no saved resets.
 */
export function savedResetsRows(account: AccountQuota): Array<{
  title: string;
  usable: string;
  expiry: string | undefined;
}> {
  if (account.savedResets === undefined) {
    return [];
  }

  const { count, usable, expiries } = account.savedResets;
  const now = Date.now();
  const next = expiries.find((time) => time > now);
  return [
    {
      title: count === 1 ? "1 saved reset" : `${count} saved resets`,
      usable: usable === 0 ? "not usable now" : usable === count ? "usable now" : `${usable} usable now`,
      expiry: next === undefined ? undefined : `${count === 1 ? "expires" : "next expires"} ${moment(next, now)}`,
    },
  ];
}

/**
 * Draws a bar of ten characters. Only a limit that is used up gets a full one.
 */
export function bar(usedFraction: number | undefined): string {
  if (usedFraction === undefined) {
    return "";
  }

  const filled = Math.min(usedFraction < 1 ? 9 : 10, Math.max(0, Math.round(usedFraction * 10)));
  return "█".repeat(filled) + "░".repeat(10 - filled);
}

/**
 * An amount with its unit, such as "$9.20" or "1.2K credits".
 * Rounding must not make a small amount look like none.
 */
function amount(value: number, unit: string): string {
  if (unit === "usd") {
    return value > 0 && value < 0.01 ? "<$0.01" : dollars.format(value);
  }

  const number = value > 0 && value < 0.1 ? "<0.1" : shortNumber(value);
  return unit === "unknown" ? number : `${number} ${unit === "kwh" ? "kWh" : unit}`;
}
