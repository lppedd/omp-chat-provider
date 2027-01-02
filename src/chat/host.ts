/**
 * Host features VS Code has at runtime but not in the published typings. They work
 * without enabling API proposals, which a normally installed extension cannot do.
 */
import type {
  LanguageModelChatInformation,
  LanguageModelChatMessageRole,
  LanguageModelResponsePart,
  LanguageModelToolResultPart,
} from "vscode";
import * as vscode from "vscode";

/**
 * A piece of the model's thinking.
 */
export type ThinkingPart = LanguageModelResponsePart & {
  readonly value: string | string[];
  readonly id?: string;

  /**
   * Can hold data that comes back with the history in the Copilot harness.
   */
  readonly metadata?: Record<string, unknown>;
};

/**
 * The constructor of `ThinkingPart`, as VS Code has it at runtime.
 */
type ThinkingPartConstructor = new (
  value: string | string[],
  id?: string,
  metadata?: Record<string, unknown>,
) => ThinkingPart;

/**
 * VS Code's class for thinking. It is not in the published typings, so it is looked up by
 * its name. `undefined` if this version of VS Code doesn't have it. Models then still
 * work, but their thinking isn't shown.
 */
const LanguageModelThinkingPart = (vscode as unknown as Record<string, unknown>)["LanguageModelThinkingPart"] as
  ThinkingPartConstructor | undefined;

/**
 * Whether this version of VS Code has thinking parts. Without them, thinking isn't shown,
 * and the Copilot harness loses it.
 */
export const hasThinkingParts = LanguageModelThinkingPart !== undefined;

/**
 * Creates a thinking part, or returns `undefined` if this version of VS Code doesn't have them.
 */
export function thinkingPart(
  value: string | string[],
  id: string,
  metadata?: Record<string, unknown>,
): ThinkingPart | undefined {
  return LanguageModelThinkingPart === undefined ? undefined : new LanguageModelThinkingPart(value, id, metadata);
}

/**
 * Whether a part of a message is thinking.
 */
export function isThinkingPart(part: unknown): part is ThinkingPart {
  return LanguageModelThinkingPart !== undefined && part instanceof LanguageModelThinkingPart;
}

/**
 * `LanguageModelError` with the function for rate limits. VS Code has it since version 1.143.
 */
interface RateLimitErrors {
  readonly RateLimited?: (message: string, retryAfterMs: number | undefined) => Error;
}

/**
 * Creates VS Code's own error for a rate limit, which can say how long to wait.
 * Returns `undefined` if this version of VS Code can't. That may also happen in a later
 * version, because the function isn't an official API yet.
 */
export function rateLimitError(message: string, retryAfterMs: number | undefined): Error | undefined {
  const errors = vscode.LanguageModelError as RateLimitErrors;
  return errors.RateLimited?.(message, retryAfterMs);
}

/**
 * Whether VS Code marked a tool's result as failed. The published typings don't know the field.
 * In VS Code 1.151.1 it exists, but neither harness sets it, so failed tools still count
 * as successful there.
 */
export function isFailedResult(part: LanguageModelToolResultPart): boolean {
  return "isError" in part && part.isError === true;
}

/**
 * The role of system messages. The published typings only know users and assistants.
 */
export const SYSTEM_ROLE = 3 as LanguageModelChatMessageRole;

/**
 * Extra fields that VS Code's chats pass with a request.
 */
export interface HostRequestOptions {
  /**
   * What the user chose in the model picker, such as the thinking effort.
   */
  readonly modelConfiguration?: { readonly reasoningEffort?: unknown };

  /**
   * The id of the extension that asks.
   */
  readonly requestInitiator?: string;
}

/**
 * The two ways in which VS Code runs a chat, see `docs/architecture.md`.
 */
export type Harness = "Local" | "Copilot";

/**
 * Which harness sent a request, or `undefined` if it was something else, such as another
 * extension. Copilot Chat runs the Local harness, and `core` is VS Code itself, which
 * includes the Agent Host. Subagents count as well (seen with VS Code 1.151.1).
 */
export function harnessOf(initiator: string | undefined): Harness | undefined {
  switch (initiator?.toLowerCase()) {
    case "github.copilot-chat":
      return "Local";
    case "core":
      return "Copilot";
    default:
      return undefined;
  }
}

/**
 * A choice that the model picker offers for a model, such as the thinking effort.
 * What the user picks arrives in `modelConfiguration`, under the name of the property.
 */
export interface ConfigurationProperty {
  readonly type: "string" | "number";

  /**
   * The possible values.
   */
  readonly enum: ReadonlyArray<string | number>;

  /**
   * The names of the values for the user, with the same length and order as `enum`.
   */
  readonly enumItemLabels: readonly string[];

  /**
   * The value until the user picks one. It must be one of `enum`.
   */
  readonly default: string | number;

  readonly description: string;

  /**
   * Where the choice appears: `navigation` puts it directly into the model picker,
   * `tokens` is for the size of the context.
   */
  readonly group: "navigation" | "tokens";
}

/**
 * Extra fields that VS Code reads from a model.
 */
export interface HostModelInformation extends LanguageModelChatInformation {
  /**
   * The whole context window, for input and output together.
   */
  readonly maxContextWindowTokens?: number;

  /**
   * `false` hides the model from the model picker, except in Copilot chats.
   */
  readonly isUserSelectable?: boolean;

  /**
   * The price in words.
   */
  readonly pricing?: string;

  /**
   * The choices for the model. VS Code gives some names a meaning, see `toOmpModel`.
   */
  readonly configurationSchema?: { readonly properties: Record<string, ConfigurationProperty> };
}
