import type { GatewayModel } from "../gateway/protocol.ts";
import type { HostModelInformation } from "./host.ts";
import { shortNumber } from "../shared.ts";

/**
 * The choice that turns thinking off. It is offered next to OMP's own levels, for models
 * that can do without.
 */
export const NO_THINKING = "none";

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_OUTPUT_TOKENS = 16_000;

/**
 * The largest part of the context window that is set aside for the reply. Some catalog
 * entries allow the whole window as output, which would leave no room for the conversation.
 */
const MAX_OUTPUT_SHARE = 0.5;

/**
 * A model as VS Code sees it, plus what is needed to send requests to it.
 */
export interface OmpModel extends HostModelInformation {
  /**
   * The model's id at the gateway, in the form `provider/id`. A bare id could match
   * several providers. For the hidden utility copies it differs from `id`.
   */
  readonly gatewayId: string;

  readonly api: string;
  readonly provider: string;
  readonly efforts: readonly string[];
  readonly defaultEffort?: string;
  readonly omitMaxOutputTokens: boolean;
}

/**
 * Converts OMP's catalog into models for VS Code, sorted by name. If a provider has
 * several models with the same name, their ids are added to tell them apart.
 */
export function toOmpModels(models: readonly GatewayModel[]): OmpModel[] {
  const nameCounts = new Map<string, number>();

  for (const model of models) {
    nameCounts.set(nameKey(model), (nameCounts.get(nameKey(model)) ?? 0) + 1);
  }

  return models
    .map((model) => toOmpModel(model, nameCounts.get(nameKey(model))! > 1))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * Models with the same key would look the same in the model picker.
 */
function nameKey(model: GatewayModel): string {
  return `${model.provider}/${model.name}`.toLowerCase();
}

/**
 * Describes one model to VS Code.
 *
 * VS Code wants separate limits for input and output, while OMP gives one context window
 * that both share. The space for the reply is therefore subtracted from the window. A choice
 * of context size or thinking effort is only added if the model leaves something to choose.
 */
function toOmpModel(model: GatewayModel, ambiguousName: boolean): OmpModel {
  const gatewayId = `${model.provider}/${model.id}`;
  const window = model.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const largestWindow = Math.max(window, model.maxContextWindow ?? 0);
  const output = Math.max(1, Math.min(model.maxTokens ?? DEFAULT_OUTPUT_TOKENS, Math.floor(window * MAX_OUTPUT_SHARE)));
  const efforts = availableEfforts(model);
  const defaultEffort = pickDefaultEffort(model, efforts);
  const pricing = formatPricing(model);

  const properties: NonNullable<HostModelInformation["configurationSchema"]>["properties"] = {};

  if (largestWindow > window) {
    properties["contextSize"] = {
      type: "number",
      enum: [window - output, largestWindow - output],
      enumItemLabels: [shortNumber(window), shortNumber(largestWindow)],
      default: window - output,
      description: "Context Size",
      group: "tokens",
    };
  }

  if (efforts.length > 1) {
    properties["reasoningEffort"] = {
      type: "string",
      enum: efforts,
      enumItemLabels: efforts.map(formatEffort),
      default: defaultEffort!,
      description: "Thinking Effort",
      group: "navigation",
    };
  }

  return {
    id: gatewayId,
    gatewayId: gatewayId,
    api: model.api,
    provider: model.provider,
    name: ambiguousName ? `${model.name} (${model.id})` : model.name,
    family: model.id.slice(model.id.lastIndexOf("/") + 1),
    version: model.id,
    detail: model.provider,
    tooltip: tooltip(model, window, output, pricing),
    maxInputTokens: largestWindow - output,
    maxOutputTokens: output,
    maxContextWindowTokens: largestWindow,
    capabilities: {
      imageInput: model.imageInput,
      toolCalling: model.supportsTools,
    },
    efforts: efforts,
    omitMaxOutputTokens: model.omitMaxOutputTokens,
    ...(defaultEffort === undefined ? {} : { defaultEffort: defaultEffort }),
    ...(pricing === undefined ? {} : { pricing: pricing }),
    ...(Object.keys(properties).length === 0 ? {} : { configurationSchema: { properties: properties } }),
  };
}

/**
 * The thinking efforts to choose from. Empty if the model doesn't think or its effort
 * can't be changed.
 */
function availableEfforts(model: GatewayModel): string[] {
  if (!model.reasoning || model.efforts.length === 0) {
    return [];
  }

  return model.requiresEffort ? model.efforts : [NO_THINKING, ...model.efforts];
}

/**
 * The effort to use until the user picks one: OMP's default, then high, then medium, then
 * the strongest there is.
 */
function pickDefaultEffort(model: GatewayModel, efforts: readonly string[]): string | undefined {
  return (
    [model.defaultEffort, "high", "medium"].find((effort) => effort !== undefined && efforts.includes(effort)) ??
    efforts.at(-1)
  );
}

/**
 * Adds hidden copies of the models that VS Code uses for small jobs such as commit messages.
 *
 * VS Code stores a utility model as a plain id, with no place for a thinking effort. The
 * effort therefore becomes part of the id, as in
 * `anthropic/claude-haiku-5-5:utility-low`. A model with that id has to exist, so the
 * ones that the settings name are published here. They don't appear in the model picker.
 */
export function withUtilityAliases(models: readonly OmpModel[], configuredIds: ReadonlySet<string>): OmpModel[] {
  return models.flatMap((model) => [
    model,
    ...model.efforts
      .filter((effort) => configuredIds.has(utilityModelId(model.id, effort)))
      .map((effort) => utilityAlias(model, effort)),
  ]);
}

/**
 * The id of a model's hidden copy with a fixed thinking effort.
 */
export function utilityModelId(modelId: string, effort: string): string {
  return `${modelId}:utility-${effort}`;
}

/**
 * Copies a model with one fixed effort and hides it from the model picker.
 */
function utilityAlias(model: OmpModel, effort: string): OmpModel {
  const { configurationSchema: _, ...rest } = model;
  return {
    ...rest,
    id: utilityModelId(model.id, effort),
    name: `${model.name} (Utility, ${formatEffort(effort)})`,
    efforts: [effort],
    defaultEffort: effort,
    isUserSelectable: false,
  };
}

/**
 * The text shown when pointing at a model in the picker. It describes limits, abilities
 * and price.
 */
function tooltip(model: GatewayModel, window: number, output: number, pricing: string | undefined): string {
  const facts = [
    `${shortNumber(window)} context`,
    ...(model.maxContextWindow !== undefined && model.maxContextWindow > window
      ? [`up to ${shortNumber(model.maxContextWindow)}`]
      : []),
    `${shortNumber(model.maxTokens ?? output)} max output`,
    ...(model.imageInput ? ["Vision"] : []),
    ...(model.supportsTools ? ["Tools"] : []),
    ...(model.reasoning ? ["Thinking"] : []),
    ...(model.isBeta ? ["Beta"] : []),
  ];
  return [
    ...(model.description === undefined ? [] : [model.description]),
    `${model.provider}/${model.id} via OMP`,
    facts.join(" · "),
    ...(pricing === undefined ? [] : [`Price: ${pricing}`]),
  ].join("\n\n");
}

/**
 * The price in words, or `undefined` if OMP doesn't know it.
 */
function formatPricing({ cost, pricingStatus }: GatewayModel): string | undefined {
  if (cost !== undefined && (cost.input > 0 || cost.output > 0)) {
    return `$${formatPrice(cost.input)} in / $${formatPrice(cost.output)} out per 1M tokens`;
  }

  switch (pricingStatus) {
    case "free":
      return "Free";
    case "included":
      return "Included in plan";
    case "variable":
      return "Variable";
    // Zero rates without a status mean OMP does not know the price.
    default:
      return undefined;
  }
}

function formatPrice(value: number): string {
  return String(Number(value.toFixed(4)));
}

/**
 * The name of a thinking effort for the user, such as "Extra High" for `xhigh`.
 */
export function formatEffort(effort: string): string {
  return effort === "xhigh" ? "Extra High" : effort.charAt(0).toUpperCase() + effort.slice(1);
}
