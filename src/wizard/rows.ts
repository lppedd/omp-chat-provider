import type { QuickPickItem } from "vscode";
import type { OmpModel } from "../chat/models.ts";
import type { AccountQuota } from "../gateway/protocol.ts";
import { QuickPickItemKind } from "vscode";
import { QuotaAccessError } from "../gateway/errors.ts";
import { accountTitle, bar, limitTitle, NO_QUOTAS, resetText, savedResetsRows, usedText } from "../quota/format.ts";
import { errorMessage, plainText, withoutUndefined } from "../shared.ts";

/**
 * A row of the list of models.
 */
export type ModelRow = QuickPickItem & {
  /**
   * Missing in the row that explains why there are no models.
   */
  readonly model?: OmpModel;
};

/**
 * The rows of the list of models, or a single one that explains why there are none.
 */
export function modelRows(models: readonly OmpModel[], error: unknown): ModelRow[] {
  if (models.length === 0) {
    return [
      {
        label: "No OMP models are available",
        detail: error === undefined ? "The gateway has no models for chats." : plainText(errorMessage(error)),
      },
    ];
  }

  return models.map((model) =>
    withoutUndefined<ModelRow>({
      label: model.name,
      description: model.gatewayId,
      detail: model.pricing,
      model: model,
    }),
  );
}

/**
 * The rows of the list of quotas, grouped by account. `error` is why they are not up to date.
 */
export function quotaRows(accounts: readonly AccountQuota[], error: unknown): QuickPickItem[] {
  return [
    ...(error === undefined ? [] : [quotaErrorRow(error)]),
    ...(accounts.length === 0 && error === undefined
      ? [
          {
            label: NO_QUOTAS.title,
            detail: plainText(NO_QUOTAS.hint),
          },
        ]
      : []),
    ...accounts.flatMap((account) => [
      {
        label: accountTitle(account),
        kind: QuickPickItemKind.Separator,
      },
      ...accountRows(account),
    ]),
  ];
}

/**
 * The row that says why the quotas are not up to date.
 */
function quotaErrorRow(error: unknown): QuickPickItem {
  if (error instanceof QuotaAccessError) {
    return { label: `$(info) ${error.title}`, detail: error.detail };
  }

  return {
    label: "$(warning) Quotas are not up to date",
    detail: plainText(errorMessage(error)),
  };
}

/**
 * The rows of one account: its limits, its saved resets, then what OMP notes about them.
 */
function accountRows(account: AccountQuota): QuickPickItem[] {
  const { limits, notes } = account;
  return [
    ...limits.map((limit) => {
      const details = [bar(limit.usedFraction), ...limit.notes].filter((part) => part !== "");
      return {
        label: limitTitle(limit),
        description: [usedText(limit), resetText(limit)].filter((part) => part !== undefined).join(" · "),
        ...(details.length === 0 ? {} : { detail: details.join("  ") }),
      };
    }),
    ...(limits.length === 0 ? [{ label: "No limits reported" }] : []),
    ...savedResetsRows(account).map(({ title, usable, expiry }) => ({
      label: title,
      description: [usable, expiry].filter((part) => part !== undefined).join(" · "),
      detail: 'To use one, run "omp usage reset" in a terminal.',
    })),
    ...notes.map((note) => ({ label: `$(info) ${note}` })),
  ];
}
