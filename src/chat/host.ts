/**
 * Host features VS Code has at runtime but not in the published typings. They work without
 * enabling API proposals, which a normally installed extension cannot do.
 */
import type {
  LanguageModelChatInformation,
  LanguageModelChatMessageRole,
  LanguageModelResponsePart,
  LanguageModelToolResultPart,
} from "vscode";
import * as vscode from "vscode";

/**
 * A piece of the model's thinking. `metadata` can hold data that comes back with the
 * history in the Copilot harness.
 */
export type ThinkingPart = LanguageModelResponsePart & {
  readonly value: string | string[];
  readonly id?: string;
  readonly metadata?: Record<string, unknown>;
};

type ThinkingPartConstructor = new (value: string, id?: string, metadata?: Record<string, unknown>) => ThinkingPart;

const LanguageModelThinkingPart = (vscode as unknown as Record<string, unknown>)["LanguageModelThinkingPart"] as
  ThinkingPartConstructor | undefined;

/**
 * Creates a thinking part, or returns `undefined` if this version of VS Code doesn't have
 * them.
 */
export function thinkingPart(value: string, id: string, metadata?: Record<string, unknown>): ThinkingPart | undefined {
  return LanguageModelThinkingPart === undefined ? undefined : new LanguageModelThinkingPart(value, id, metadata);
}

/**
 * Whether a part of a message is thinking.
 */
export function isThinkingPart(part: unknown): part is ThinkingPart {
  return LanguageModelThinkingPart !== undefined && part instanceof LanguageModelThinkingPart;
}

/**
 * `LanguageModelError` with the function for rate limits. Older versions of VS Code lack it.
 */
interface RateLimitErrors {
  readonly RateLimited?: (message: string, retryAfterMs: number | undefined) => Error;
}

/**
 * Creates VS Code's own error for a rate limit, which can say how long to wait. Returns
 * `undefined` if this version of VS Code can't.
 */
export function rateLimitError(message: string, retryAfterMs: number | undefined): Error | undefined {
  const errors = vscode.LanguageModelError as RateLimitErrors;
  return errors.RateLimited?.(message, retryAfterMs);
}

/**
 * Whether VS Code marked a tool's result as failed. The published typings don't know the
 * field. In VS Code 1.151.1 it exists, but neither harness sets it, so failed tools still
 * count as successful there.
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
 *
 * - `modelConfiguration` holds what the user chose in the model picker, such as the
 *   thinking effort.
 * - `requestInitiator` is the id of the extension that asks.
 */
export interface HostRequestOptions {
  readonly modelConfiguration?: { readonly reasoningEffort?: unknown };
  readonly requestInitiator?: string;
}

/**
 * A choice that the model picker offers for a model, such as the thinking effort.
 */
interface ConfigurationProperty {
  readonly type: "string" | "number";
  readonly enum: ReadonlyArray<string | number>;
  readonly enumItemLabels: readonly string[];
  readonly default: string | number;
  readonly description: string;
  readonly group: "navigation" | "tokens";
}

/**
 * Extra fields that VS Code reads from a model: its whole context window, whether the
 * picker shows it, its price and its choices.
 */
export interface HostModelInformation extends LanguageModelChatInformation {
  readonly maxContextWindowTokens?: number;
  readonly isUserSelectable?: boolean;
  readonly pricing?: string;
  readonly configurationSchema?: { readonly properties: Record<string, ConfigurationProperty> };
}
