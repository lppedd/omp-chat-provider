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
   */
  getConfiguredModelIds(): Set<string> {
    const chat = workspace.getConfiguration("chat");
    const ids = UTILITY_MODEL_SETTINGS.map((setting) => toModelId(chat.get<unknown>(setting)));
    return new Set(ids.filter((id) => id !== undefined));
  }

  /**
   * Writes a model to VS Code's settings. `effort` is missing if it has none to choose from.
   */
  async set(model: OmpModel, effort?: OmpModel["efforts"][number]): Promise<void> {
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
 * The id of the model that a setting names, or `undefined` if it isn't one of ours.
 * The value can be anything, because VS Code doesn't check what is in `settings.json`.
 */
function toModelId(value: unknown): string | undefined {
  return typeof value === "string" && value.startsWith(PREFIX) ? value.slice(PREFIX.length) : undefined;
}
