import type { LanguageModelChatRequestMessage } from "vscode";
import { estimateTokenCount } from "tokenx";
import { LanguageModelToolCallPart, LanguageModelToolResultPart } from "vscode";
import { convertContent } from "./convert.ts";

/**
 * Roughly what a provider adds for the frame around each message.
 */
const MESSAGE_TOKENS = 4;

/**
 * Roughly what a provider adds for the frame around each part of a message.
 */
const PART_TOKENS = 3;

/**
 * A typical cost of an image. The real one depends on its size and the provider.
 */
const IMAGE_TOKENS = 1_000;

/**
 * Estimates how many tokens a text or message has. VS Code uses this to decide what fits
 * into the context. The gateway has no way to count them exactly.
 */
export function estimateTokens(value: string | LanguageModelChatRequestMessage): number {
  if (typeof value === "string") {
    return estimateTokenCount(value);
  }

  return value.content.reduce((total: number, part) => total + PART_TOKENS + estimatePart(part), MESSAGE_TOKENS);
}

/**
 * Estimates a single part of a message.
 */
function estimatePart(part: unknown): number {
  if (part instanceof LanguageModelToolCallPart) {
    return estimateTokenCount(`${part.name}(${JSON.stringify(part.input)})`);
  }

  return convertContent(part instanceof LanguageModelToolResultPart ? part.content : [part]).reduce(
    (total, block) => total + (block.type === "image" ? IMAGE_TOKENS : estimateTokenCount(block.text)),
    0,
  );
}
