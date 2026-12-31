import type { AccountQuota, QuotaLimit, SavedResets } from "../gateway/protocol.ts";
import { shortNumber } from "../shared.ts";
import { moment } from "../time.ts";

/**
 * Writes an amount of money, such as "$9.20".
 */
const dollars = new Intl.NumberFormat("en", { style: "currency", currency: "USD" });

/**
 * What the tooltip and the list show instead of quotas if there are none.
 *
 * The gateway also says that there are none if it can't reach OMP's broker (live, OMP 19.8.14).
 * Its answer is the same in both cases, so the hint covers both.
 */
export const NO_QUOTAS = {
  title: "OMP reports no quotas for your accounts",
  hint: "Check that `omp auth-broker serve` is running, or run `omp usage` for details.",
};

/**
 * The headings of all accounts, in the same order, such as:
 *
 * ```
 * anthropic · me@example.com · Max 20x
 * ```
 *
 * Several accounts can have the same provider, name and plan: two organizations of one
 * Claude login, two workspaces of one ChatGPT login, or two API keys. Only these also get
 * their organization, because a long heading hides the reset time in the list.
 * Those that still look the same are numbered.
 */
export function accountTitles(accounts: readonly AccountQuota[]): string[] {
  const plain = accounts.map((account) => title(account, account.account));
  const named = replaceRepeated(plain, (_, index) => title(accounts[index]!, ...names(accounts[index]!)));

  // `omp usage` counts the accounts of a provider the same way if they have no name.
  return replaceRepeated(named, (text, index) => {
    const peers = accounts.filter((account) => account.provider === accounts[index]!.provider);
    return `${text} · account ${peers.indexOf(accounts[index]!) + 1}`;
  });
}

function title(account: AccountQuota, ...names: Array<string | undefined>): string {
  return [account.provider, ...names, account.plan].filter((part) => part !== undefined).join(" · ");
}

/**
 * The account's name and its organization.
 * An organization can be called "me@example.com's Organization".
 * The name in front of it would then say nothing new, and leave no room for the reset time
 * in the list.
 */
function names(account: AccountQuota): Array<string | undefined> {
  const { account: name, organization } = account;
  return name !== undefined && organization?.startsWith(name) ? [organization] : [name, organization];
}

/**
 * Replaces the titles that occur more than once.
 */
function replaceRepeated(titles: string[], replace: (title: string, index: number) => string): string[] {
  return titles.map((title, index) =>
    titles.indexOf(title) === titles.lastIndexOf(title) ? title : replace(title, index),
  );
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
 * Says since when OMP couldn't update an account's quotas, such as:
 *
 * ```
 * Not updated since Dec 25, 20:45
 * ```
 *
 * Returns `undefined` if they are up to date.
 */
export function outdatedText(account: AccountQuota): string | undefined {
  const { outdatedSince } = account;
  return outdatedSince === undefined ? undefined : `Not updated since ${moment(outdatedSince)}`;
}

/**
 * Describes an account's saved resets in three parts, such as:
 *
 * ```
 * 2 saved resets
 * 1 usable
 * next expires Jan 3, 20:45
 * ```
 *
 * The last one is missing if no expiry is known, or if it is over.
 */
export function savedResetsTexts(resets: SavedResets): {
  title: string;
  usable: string;
  expiry: string | undefined;
} {
  const { count, usable, expiries } = resets;
  const now = Date.now();
  const next = expiries.find((time) => time > now);
  return {
    title: count === 1 ? "1 saved reset" : `${count} saved resets`,
    usable: usable === 0 ? "not usable" : usable === count ? "usable" : `${usable} usable`,
    expiry: next === undefined ? undefined : `${count === 1 ? "expires" : "next expires"} ${moment(next, now)}`,
  };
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
