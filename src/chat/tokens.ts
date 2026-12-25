import type { LanguageModelChatRequestMessage } from "vscode";
import type { WireImage } from "../gateway/protocol.ts";
import type { OmpModel } from "./models.ts";
import { Buffer } from "node:buffer";
import { estimateTokenCount } from "tokenx";
import { LanguageModelToolCallPart, LanguageModelToolResultPart } from "vscode";
import { imageTokens } from "../imageTokens/formulas.ts";
import { imageRule } from "../imageTokens/rules.ts";
import { imageSize } from "../imageTokens/size.ts";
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
 * Assumed for images whose size can't be read. It is large on purpose, because a count
 * that is too high does less harm than one that is too low.
 */
const UNKNOWN_SIZE = { width: 2048, height: 2048 };

/**
 * Estimates how many tokens a text or message has. VS Code uses this to decide what fits
 * into the context. The gateway has no way to count them exactly.
 *
 * Text is estimated the same way for all models. The cost of an image depends on its size
 * and on the model.
 *
 * Thinking that VS Code passes as a part of its own is counted. In Local chats, that is
 * the thinking of the turn in progress. The thinking of finished turns is only in our
 * marker, which isn't counted, because it depends on the model whether it takes up space there.
 * See `docs/tokenCounts.md`.
 */
export function estimateTokens(value: string | LanguageModelChatRequestMessage, model: OmpModel): number {
  if (typeof value === "string") {
    return estimateTokenCount(value);
  }

  return value.content.reduce((total: number, part) => total + PART_TOKENS + estimatePart(part, model), MESSAGE_TOKENS);
}

/**
 * Estimates a single part of a message.
 */
function estimatePart(part: unknown, model: OmpModel): number {
  if (part instanceof LanguageModelToolCallPart) {
    return estimateTokenCount(`${part.name}(${JSON.stringify(part.input)})`);
  }

  return convertContent(part instanceof LanguageModelToolResultPart ? part.content : [part]).reduce(
    (total, block) => total + (block.type === "image" ? estimateImage(block, model) : estimateTokenCount(block.text)),
    0,
  );
}

/**
 * Estimates an image with the formula of the model's provider.
 */
function estimateImage(image: WireImage, model: OmpModel): number {
  return imageTokens(imageRule(model), imageSize(Buffer.from(image.data, "base64")) ?? UNKNOWN_SIZE);
}
