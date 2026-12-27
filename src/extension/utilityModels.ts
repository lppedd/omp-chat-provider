import type { Disposable } from "vscode";
import type { OmpModel } from "../chat/models.ts";
import { ConfigurationTarget, EventEmitter, window, workspace } from "vscode";
import { utilityModelId } from "../chat/models.ts";

/**
 * What stands before a model's id in VS Code's settings. It is the name under which this
 * extension registers its models.
 */
const PREFIX = "omp-chat-provider/";

/**
 * VS Code's settings for utility models. `utilityModel` is for titles and summaries,
 * `utilitySmallModel` for commit messages and other quick jobs.
 */
const UTILITY_MODEL_SETTINGS = ["utilityModel", "utilitySmallModel"] as const;
type UtilityModelSetting = (typeof UTILITY_MODEL_SETTINGS)[number];

/**
 * Manages which OMP models VS Code uses for small jobs: commit messages, chat titles and summaries.
 */
export class UtilityModels {
  private readonly changed = new EventEmitter<void>();
  private readonly subscription: Disposable;

  /**
   * Fires when the settings name other utility models.
   */
  readonly onDidChange = this.changed.event;

  constructor() {
    this.subscription = workspace.onDidChangeConfiguration((event) => {
      if (UTILITY_MODEL_SETTINGS.some((setting) => event.affectsConfiguration(`chat.${setting}`))) {
        this.changed.fire();
      }
    });
  }

  /**
   * The ids of our models that the settings name. Some may be hidden copies, which the
   * provider has to publish, or VS Code won't find them. `withUtilityAliases` explains them.
   * Those of the user count even if the workspace has its own, because Copilot chats only
   * look at the user's.
   */
  getConfiguredModelIds(): Set<string> {
    const entries = UTILITY_MODEL_SETTINGS.flatMap((setting) => [getEntry(setting), getUserEntry(setting)]);
    const ours = entries.filter((entry) => entry !== undefined).filter((entry) => entry.startsWith(PREFIX));
    return new Set(ours.map((entry) => entry.slice(PREFIX.length)));
  }

  /**
   * Writes a model to VS Code's settings. `effort` is missing if it has none to choose from.
   */
  async set(model: OmpModel, effort?: string): Promise<void> {
    const id = effort === undefined ? model.id : utilityModelId(model.id, effort);
    const chat = workspace.getConfiguration("chat");

    for (const setting of UTILITY_MODEL_SETTINGS) {
      await chat.update(setting, PREFIX + id, ConfigurationTarget.Global);
    }

    void window.showInformationMessage(
      `VS Code now uses ${model.name} for commit messages, chat titles and summaries.`,
    );
  }

  dispose(): void {
    this.subscription.dispose();
    this.changed.dispose();
  }
}

/**
 * What a setting contains, or `undefined` if it isn't set. An entry of the workspace wins over
 * one of the user.
 */
function getEntry(setting: UtilityModelSetting): string | undefined {
  return toEntry(workspace.getConfiguration("chat").get<unknown>(setting));
}

/**
 * What a setting contains in the user's settings, even if the workspace has its own.
 */
function getUserEntry(setting: UtilityModelSetting): string | undefined {
  return toEntry(workspace.getConfiguration("chat").inspect(setting)?.globalValue);
}

/**
 * The value can be anything, because VS Code doesn't check what is in `settings.json`. Like
 * VS Code, this ignores empty texts, and everything that isn't a text.
 */
function toEntry(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
