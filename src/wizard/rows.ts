import type { QuickPickItem } from "vscode";
import type { OmpModel } from "../chat/models.ts";
import type { UtilityModelSetting } from "../extension/utilityModels.ts";
import type { AccountQuota, QuotaLimit, SavedResets } from "../gateway/protocol.ts";
import { QuickPickItemKind } from "vscode";
import { UTILITY_NAMES } from "../extension/utilityModels.ts";
import { QuotaAccessError } from "../gateway/errors.ts";
import {
  accountTitles,
  limitTitle,
  NO_QUOTAS,
  outdatedText,
  resetText,
  savedResetsTexts,
  usedText,
} from "../quota/format.ts";
import { errorMessage, plainText, shortSize, withoutUndefined } from "../shared.ts";

/**
 * A row of the list of models.
 */
export type ModelRow = QuickPickItem & {
  /**
   * Missing in `UNSET_ROW` and in the row that explains why there are no models.
   */
  readonly model?: OmpModel;
};

/**
 * The first row of the list of models, if the user has set the utility model. The label
 * doesn't say which one, because with "Utility Small Model" in it, typing "small" to find a
 * model would highlight this row.
 */
export const UNSET_ROW: ModelRow = {
  label: "$(circle-slash) Unset Model",
  detail: "VS Code uses a GitHub Copilot model by default, or none if you are not signed in.",
};

/**
 * A row of the list that asks which of VS Code's utility models to set.
 */
export type UtilityRow = QuickPickItem & { readonly setting: UtilityModelSetting };

/**
 * The rows that explain VS Code's utility models, with what is set now. The details say
 * how often the user meets each model, and where. VS Code cuts them off after about 90
 * characters.
 *
 * `modelName` returns the name of the model in a setting, or `undefined` if none is set.
 */
export function utilityRows(modelName: (setting: UtilityModelSetting) => string | undefined): UtilityRow[] {
  return [
    {
      label: UTILITY_NAMES.utilitySmallModel,
      description: modelName("utilitySmallModel") ?? "Not set",
      detail: "Used often: commit messages, chat titles, rename suggestions, pull request descriptions",
      setting: "utilitySmallModel",
    },
    {
      label: UTILITY_NAMES.utilityModel,
      description: modelName("utilityModel") ?? "Not set",
      detail: 'Used rarely, mostly when signed in to GitHub: "Search with AI", copilot-debug command',
      setting: "utilityModel",
    },
  ];
}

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
 * A row of the list that asks whether to delete the saved thinking.
 */
export type ThinkingRow = QuickPickItem & {
  /**
   * Whether picking this row deletes the saved thinking.
   */
  readonly clears: boolean;
};

/**
 * The rows that ask whether to delete the saved thinking. The first one is highlighted,
 * so pressing Enter too often deletes nothing. `bytes` is the size of the saved thinking,
 * or `undefined` if that is unknown.
 */
export function thinkingRows(bytes: number | undefined): ThinkingRow[] {
  return [
    {
      label: "$(check) Keep Saved Thinking",
      description: bytes === undefined ? "Unknown size" : shortSize(bytes),
      detail: "A chat's copy is deleted after 30 days without use. The chat itself stays.",
      clears: false,
    },
    {
      label: "$(trash) Clear Saved Thinking",
      description: "$(warning) Cannot be undone",
      detail: "The model then lacks it in reopened Copilot chats, Ask mode and summaries.",
      clears: true,
    },
  ];
}

/**
 * The rows of the list of quotas, grouped by account. `error` is why they are not up to date.
 */
export function quotaRows(accounts: readonly AccountQuota[], error: unknown): QuickPickItem[] {
  if (accounts.length === 0 && error === undefined) {
    return [
      {
        label: NO_QUOTAS.title,
        detail: plainText(NO_QUOTAS.hint),
      },
    ];
  }

  const titles = accountTitles(accounts);
  return [
    ...(error === undefined ? [] : [quotaErrorRow(error)]),
    ...accounts.flatMap((account, index) => [
      {
        label: titles[index]!,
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
 * The rows of one account: its limits, its saved resets, since when they are outdated, then
 * what OMP notes about them.
 */
function accountRows(account: AccountQuota): QuickPickItem[] {
  const { limits, savedResets, notes } = account;
  const outdated = outdatedText(account);
  return [
    ...limits.map(limitRow),
    ...(limits.length === 0 ? [{ label: "No limits reported" }] : []),
    ...(savedResets === undefined ? [] : [savedResetsRow(savedResets)]),
    ...(outdated === undefined ? [] : [{ label: `$(warning) ${outdated}` }]),
    ...notes.map((note) => ({ label: `$(info) ${note}` })),
  ];
}

function limitRow(limit: QuotaLimit): QuickPickItem {
  const used = usedText(limit);
  // For an unlimited quota, `used` and OMP's note are both "Unlimited".
  // The note is left out then, so that the list doesn't show the word twice.
  const details = [textBar(limit.usedFraction), ...limit.notes].filter((part) => part !== "" && part !== used);
  return {
    label: limitTitle(limit),
    description: [used, resetText(limit)].filter((part) => part !== undefined).join(" · "),
    ...(details.length === 0 ? {} : { detail: details.join("  ") }),
  };
}

function savedResetsRow(resets: SavedResets): QuickPickItem {
  const { title, usable, expiry } = savedResetsTexts(resets);
  return {
    label: title,
    description: [usable, expiry].filter((part) => part !== undefined).join(" · "),
    detail: 'To use one, run "omp usage reset" in a terminal.',
  };
}

/**
 * Draws a bar of ten characters. Only a limit that is used up gets a full one.
 */
function textBar(usedFraction: number | undefined): string {
  if (usedFraction === undefined) {
    return "";
  }

  const filled = Math.min(usedFraction < 1 ? 9 : 10, Math.max(0, Math.round(usedFraction * 10)));
  return "█".repeat(filled) + "░".repeat(10 - filled);
}
