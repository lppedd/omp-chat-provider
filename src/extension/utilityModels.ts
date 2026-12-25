import type { QuickPickItem } from "vscode";
import type { OmpModel } from "../chat/models.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { ConfigurationTarget, window, workspace } from "vscode";
import { formatEffort, utilityModelId } from "../chat/models.ts";
import { ModelRegistry } from "../chat/registry.ts";
import { withoutUndefined } from "../shared.ts";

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
  constructor(@Inject(ModelRegistry) private readonly registry: ModelRegistry) {}

  /**
   * Whether a change of the settings concerns the utility models.
   */
  isAffected(affects: (section: string) => boolean): boolean {
    return SETTINGS.some((setting) => affects(`chat.${setting}`));
  }

  /**
   * The ids of the hidden model copies that the settings name. The provider has to
   * publish them, or VS Code won't find them. `withUtilityAliases` explains these copies.
   */
  configuredIds(): Set<string> {
    const chat = workspace.getConfiguration("chat");
    return new Set(
      SETTINGS.map((setting) => chat.get<string>(setting, "").trim())
        .filter((value) => value.startsWith(PREFIX) && value.includes(":utility-"))
        .map((value) => value.slice(PREFIX.length)),
    );
  }

  /**
   * Asks for a model and, if it has several, a thinking effort. Writes the choice to VS
   * Code's settings.
   */
  async pick(): Promise<void> {
    const models = await this.registry.refresh();

    if (models.length === 0) {
      void window.showWarningMessage("No OMP models are available. Check the gateway connection first.");
      return;
    }

    const picked = await window.showQuickPick(
      models.map((model) =>
        withoutUndefined<QuickPickItem & { readonly model: OmpModel }>({
          label: model.name,
          description: model.gatewayId,
          detail: model.pricing,
          model: model,
        }),
      ),
      {
        title: "Set Utility Model",
        placeHolder: "Pick a small, fast model for commit messages, chat titles and summaries",
        matchOnDescription: true,
      },
    );

    if (picked === undefined) {
      return;
    }

    const { model } = picked;
    let id = model.id;

    if (model.efforts.length > 1) {
      const effort = await window.showQuickPick(
        model.efforts.map((value) => ({ label: formatEffort(value), value: value })),
        {
          title: "Set Utility Thinking Effort",
          placeHolder: "Lower is faster and cheaper",
        },
      );

      if (effort === undefined) {
        return;
      }

      id = utilityModelId(model.id, effort.value);
    }

    const chat = workspace.getConfiguration("chat");

    for (const setting of SETTINGS) {
      await chat.update(setting, PREFIX + id, ConfigurationTarget.Global);
    }

    void window.showInformationMessage(
      `VS Code now uses ${model.name} for commit messages, chat titles and summaries.`,
    );
  }
}
