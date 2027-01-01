import type { LanguageModelChatRequestMessage } from "vscode";
import type { AssistantMessage, WireBlock, WireImage, WireMessage, WireText } from "../gateway/protocol.ts";
import type { ReplayState, ReplayTurn } from "./replay.ts";
import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import {
  LanguageModelChatMessageRole,
  LanguageModelDataPart,
  LanguageModelTextPart,
  LanguageModelToolCallPart,
  LanguageModelToolResultPart,
} from "vscode";
import { imageType } from "../imageTokens/size.ts";
import { isRecord } from "../shared.ts";
import { addCodexItems } from "./codexHistory.ts";
import { isFailedResult, SYSTEM_ROLE } from "./host.ts";
import { comparableCallId, isMarker, markerState, STATEFUL_MARKER, thinkingState, wholeReplyState } from "./replay.ts";

type Parts = LanguageModelChatRequestMessage["content"];

/**
 * What a tool result needs to know about its tool call.
 */
interface ToolCallReference {
  readonly id: string;
  readonly name: string;
}

/**
 * Data parts that VS Code uses for its own bookkeeping. They aren't part of the conversation.
 */
const HOST_MIME_TYPES = new Set(["cache_control", STATEFUL_MARKER, "usage", "context_management"]);

/**
 * The origin given to a reply without a state. Another provider wrote it, so OMP must not
 * take it for a reply of the current model.
 */
export const FOREIGN_TURN: ReplayTurn = {
  api: "openai-completions",
  provider: "vscode",
  model: "unknown",
};

/**
 * OMP's format has token counts in every reply. VS Code's history doesn't include them,
 * so they are all 0.
 */
const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  },
};

/**
 * Converts VS Code's chat history into OMP's messages.
 *
 * VS Code has three roles: system, user and assistant. System messages at the start
 * become the system prompt. Later ones become `developer` messages, so that they keep
 * their place. A user message can contain tool results, which OMP wants as messages of
 * their own.
 */
export function convertMessages(
  messages: readonly LanguageModelChatRequestMessage[],
  restored: ReadonlyMap<LanguageModelChatRequestMessage, ReplayState> = new Map(),
): { systemPrompt: string[]; messages: WireMessage[] } {
  const systemPrompt: string[] = [];
  const converted: WireMessage[] = [];
  const calls = new Map<string, ToolCallReference>();

  for (const message of messages) {
    if (message.role === LanguageModelChatMessageRole.Assistant) {
      const assistant = convertAssistant(message.content, restored.get(message));

      if (assistant !== undefined) {
        converted.push(assistant);

        for (const block of assistant.content.filter((candidate) => candidate.type === "toolCall")) {
          const id = String(block["id"]);
          calls.set(comparableCallId(id), { id: id, name: String(block["name"]) });
        }
      }
    } else if (message.role === SYSTEM_ROLE) {
      const content = convertContent(message.content);

      if (content.length === 0) {
        continue;
      }

      if (converted.length === 0) {
        systemPrompt.push(content.map((block) => (block.type === "text" ? block.text : "")).join("\n"));
      } else {
        converted.push({ role: "developer", content: content, timestamp: 0 });
      }
    } else {
      converted.push(...convertUser(message.content, calls));
    }
  }

  return {
    systemPrompt: systemPrompt,
    messages: addCodexItems(converted),
  };
}

/**
 * Splits a user message into tool results and the rest. The results come first, because
 * providers expect them right after the tool calls they answer.
 *
 * `calls` has the converted tool calls so far, by `comparableCallId`. A result gets the id
 * and the name from there, because `toolCall` may have given the call its original id back.
 */
function convertUser(parts: Parts, calls: ReadonlyMap<string, ToolCallReference>): WireMessage[] {
  const messages: WireMessage[] = [];

  for (const part of parts) {
    if (part instanceof LanguageModelToolResultPart) {
      const content = convertContent(part.content);
      const call = calls.get(comparableCallId(part.callId));
      messages.push({
        role: "toolResult",
        toolCallId: call?.id ?? part.callId,
        toolName: call?.name ?? "unknown",
        content: content.length > 0 ? content : [{ type: "text", text: "(no output)" }],
        isError: isFailedResult(part),
        timestamp: 0,
      });
    }
  }

  const content = convertContent(parts.filter((part) => !(part instanceof LanguageModelToolResultPart)));

  if (content.length > 0) {
    messages.push({ role: "user", content: content, timestamp: 0 });
  }

  return messages;
}

/**
 * Converts the parts of a message, or of a tool result, into text and images. Parts that
 * hold neither are left out or written as JSON.
 */
export function convertContent(parts: readonly unknown[]): Array<WireText | WireImage> {
  return parts.flatMap((part): Array<WireText | WireImage> => {
    if (part instanceof LanguageModelTextPart) {
      return part.value.length > 0 ? [{ type: "text", text: part.value }] : [];
    }

    if (part instanceof LanguageModelDataPart) {
      return convertData(part);
    }

    if (part instanceof LanguageModelToolCallPart || !isRecord(part)) {
      return [];
    }

    // Tool results may hold prompt-tsx trees and other host values.
    const value = part["value"];
    const text = JSON.stringify(value === undefined ? part : value);
    return text === undefined ? [] : [{ type: "text", text: text }];
  });
}

/**
 * Converts an attachment. Images that OMP accepts and text, such as SVG, are passed on.
 * For anything else, the model gets a note that something was left out.
 */
function convertData(part: LanguageModelDataPart): Array<WireText | WireImage> {
  if (HOST_MIME_TYPES.has(part.mimeType) || part.data.length === 0) {
    return [];
  }

  // OMP refuses the whole request if it has an image of another format, such as BMP.
  // And providers check the bytes, so an image whose declared type is wrong would be rejected.
  const image = imageType(part.data);

  if (image !== undefined) {
    return [
      {
        type: "image",
        data: Buffer.from(part.data).toString("base64"),
        mimeType: image,
      },
    ];
  }

  // Parameters can follow the type, such as `application/json; charset=utf-8`.
  const textual = /^text\/|[/+](?:json|xml)(?:;|$)/i.test(part.mimeType);
  return [
    {
      type: "text",
      text: textual
        ? new TextDecoder().decode(part.data)
        : `[${part.mimeType} attachment omitted: OMP accepts only text and PNG, JPEG, GIF or WebP images here]`,
    },
  ];
}

/**
 * Rebuilds a reply of the model, including its reasoning.
 *
 * If there is a marker, a state from disk or one that `onlyWholeReplyState` finds, it
 * describes the whole reply. Without one, the parts are used in the order they arrive in. See
 * `replay.ts` for why there are two ways.
 * Returns `undefined` if nothing is left of the reply.
 */
function convertAssistant(parts: Parts, restored: ReplayState | undefined): AssistantMessage | undefined {
  const marked = parts.map(markerState).find((candidate) => candidate !== undefined);
  const state = marked ?? restored ?? onlyWholeReplyState(parts);
  const { turn, content } = state === undefined ? inPartOrder(parts) : inStateOrder(parts, state);

  if (content.length === 0) {
    return undefined;
  }

  return {
    timestamp: 0,
    ...turn,
    role: "assistant",
    content: content,
    usage: EMPTY_USAGE,
    stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
  };
}

/**
 * The state of the whole reply, if a thinking part has one, see `wholeReplyMetadata`.
 * Copilot can merge several replies into one message. The state then only describes one of
 * them, so it isn't returned, and `inPartOrder` uses it instead.
 */
function onlyWholeReplyState(parts: Parts): ReplayState | undefined {
  const state = parts.map(wholeReplyState).find((candidate) => candidate !== undefined);
  const isOnly = parts.every((part) => [undefined, state?.reply].includes(thinkingState(part)?.reply));
  return isOnly ? state : undefined;
}

/**
 * All text of a message in one piece.
 */
export function textOf(parts: Parts): string {
  return parts
    .filter((part) => part instanceof LanguageModelTextPart)
    .map((part) => part.value)
    .join("");
}

export function callsOf(parts: Parts): LanguageModelToolCallPart[] {
  return parts.filter((part) => part instanceof LanguageModelToolCallPart);
}

/**
 * Rebuilds a reply from a state that describes all its blocks.
 *
 * The state knows the order of the blocks and holds the reasoning, while the message
 * holds the text and the tool calls. The text arrives in one piece and is cut again at
 * the saved lengths, and at the saved `start` if OMP has moved a text.
 * If its total length has changed, VS Code has edited it and the cuts would be wrong, so it
 * stays in one piece, at the place of the last text. At that of the first one, the message
 * could end with thinking, which Claude doesn't accept.
 * Tool calls that the state doesn't know are added at the end.
 *
 * Text that OMP has discarded is left out, because the model should not read it again.
 * If VS Code has edited the text, nothing tells where the discarded part ends, so it stays.
 * It also stays if the reply has no other text and no tool call, because then nothing or
 * only thinking would be left.
 * For example, VS Code can leave out a call that has no result.
 */
function inStateOrder(parts: Parts, state: ReplayState): { turn: ReplayTurn; content: WireBlock[] } {
  const blocks = state.entries.map((entry) => entry.block);
  const text = textOf(parts);
  const calls = new Map(callsOf(parts).map((part) => [comparableCallId(part.callId), part]));
  const lengths = blocks.filter((block) => block.type === "text").map((block) => Number(block["length"]));
  const hasMore = text.slice(state.discarded).trim() !== "" || calls.size > 0;
  const discarded = hasMore ? (state.discarded ?? 0) : 0;
  const intact = lengths.reduce((total, length) => total + length, discarded) === text.length;
  const lastText = blocks.findLast((block) => block.type === "text");
  const content: WireBlock[] = [];
  let offset = intact ? discarded : 0;

  for (const block of blocks) {
    if (block.type === "text") {
      const { length, start: movedStart, ...rest } = block;
      const start = intact ? Number(movedStart ?? offset) : offset;
      const end = intact ? start + Number(length) : block === lastText ? text.length : offset;
      const value = text.slice(start, end);
      offset += value.length;

      if (value.length > 0) {
        content.push(intact ? { ...rest, text: value } : { type: "text", text: value });
      }
    } else if (block.type === "toolCall") {
      const id = comparableCallId(String(block["id"]));
      const call = calls.get(id);

      if (call !== undefined) {
        content.push(toolCall(call, block));
      }

      calls.delete(id);
    } else {
      content.push(block);
    }
  }

  if (offset < text.length) {
    content.push({ type: "text", text: text.slice(offset) });
  }

  for (const call of calls.values()) {
    content.push(toolCall(call));
  }

  return { turn: state.turn, content: content };
}

/**
 * Rebuilds a reply from the thinking parts of the Copilot harness.
 *
 * There, the parts keep their order, and each block that must be preserved is attached to
 * a thinking part at its place. The same block can arrive twice if it grew while the
 * reply was streamed. Its last version is used, at the place of the first.
 *
 * If there is a state of the whole reply too, blocks that it doesn't have are left out,
 * because OMP has discarded them. The others are used only once, although OMP may have
 * moved them and their states came again for the new places.
 *
 * A state can also belong to a tool call, such as Gemini's signature. It is then merged
 * into that call instead of becoming a block of its own.
 */
function inPartOrder(parts: Parts): { turn: ReplayTurn; content: WireBlock[] } {
  const states = parts.map(thinkingState);
  const known = states.filter((state) => state !== undefined);
  const latest = new Map(
    known.flatMap((state) =>
      state.entries.map((entry): [string, WireBlock] => [`${state.reply}:${entry.index}`, entry.block]),
    ),
  );
  const callExtras = new Map(
    [...latest.values()]
      .filter((block) => block.type === "toolCall")
      .map((block) => [comparableCallId(String(block["id"])), block]),
  );
  const wholeReplies = parts.map(wholeReplyState).filter((state) => state !== undefined);
  const remaining = new Map(wholeReplies.map((state) => [state.reply, state.entries.map((entry) => entry.block)]));
  const placed = new Set<string>();
  const content: WireBlock[] = [];

  for (const [position, part] of parts.entries()) {
    const state = states[position];

    for (const { index } of state?.entries ?? []) {
      const key = `${state!.reply}:${index}`;
      const block = latest.get(key)!;

      if (!placed.has(key) && block.type !== "toolCall" && take(remaining.get(state!.reply), block)) {
        content.push(block);
      }

      placed.add(key);
    }

    if (part instanceof LanguageModelTextPart && part.value.length > 0) {
      content.push({ type: "text", text: part.value });
    } else if (part instanceof LanguageModelToolCallPart) {
      content.push(toolCall(part, callExtras.get(comparableCallId(part.callId))));
    }
  }

  return {
    turn: known.at(-1)?.turn ?? FOREIGN_TURN,
    content: content,
  };
}

/**
 * Takes a block out of those that OMP has kept of a reply. Returns whether it was there.
 * Without such a list, OMP has kept all of them.
 */
function take(remaining: WireBlock[] | undefined, block: WireBlock): boolean {
  const position = remaining?.findIndex((other) => isDeepStrictEqual(other, block)) ?? 0;

  if (position !== -1) {
    remaining?.splice(position, 1);
  }

  return position !== -1;
}

/**
 * Converts a tool call and adds the fields that were saved for it. The saved id wins,
 * because the Copilot harness may have changed it, see `comparableCallId`.
 */
function toolCall(part: LanguageModelToolCallPart, extras: WireBlock = { type: "toolCall" }): WireBlock {
  return {
    ...extras,
    type: "toolCall",
    id: extras["id"] ?? part.callId,
    name: part.name,
    arguments: isRecord(part.input) ? part.input : {},
  };
}

/**
 * Whether VS Code sent only a marker in place of the earlier conversation.
 *
 * The Agent Host does this when it believes that the provider stores the conversation.
 * OMP doesn't, so the model would answer without knowing anything that was said before.
 * Such a request has to be refused.
 */
export function lacksEarlierMessages(messages: readonly LanguageModelChatRequestMessage[]): boolean {
  const [first] = messages;

  if (first === undefined || first.role !== LanguageModelChatMessageRole.Assistant) {
    return false;
  }

  return first.content.length > 0 && first.content.every(isMarker);
}
