import type { Disposable } from "vscode";
import type { OmpModel } from "../chat/models.ts";
import { ConfigurationTarget, EventEmitter, window, workspace } from "vscode";
import { utilityModelId } from "../chat/models.ts";

/**
 * What stands before a model's id in VS Code's settings. It is the name under which this
 * extension registers its models.
 */
const PREFIX = "omp/";

/**
 * VS Code's settings for utility models. `utilityModel` is for titles and summaries,
 * `utilitySmallModel` for commit messages and other quick jobs.
 */
const SETTINGS = ["utilityModel", "utilitySmallModel"] as const;

/**
 * Manages which OMP models VS Code uses for small jobs: commit messages, chat titles and
 * summaries.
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
      if (SETTINGS.some((setting) => event.affectsConfiguration(`chat.${setting}`))) {
        this.changed.fire();
      }
    });
  }

  /**
   * The ids of the hidden model copies that the settings name. The provider has to
   * publish them, or VS Code won't find them. `withUtilityAliases` explains these copies.
   */
  getConfiguredIds(): Set<string> {
    const chat = workspace.getConfiguration("chat");
    return new Set(
      SETTINGS.map((setting) => chat.get<string>(setting, "").trim())
        .filter((value) => value.startsWith(PREFIX) && value.includes(":utility-"))
        .map((value) => value.slice(PREFIX.length)),
    );
  }

  /**
   * Writes a model to VS Code's settings. `effort` is missing if it has none to choose from.
   */
  async set(model: OmpModel, effort?: OmpModel["efforts"][number]): Promise<void> {
    const id = effort === undefined ? model.id : utilityModelId(model.id, effort);
    const chat = workspace.getConfiguration("chat");

    for (const setting of SETTINGS) {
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
