import type { GatewayModel, ModelCost, TokenCost } from "../gateway/protocol.ts";
import type { ConfigurationProperty, HostModelInformation } from "./host.ts";
import { shortNumber, withoutUndefined } from "../shared.ts";

/**
 * The choice that turns thinking off. It is offered next to OMP's own levels, for models
 * that can do without.
 */
export const NO_THINKING = "none";

/**
 * The context window, in tokens, of models for which OMP doesn't know it. This is a
 * cautious guess: if it is too small, VS Code only shortens the chat too early, but if it
 * is too large, requests fail.
 */
const DEFAULT_CONTEXT_WINDOW = 128_000;

/**
 * The output limit, in tokens, of models for which OMP doesn't know it. It only decides
 * how much of the context window is kept free for the reply, and is not sent to the model.
 */
const DEFAULT_OUTPUT_TOKENS = 16_000;

/**
 * The largest part of the context window that is set aside for the reply. Some catalog
 * entries allow the whole window as output, which would leave no room for the conversation.
 */
const MAX_OUTPUT_SHARE = 0.5;

/**
 * From this size on, in tokens, the window of a model used with a ChatGPT login includes
 * the reply. According to OpenAI, its largest models take at most 922,000 tokens of input,
 * and 1,050,000 together with the reply. So a window of a million can't be the input alone.
 */
const CODEX_TOTAL_WINDOW = 1_000_000;

/**
 * A model as VS Code sees it, plus what is needed to send requests to it.
 */
export interface OmpModel extends HostModelInformation {
  /**
   * The model's id at the gateway, in the form `provider/id`. A bare id could match
   * several providers. For the hidden copies of `UtilityModels` it differs from `id`.
   */
  readonly gatewayId: string;

  /**
   * The wire format of the provider, see `GatewayModel`. It helps to guess how the model
   * counts images.
   */
  readonly api: string;

  /**
   * The thinking efforts to choose from, including `NO_THINKING` if the model can do without.
   * Empty if there is no choice. A hidden copy has only its own.
   */
  readonly efforts: readonly string[];

  /**
   * One of `efforts`, used until the user picks another. Missing if there is no choice.
   */
  readonly defaultEffort?: string;

  /**
   * Whether requests must not contain an output limit, see `GatewayModel`.
   */
  readonly omitMaxOutputTokens: boolean;
}

/**
 * How many tokens a request and its reply can have.
 */
interface TokenLimits {
  readonly input: number;
  readonly output: number;
}

/**
 * Converts OMP's catalog into models for VS Code, sorted by name. If several models have
 * the same name, `distinctName` adds what tells them apart.
 */
export function toOmpModels(models: readonly GatewayModel[]): OmpModel[] {
  return [...Map.groupBy(models, nameKey).values()]
    .flatMap((sameName) => sameName.map((model) => toOmpModel(model, distinctName(model, sameName))))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * Models with the same key count as models with the same name.
 * Some providers write a name with other capital letters, or with hyphens instead of spaces.
 * In the model picker, such names look nearly the same.
 */
function nameKey(model: GatewayModel): string {
  return model.name.toLowerCase().replace(/[\s-]+/g, " ");
}

/**
 * The name of a model in VS Code. If several models have the same name, what tells them
 * apart is added:
 *
 * - The model's id, if its own provider has the name more than once.
 * - The provider, if other providers have the name too.
 *
 * ```
 * Kimi K3 (moonshot)
 * Kimi K3 (kimi-k3-max, cursor)
 * ```
 *
 * The provider is also in `detail`, but the rows of the model picker don't show that.
 *
 * `sameName` has all models with this name, including the model itself.
 */
function distinctName(model: GatewayModel, sameName: readonly GatewayModel[]): string {
  const needsId = sameName.filter((other) => other.provider === model.provider).length > 1;
  const needsProvider = sameName.some((other) => other.provider !== model.provider);
  // The picker cuts off long names, so the id comes first. After the provider, it would
  // often be cut off, and the models of one provider would look the same again.
  const additions = [...(needsId ? [model.id] : []), ...(needsProvider ? [model.provider] : [])];
  return additions.length === 0 ? model.name : `${model.name} (${additions.join(", ")})`;
}

/**
 * Describes one model to VS Code. `name` is its name from `distinctName`.
 *
 * VS Code wants separate limits for input and output, while OMP gives one context window,
 * see `tokenLimits`. `maxContextWindowTokens` must be the sum of both, because the Copilot
 * harness keeps the input within what the output leaves of it. If that is nothing, it
 * doesn't even send a request.
 *
 * A choice of context size or thinking effort is only added if the model leaves something
 * to choose.
 *
 * The names of the two choices are not ours. VS Code and Copilot Chat know `contextSize`
 * and `reasoningEffort` from their own models. In the Local harness, Copilot Chat itself
 * keeps the conversation within `contextSize`, which counts only the input, so nothing
 * here reads it. `reasoningEffort` arrives with each request, see `buildRequest`.
 */
function toOmpModel(model: GatewayModel, name: string): OmpModel {
  const gatewayId = `${model.provider}/${model.id}`;
  const window = model.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const largestWindow = Math.max(window, model.maxContextWindow ?? 0);
  const limits = tokenLimits(model, window);
  const largestLimits = tokenLimits(model, largestWindow);
  const efforts = availableEfforts(model);
  const defaultEffort = pickDefaultEffort(model, efforts);
  const pricing = formatPricing(model);

  const properties: Record<string, ConfigurationProperty> = {};

  if (largestWindow > window) {
    properties["contextSize"] = {
      type: "number",
      enum: [limits.input, largestLimits.input],
      enumItemLabels: [shortNumber(window), shortNumber(largestWindow)],
      default: limits.input,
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

  return withoutUndefined({
    id: gatewayId,
    gatewayId: gatewayId,
    api: model.api,
    name: name,
    family: modelFamily(model.id),
    version: model.id,
    detail: model.provider,
    tooltip: tooltip(model, window, limits.output, pricing),
    maxInputTokens: largestLimits.input,
    maxOutputTokens: largestLimits.output,
    maxContextWindowTokens: largestLimits.input + largestLimits.output,
    capabilities: {
      imageInput: model.imageInput,
      toolCalling: model.supportsTools,
    },
    efforts: efforts,
    omitMaxOutputTokens: model.omitMaxOutputTokens,
    defaultEffort: defaultEffort,
    pricing: pricing,
    configurationSchema: Object.keys(properties).length === 0 ? undefined : { properties: properties },
  });
}

/**
 * Splits a context window of a model into the limits for input and output.
 *
 * If the window is for the input alone, the reply has its own space. That is only limited
 * to the size of the input, because some catalog entries allow very long replies, and the
 * sum would then exceed what the model can take by far.
 */
function tokenLimits(model: GatewayModel, window: number): TokenLimits {
  const output = model.maxTokens ?? DEFAULT_OUTPUT_TOKENS;

  if (isInputWindow(model, window)) {
    return { input: window, output: Math.min(output, window) };
  }

  const reserved = Math.max(1, Math.min(output, Math.floor(window * MAX_OUTPUT_SHARE)));
  return { input: window - reserved, output: reserved };
}

/**
 * Whether a context window counts only the input. The gateway doesn't say so, but there
 * are two cases, as seen in the source code of OMP 19.8.14:
 *
 * - Some models cost more if a request has more input than a threshold. Unless the user
 *   turns on `extendedContext`, OMP gives that threshold as their window, although the
 *   models can take more. Cursor's models are left out, because for most of them, the real
 *   window has the same size.
 * - With a ChatGPT login, the window is the largest input, whether OpenAI reports it or OMP
 *   corrects it. Only the windows of `CODEX_TOTAL_WINDOW` and more include the reply.
 */
function isInputWindow(model: GatewayModel, window: number): boolean {
  if (model.api === "openai-codex-responses") {
    return window < CODEX_TOTAL_WINDOW;
  }

  return model.api !== "cursor-agent" && window === model.cost?.longContext?.inputThreshold;
}

/**
 * The name by which Copilot Chat recognizes a model in the Local harness. It has system
 * prompts of its own for Claude, GPT, Grok and others, but recognizes these three only if
 * the name starts with theirs. MiniMax, Kimi, GLM 4.6 and GLM 4.7 are also found behind a
 * prefix.
 *
 * Some providers put the maker in front of the name, and Bedrock also the region, such as
 * `us.anthropic.claude-opus-5-5` or `openai-gpt-5.1`. Without removing both, these models
 * would get the general prompt.
 */
function modelFamily(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1).replace(/^(?:[a-z-]+\.)?(?:anthropic|openai|xai)[.-]/, "");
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
 * The text shown when pointing at a model in the picker. It describes limits, abilities
 * and prices. VS Code reads it as Markdown.
 */
function tooltip(model: GatewayModel, window: number, output: number, pricing: string | undefined): string {
  const hasSizeChoice = (model.maxContextWindow ?? 0) > window;
  const facts = [
    // VS Code shows the context itself: the sizes to choose from, or the sum of input and
    // output. If the window is for the input alone, that sum is larger than the window, so
    // only this text tells how much input the model takes.
    ...(isInputWindow(model, window) && !hasSizeChoice ? [`${shortNumber(window)} input`] : []),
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
    ...(hasPrices(model.cost) ? [priceTable(model.cost)] : pricing === undefined ? [] : [`Price: ${pricing}`]),
  ].join("\n\n");
}

/**
 * The price in words, or `undefined` if OMP doesn't know it.
 */
function formatPricing(model: GatewayModel): string | undefined {
  const { cost, pricingStatus } = model;

  if (hasPrices(cost)) {
    return usualPrices(cost);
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

/**
 * Whether there is anything to show. If the prices for input and output are zero,
 * `pricingStatus` says why.
 */
function hasPrices(cost: ModelCost | undefined): cost is ModelCost {
  return cost !== undefined && (cost.input > 0 || cost.output > 0);
}

/**
 * The usual prices of a model in one line, for lists that can't show a table:
 *
 * ```
 * $10 in / $50 out / $1 cache read / $12.5 cache write per 1M tokens
 * ```
 *
 * The higher ones for requests with a lot of input are left out, as VS Code does in its
 * list for Copilot's own models. So are prices of 0, because that can also mean that OMP
 * doesn't know them.
 */
function usualPrices(cost: ModelCost): string {
  const prices = [
    [cost.input, "in"],
    [cost.output, "out"],
    [cost.cacheRead, "cache read"],
    [cost.cacheWrite, "cache write"],
  ] as const;
  const known = prices.filter(([price]) => price > 0).map(([price, name]) => `${formatPrice(price)} ${name}`);
  return `${known.join(" / ")} per 1M tokens`;
}

/**
 * A Markdown table with all prices of a model, and a column for each set of them:
 *
 * ```
 * Per 1M tokens    Usual    > 272K input
 * Input              $10             $20
 * Output             $50             $75
 * Cache read          $1              $2
 * Cache write      $12.5             $25
 * ```
 *
 * It shows what OMP sends, without checking which set applies to the context sizes that
 * the user can choose.
 *
 * VS Code has a table for prices too, but we can't use it. It labels all prices as Copilot
 * credits, while these are dollars, and only appears if the user's Copilot account is
 * billed by credits.
 */
function priceTable(cost: ModelCost): string {
  const { longContext } = cost;
  const columns: Array<{ readonly title: string; readonly prices: TokenCost }> =
    longContext === undefined
      ? [{ title: "Price", prices: cost }]
      : [
          { title: "Usual", prices: cost },
          {
            title: `${longContext.inputThresholdInclusive ? "≥" : ">"} ${shortNumber(longContext.inputThreshold)} input`,
            prices: longContext,
          },
        ];
  // VS Code puts hardly any space between the columns. Markdown removes normal spaces at
  // the start of a cell, but keeps non-breaking ones.
  const row = (label: string, cell: (column: (typeof columns)[number]) => string) =>
    `| ${[label, ...columns.map((column) => `&nbsp;&nbsp;&nbsp;&nbsp;${cell(column)}`)].join(" | ")} |`;
  const priceRow = (label: string, key: keyof TokenCost) => row(label, (column) => tablePrice(column.prices[key]));
  return [
    row("Per 1M tokens", (column) => column.title),
    `| :-- |${" --: |".repeat(columns.length)}`,
    priceRow("Input", "input"),
    priceRow("Output", "output"),
    priceRow("Cache read", "cacheRead"),
    priceRow("Cache write", "cacheWrite"),
  ].join("\n");
}

/**
 * A price in the table. For 0 it is a dash, because that can also mean that OMP doesn't
 * know the price.
 */
function tablePrice(value: number): string {
  return value > 0 ? formatPrice(value) : "–";
}

/**
 * Writes a price with at most 6 decimals. This rounds away the errors of calculations,
 * such as in 0.09999999999999999, and digits that don't matter.
 */
function formatPrice(value: number): string {
  return `$${Number(value.toFixed(6))}`;
}

/**
 * The name of a thinking effort for the user, such as "Extra High" for `xhigh`.
 */
export function formatEffort(effort: string): string {
  return effort === "xhigh" ? "Extra High" : effort.charAt(0).toUpperCase() + effort.slice(1);
}
