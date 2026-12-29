import type { AccountQuota, QuotaLimit, QuotaReport, SavedResets } from "./protocol.ts";
import { finiteNumber, isRecord, nonEmptyString, nonEmptyStrings } from "../shared.ts";
import { GatewayProtocolError } from "./errors.ts";

/**
 * How long OMP keeps the numbers of an account before it asks the provider again: 5 minutes.
 * A provider can ask for a longer time, which OMP passes on as `pollAfterMs`.
 */
const CACHED_MS = 5 * 60_000;

/**
 * How much older than that the numbers must be to count as outdated: 5 minutes.
 * As long as the quotas are read now and then, OMP can try again after a short failure.
 */
const OUTDATED_MARGIN_MS = 5 * 60_000;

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
 * If OMP can't read the quotas of an account, it usually repeats the last ones for up to
 * 24 hours. Only `fetchedAt`, the time at which it got them, gives that away.
 *
 * Accounts and limits in an unknown format are left out and counted.
 */
export function parseUsage(body: unknown): QuotaReport {
  if (!isRecord(body) || !Array.isArray(body["reports"])) {
    throw new GatewayProtocolError("The OMP gateway sent the quotas in an unknown format.");
  }

  // By the gateway's clock, because this computer can have another time.
  const now = finiteNumber(body["generatedAt"]) ?? Date.now();
  const accounts: AccountQuota[] = [];
  let malformed = 0;

  for (const report of body["reports"] as unknown[]) {
    const provider = isRecord(report) ? nonEmptyString(report["provider"]) : undefined;

    if (!isRecord(report) || provider === undefined || !Array.isArray(report["limits"])) {
      malformed++;
      continue;
    }

    const limits: QuotaLimit[] = [];
    const groups = new Set<string>();

    for (const row of report["limits"] as unknown[]) {
      const limit = parseLimit(row);

      if (limit === undefined) {
        malformed++;
        continue;
      }

      const group = sharedGroup(row);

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

    // For a ChatGPT login, OMP stores the plan in `orgName`, and not the workspace's name.
    // It is the plan at the time of the login, so it can also be out of date.
    const orgName = provider === "openai-codex" ? undefined : first("orgName");

    // An id is usually a UUID, too long for a heading, so only its beginning is kept.
    const organization = orgName ?? first("orgId")?.replace(/^(.{8}).+$/, "$1…");

    const fetchedAt = finiteNumber(report["fetchedAt"]);
    const cachedMs = Math.max(CACHED_MS, finiteNumber(metadata["pollAfterMs"]) ?? 0);
    const outdated = fetchedAt !== undefined && now - fetchedAt > cachedMs + OUTDATED_MARGIN_MS;

    accounts.push({
      provider: provider,
      account: first("email") ?? orgName ?? first("accountId", "projectId"),
      organization: organization,
      plan: first("subscriptionPlan", "planType"),
      limits: limits,
      outdatedSince: outdated ? fetchedAt : undefined,
      savedResets: parseSavedResets(report["resetCredits"]),
      notes: nonEmptyStrings(report["notes"]),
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

  const { scope, amount } = row;
  const label = nonEmptyString(row["label"]);
  const unit = nonEmptyString(amount["unit"]);

  if (label === undefined || unit === undefined) {
    return undefined;
  }

  const window = isRecord(row["window"]) ? row["window"] : {};
  return {
    label: label,
    tier: nonEmptyString(scope["tier"]),
    window: nonEmptyString(window["label"]),
    resetsAt: finiteNumber(window["resetsAt"]),
    resetLabel: nonEmptyString(window["resetLabel"]),
    unit: unit,
    used: finiteNumber(amount["used"]),
    remaining: finiteNumber(amount["remaining"]),
    usedFraction: usedShare(amount),
    notes: nonEmptyStrings(row["notes"]),
  };
}

/**
 * The name that a limit shares with its copies for other kinds of models, if it has any.
 */
function sharedGroup(row: unknown): string | undefined {
  return isRecord(row) && isRecord(row["scope"]) ? nonEmptyString(row["scope"]["sharedGroup"]) : undefined;
}

/**
 * Reads the saved resets of an account. Returns `undefined` if there are none, which is
 * also the case for most providers.
 *
 * OMP sends `{ availableCount, redeemableCount, credits }`. `availableCount` includes
 * resets that can't be used at the moment. `redeemableCount` leaves them out, but not
 * every provider sends it, and then OMP treats all of them as usable. `credits` describes
 * the resets one by one. Those already used, or with nothing left, may still be listed.
 * OMP reads the fields the same way (`summarizeUsageResetCredits`), so that both show the
 * same numbers.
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
function usedShare(amount: Record<string, unknown>): number | undefined {
  const used = finiteNumber(amount["used"]);
  const limit = finiteNumber(amount["limit"]);
  const usedFraction = finiteNumber(amount["usedFraction"]);
  const remainingFraction = finiteNumber(amount["remainingFraction"]);

  if (usedFraction !== undefined) {
    return usedFraction;
  }

  if (used !== undefined && limit !== undefined && limit > 0) {
    return used / limit;
  }

  if (used !== undefined && amount["unit"] === "percent") {
    return used / 100;
  }

  return remainingFraction === undefined ? undefined : Math.max(0, 1 - remainingFraction);
}
