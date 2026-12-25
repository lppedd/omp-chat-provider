import type { AccountQuota, QuotaLimit, SavedResets } from "../gateway/protocol.ts";
import { shortNumber } from "../shared.ts";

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
 * 1 day.
 */
const DAY_MS = 24 * 60 * 60_000;

/**
 * The heading of an account, such as "anthropic · me@example.com · Max 20x".
 */
export function accountTitle({ provider, account, plan }: AccountQuota): string {
  return [provider, account, plan].filter((part) => part !== undefined).join(" · ");
}

/**
 * The name of a limit. The kind of model and the period are added unless the name
 * mentions them already.
 */
export function limitTitle({ label, tier, window }: QuotaLimit): string {
  const missing = [tier, window].filter(
    (part) =>
      part !== undefined && !label.toLowerCase().includes(part.toLowerCase()) && !/^(usage|quota) window$/i.test(part),
  );
  return missing.length === 0 ? label : `${label} (${missing.join(", ")})`;
}

/**
 * How much of a limit is used, such as "62% used". Balances without a total show what is
 * left or spent instead, such as "$9.20 left".
 */
export function usedText({ usedFraction, used, remaining, unit }: QuotaLimit): string {
  if (usedFraction !== undefined) {
    const percent = usedFraction * 100;
    // Rounding must not make a limit look used up, or untouched, when it is not.
    const shown = percent > 99 && percent < 100 ? 99 : percent > 0 && percent < 1 ? "<1" : Math.round(percent);
    return `${shown}% used`;
  }

  if (remaining !== undefined) {
    return `${amount(remaining, unit)} left`;
  }

  return used === undefined ? "Unknown" : `${amount(used, unit)} used`;
}

/**
 * When a limit resets, such as "resets Sat 08:45 PM". It names a moment instead of a
 * countdown, because the text stays on screen while time passes. Returns `undefined` if
 * the moment is unknown or over.
 */
export function resetText({ resetsAt, resetLabel }: QuotaLimit, now = Date.now()): string | undefined {
  return resetsAt === undefined || resetsAt <= now ? undefined : `${resetLabel ?? "resets"} ${moment(resetsAt, now)}`;
}

/**
 * Describes saved resets in three parts, such as "2 saved resets", "1 usable now" and "next
 * expires Jan 3, 08:45 PM". The last one is missing if no expiry is known, or if it is over.
 */
function savedResetsText(
  { count, usable, expiries }: SavedResets,
  now = Date.now(),
): {
  title: string;
  usable: string;
  expiry: string | undefined;
} {
  const next = expiries.find((time) => time > now);
  return {
    title: count === 1 ? "1 saved reset" : `${count} saved resets`,
    usable: usable === 0 ? "not usable now" : usable === count ? "usable now" : `${usable} usable now`,
    expiry: next === undefined ? undefined : `${count === 1 ? "expires" : "next expires"} ${moment(next, now)}`,
  };
}

/**
 * The texts for an account's saved resets, or nothing if it has none.
 */
export function savedResetsRows({ savedResets }: AccountQuota): Array<ReturnType<typeof savedResetsText>> {
  return savedResets === undefined ? [] : [savedResetsText(savedResets)];
}

/**
 * A point in time, as short as possible: only the time for today, with the weekday if it is
 * less than 6 days away, otherwise with the date. After 6 days, the weekday could mean two
 * different dates. Times can be in the past, such as when the quotas were read.
 */
export function moment(time: number, now = Date.now()): string {
  const sameDay = new Date(time).toDateString() === new Date(now).toDateString();
  const clock = { hour: "2-digit", minute: "2-digit" } as const;
  return new Intl.DateTimeFormat(undefined, {
    ...(sameDay ? {} : Math.abs(time - now) < 6 * DAY_MS ? { weekday: "short" } : { month: "short", day: "numeric" }),
    ...clock,
  }).format(time);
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
 */
function amount(value: number, unit: string): string {
  if (unit === "usd") {
    return dollars.format(value);
  }

  return unit === "unknown" ? shortNumber(value) : `${shortNumber(value)} ${unit === "kwh" ? "kWh" : unit}`;
}
