import type { AccountQuota, QuotaLimit, QuotaReport, SavedResets } from "./protocol.ts";
import { finiteNumber, isRecord, nonEmptyString } from "../shared.ts";
import { GatewayProtocolError } from "./errors.ts";

/**
 * Checks the answer of `GET /v1/usage` and reduces it to what the extension shows.
 *
 * OMP sends `{ generatedAt, reports }`, with one report per account. A report names its
 * `provider`, lists its `limits` and may describe the account in `metadata`. Which fields
 * `metadata` has depends on the provider, so the account's name is taken from the first
 * one that is there.
 *
 * Some quotas cover several kinds of models. OMP then lists the same quota once per kind
 * and marks the copies with the same `sharedGroup`. Only the first copy is kept.
 *
 * Accounts and limits in an unknown format are left out and counted.
 */
export function parseUsage(body: unknown): QuotaReport {
  if (!isRecord(body) || !Array.isArray(body["reports"])) {
    throw new GatewayProtocolError("The OMP gateway sent the quotas in an unknown format.");
  }

  const accounts: AccountQuota[] = [];
  let malformed = 0;

  for (const report of body["reports"] as unknown[]) {
    const provider = isRecord(report) ? nonEmptyString(report["provider"]) : undefined;

    if (!isRecord(report) || provider === undefined || !Array.isArray(report["limits"])) {
      malformed++;
      continue;
    }

    const limits: QuotaLimit[] = [];
    // One quota that covers several kinds of models is listed once per kind, with the
    // same group.
    const groups = new Set<string>();

    for (const row of report["limits"] as unknown[]) {
      const limit = parseLimit(row);

      if (limit === undefined) {
        malformed++;
        continue;
      }

      const group = nonEmptyString(
        ((row as Record<string, unknown>)["scope"] as Record<string, unknown>)["sharedGroup"],
      );

      if (group === undefined || !groups.has(group)) {
        limits.push(limit);
      }

      if (group !== undefined) {
        groups.add(group);
      }
    }

    const metadata = isRecord(report["metadata"]) ? report["metadata"] : {};

    const first = (...keys: string[]): string | undefined =>
      keys.map((key) => nonEmptyString(metadata[key])?.trim()).find((value) => value !== undefined);

    accounts.push({
      provider: provider,
      account: first("email", "orgName", "accountId", "projectId"),
      plan: first("subscriptionPlan", "planType"),
      limits: limits,
      savedResets: parseSavedResets(report["resetCredits"]),
      notes: strings(report["notes"]),
    });
  }

  return { accounts: accounts, malformed: malformed };
}

/**
 * Checks one limit of a report. Returns `undefined` if its name or amount can't be read.
 */
function parseLimit(row: unknown): QuotaLimit | undefined {
  if (!isRecord(row) || !isRecord(row["scope"]) || !isRecord(row["amount"])) {
    return undefined;
  }

  const label = nonEmptyString(row["label"]);
  const unit = nonEmptyString(row["amount"]["unit"]);

  if (label === undefined || unit === undefined) {
    return undefined;
  }

  const window = isRecord(row["window"]) ? row["window"] : {};
  const [used, limit, remaining, usedFraction, remainingFraction] = [
    "used",
    "limit",
    "remaining",
    "usedFraction",
    "remainingFraction",
  ].map((key) => finiteNumber((row["amount"] as Record<string, unknown>)[key]));
  return {
    label: label,
    tier: nonEmptyString(row["scope"]["tier"]),
    window: nonEmptyString(window["label"]),
    resetsAt: finiteNumber(window["resetsAt"]),
    resetLabel: nonEmptyString(window["resetLabel"]),
    unit: unit,
    used: used,
    remaining: remaining,
    usedFraction: usedShare({
      unit: unit,
      used: used,
      limit: limit,
      usedFraction: usedFraction,
      remainingFraction: remainingFraction,
    }),
    notes: strings(row["notes"]),
  };
}

/**
 * Reads the saved resets of an account. Returns `undefined` if there are none, which is
 * also the case for most providers.
 *
 * OMP sends `{ availableCount, redeemableCount, credits }`. `availableCount` includes resets
 * that can't be used at the moment. `redeemableCount` leaves them out, but not every provider
 * sends it, and then OMP treats all of them as usable. `credits` describes the resets one by
 * one. Those already used, or with nothing left, may still be listed. OMP reads the fields
 * the same way (`summarizeUsageResetCredits`), so that both show the same numbers.
 */
function parseSavedResets(value: unknown): SavedResets | undefined {
  const count = isRecord(value) ? wholeNumber(value["availableCount"]) : undefined;

  if (!isRecord(value) || count === undefined || count === 0) {
    return undefined;
  }

  const credits = Array.isArray(value["credits"]) ? value["credits"].filter(isRecord) : [];
  return {
    count: count,
    usable: Math.min(count, wholeNumber(value["redeemableCount"]) ?? count),
    expiries: credits
      .filter((credit) => credit["remainingCount"] !== 0 && credit["status"] !== "redeemed")
      .map((credit) => Date.parse(nonEmptyString(credit["expiresAt"]) ?? ""))
      .filter((time) => Number.isFinite(time))
      .sort((a, b) => a - b),
  };
}

/**
 * A count without decimals that isn't negative, or `undefined` if the value is no number.
 */
function wholeNumber(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number === undefined ? undefined : Math.max(0, Math.trunc(number));
}

/**
 * Works out how much of a limit is used, from 0 to 1. Providers fill in different fields,
 * so several are tried. The order is the one OMP uses itself (`resolveUsedFraction`), so
 * that both show the same numbers.
 */
function usedShare(amount: {
  unit: string;
  used: number | undefined;
  limit: number | undefined;
  usedFraction: number | undefined;
  remainingFraction: number | undefined;
}): number | undefined {
  const { unit, used, limit, usedFraction, remainingFraction } = amount;

  if (usedFraction !== undefined) {
    return usedFraction;
  }

  if (used !== undefined && limit !== undefined && limit > 0) {
    return used / limit;
  }

  if (used !== undefined && unit === "percent") {
    return used / 100;
  }

  return remainingFraction === undefined ? undefined : Math.max(0, 1 - remainingFraction);
}

/**
 * The non-empty strings of a list. Anything else, including a value that isn't a list, is
 * left out.
 */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => nonEmptyString(item) !== undefined) : [];
}
