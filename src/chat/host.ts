/**
 * Host features VS Code has at runtime but not in the published typings. They work without
 * enabling API proposals, which a normally installed extension cannot do.
 */
import type { LanguageModelChatInformation } from "vscode";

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
