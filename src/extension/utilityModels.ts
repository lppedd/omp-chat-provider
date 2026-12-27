import type { Disposable } from "vscode";
import type { OmpModel } from "../chat/models.ts";
import { ConfigurationTarget, EventEmitter, window, workspace } from "vscode";
import { formatEffort } from "../chat/models.ts";

/**
 * What stands before a model's id in VS Code's settings. It is the name under which this
 * extension registers its models.
 */
const PREFIX = "omp-chat-provider/";

/**
 * What stands before the name of a hidden copy, see `hiddenCopy`.
 */
const COPY_LABEL = "Utility Model: ";

/**
 * VS Code's settings for utility models, without the "chat." before them. If one is empty,
 * the other doesn't stand in for it.
 */
const UTILITY_MODEL_SETTINGS = ["utilitySmallModel", "utilityModel"] as const;
export type UtilityModelSetting = (typeof UTILITY_MODEL_SETTINGS)[number];

/**
 * The names that VS Code's settings editor shows. The user should read the same ones
 * everywhere.
 */
export const UTILITY_NAMES: Readonly<Record<UtilityModelSetting, string>> = {
  utilitySmallModel: "Utility Small Model",
  utilityModel: "Utility Model",
};

/**
 * What VS Code uses each model for, as it reads after "for".
 */
export const UTILITY_JOBS: Readonly<Record<UtilityModelSetting, string>> = {
  utilitySmallModel: "everyday jobs, such as commit messages and chat titles",
  utilityModel: 'occasional jobs, such as "Search with AI" and the copilot-debug command',
};

/**
 * Manages which OMP models VS Code uses for small jobs, such as commit messages and chat titles.
 *
 * VS Code stores a utility model as a plain id, with no place for a thinking effort. The
 * effort therefore becomes part of the id, as in `anthropic/claude-haiku-5-5:utility-low`.
 * A model with that id has to exist, or VS Code won't find it. So the provider also publishes
 * a copy of the model with this effort. It is hidden from the model picker, except in Copilot
 * chats, see `hiddenCopy`.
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
   * The models that the provider has to publish: all of `models`, each followed by the hidden
   * copies of it that the settings name.
   */
  withHiddenCopies(models: readonly OmpModel[]): OmpModel[] {
    const configured = getConfiguredIds();
    return models.flatMap((model) => [
      model,
      ...model.efforts
        .filter((effort) => configured.has(hiddenCopyId(model.id, effort)))
        .map((effort) => hiddenCopy(model, effort)),
    ]);
  }

  /**
   * The ids of OMP models that the settings name, but that aren't in `models`, or not with
   * that effort.
   */
  findMissingIds(models: readonly OmpModel[]): string[] {
    const offered = new Set(this.withHiddenCopies(models).map((model) => model.id));
    return [...getConfiguredIds()].filter((id) => !offered.has(id));
  }

  /**
   * Whether the user's settings have a model, even one of another extension. Only such a model
   * can be unset, because we leave the workspace's settings alone.
   */
  isSetByUser(setting: UtilityModelSetting): boolean {
    return getUserEntry(setting) !== undefined;
  }

  /**
   * Whether a setting has this model, with whatever effort.
   */
  hasModel(setting: UtilityModelSetting, model: OmpModel): boolean {
    const entry = getEntry(setting);
    return entry === PREFIX + model.id || entry?.startsWith(PREFIX + hiddenCopyId(model.id, "")) === true;
  }

  /**
   * Whether a setting has this model with this effort.
   */
  hasEffort(setting: UtilityModelSetting, model: OmpModel, effort: string): boolean {
    return getEntry(setting) === PREFIX + hiddenCopyId(model.id, effort);
  }

  /**
   * The name of the model in a setting, or `undefined` if none is set. A model that isn't in
   * `models`, such as one of another extension, is shown as the setting has it.
   *
   * A hidden copy goes without its label, because our own lists say themselves what the
   * model is for.
   */
  getModelName(setting: UtilityModelSetting, models: readonly OmpModel[]): string | undefined {
    const entry = getEntry(setting);
    const published = this.withHiddenCopies(models).find((model) => PREFIX + model.id === entry);
    return published?.name.replace(COPY_LABEL, "") ?? entry;
  }

  /**
   * Writes a model to one of the user's settings. `effort` is missing if the model has none
   * to choose from.
   */
  async setModel(setting: UtilityModelSetting, model: OmpModel, effort?: string): Promise<void> {
    const id = effort === undefined ? model.id : hiddenCopyId(model.id, effort);
    await save(setting, PREFIX + id, `VS Code now uses ${model.name} for ${UTILITY_JOBS[setting]}.`);
  }

  /**
   * Removes the model from one of the user's settings. VS Code's settings editor can't do
   * that for our hidden copies: it doesn't list them, so it shows "Default" instead, and
   * choosing that changes nothing.
   */
  async unsetModel(setting: UtilityModelSetting): Promise<void> {
    await save(setting, undefined, `The ${UTILITY_NAMES[setting]} is no longer set.`);
  }

  dispose(): void {
    this.subscription.dispose();
    this.changed.dispose();
  }
}

/**
 * The id of a model's hidden copy with a fixed thinking effort.
 */
function hiddenCopyId(modelId: string, effort: string): string {
  return `${modelId}:utility-${effort}`;
}

/**
 * Copies a model with one fixed effort and hides it from the model picker.
 *
 * The picker of Copilot chats shows it anyway.
 * Nobody should choose it there: once the user sets another utility model or effort, the
 * copy is gone, and the chat is stuck.
 * That's why its name starts with a label that says what it is for.
 * At the end of the name, the picker could cut it off.
 * A note in `tooltip` or `detail` wouldn't help, because VS Code doesn't pass these on to
 * Copilot chats.
 */
function hiddenCopy(model: OmpModel, effort: string): OmpModel {
  const { configurationSchema: _, ...rest } = model;
  return {
    ...rest,
    id: hiddenCopyId(model.id, effort),
    name: `${COPY_LABEL}${model.name} (${formatEffort(effort)})`,
    efforts: [effort],
    defaultEffort: effort,
    isUserSelectable: false,
  };
}

/**
 * The ids of OMP models that the settings name, including those of hidden copies. The user's
 * settings count even if the workspace has its own, because Copilot chats only look at the
 * user's.
 */
function getConfiguredIds(): Set<string> {
  const entries = UTILITY_MODEL_SETTINGS.flatMap((setting) => [getEntry(setting), getUserEntry(setting)]);
  const ours = entries.filter((entry) => entry !== undefined).filter((entry) => entry.startsWith(PREFIX));
  return new Set(ours.map((entry) => entry.slice(PREFIX.length)));
}

/**
 * Saves an entry in the user's settings, or removes the one there, and shows the message.
 *
 * Another entry can win over it, usually one of the workspace. We leave that alone, because
 * it is often shared with others, and show a warning instead of the message. VS Code then
 * uses the other one, except in Copilot chats, which only look at the user's settings.
 */
async function save(setting: UtilityModelSetting, entry: string | undefined, message: string): Promise<void> {
  await workspace.getConfiguration("chat").update(setting, entry, ConfigurationTarget.Global);

  if (getEntry(setting) === entry) {
    void window.showInformationMessage(message);
  } else {
    void window.showWarningMessage(
      `This only affects your user settings. The ${UTILITY_NAMES[setting]} is also set elsewhere, for example in this workspace.`,
    );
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
