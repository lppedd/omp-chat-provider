import type { AccountQuota, QuotaLimit, SavedResets } from "../gateway/protocol.ts";
import { shortNumber } from "../shared.ts";

/**
 * Writes an amount of money, such as "$9.20".
 */
const dollars = new Intl.NumberFormat("en", { style: "currency", currency: "USD" });

/**
 * Writes the day of the week, such as "Thu".
 */
const weekday = new Intl.DateTimeFormat("en", { weekday: "short" });

/**
 * Writes the date without the year, such as "Dec 25".
 */
const date = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });

/**
 * Writes the time on a 24-hour clock, such as "09:05". `h23` makes midnight 00:00, not 24:00.
 */
const clock = new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/**
 * Writes the time zone as an offset, such as "GMT+1". It adds the date, so only that part of
 * the result is used.
 */
const zoneName = new Intl.DateTimeFormat("en", { timeZoneName: "shortOffset" });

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
 * When a limit resets, such as "resets Sat 20:45". It names a moment instead of a
 * countdown, because the text stays on screen while time passes. Returns `undefined` if
 * the moment is unknown or over.
 */
export function resetText({ resetsAt, resetLabel }: QuotaLimit, now = Date.now()): string | undefined {
  return resetsAt === undefined || resetsAt <= now ? undefined : `${resetLabel ?? "resets"} ${moment(resetsAt, now)}`;
}

/**
 * Describes saved resets in three parts, such as "2 saved resets", "1 usable now" and "next
 * expires Jan 3, 20:45". The last one is missing if no expiry is known, or if it is over.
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
 *
 * The time zone is only added if it differs from the current one, such as "Mar 30, 09:00
 * GMT+2" in winter. Whoever shows a time therefore also has to show `timeZone()` once.
 */
export function moment(time: number, now = Date.now()): string {
  const sameDay = new Date(time).toDateString() === new Date(now).toDateString();
  const day = sameDay ? "" : Math.abs(time - now) < 6 * DAY_MS ? `${weekday.format(time)} ` : `${date.format(time)}, `;
  const zone = timeZone(time);
  return `${day}${clock.format(time)}${zone === timeZone(now) ? "" : ` ${zone}`}`;
}

/**
 * The time zone at a point in time, such as "GMT+1". It changes with daylight saving time.
 * It is the zone of the computer that the extension runs on, which in a remote window is
 * the remote one.
 */
export function timeZone(time = Date.now()): string {
  const parts = zoneName.formatToParts(time);
  return parts.find(({ type }) => type === "timeZoneName")?.value ?? "";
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
