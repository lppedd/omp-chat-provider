import type { LanguageModelChatRequestMessage } from "vscode";
import type { WireBlock, WireImage, WireMessage, WireText } from "../gateway/protocol.ts";
import type { ReplayState, ReplayTurn } from "./replay.ts";
import type { ReplyStore } from "./replyStore.ts";
import { Buffer } from "node:buffer";
import {
  LanguageModelChatMessageRole,
  LanguageModelDataPart,
  LanguageModelTextPart,
  LanguageModelToolCallPart,
  LanguageModelToolResultPart,
} from "vscode";
import { isRecord } from "../shared.ts";
import { isFailedResult, SYSTEM_ROLE } from "./host.ts";
import { isMarker, markerState, thinkingState } from "./replay.ts";
import { replyKey, visibleReplies } from "./replyStore.ts";

type Parts = LanguageModelChatRequestMessage["content"];

/**
 * Data parts that VS Code uses for its own bookkeeping. They aren't part of the conversation.
 */
const HOST_MIME_TYPES = new Set(["cache_control", "stateful_marker", "usage", "context_management"]);

/**
 * The origin given to a reply without a state. Another provider wrote it, so OMP must not
 * take it for a reply of the current model.
 */
const FOREIGN_TURN: ReplayTurn = {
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
 * States that were found on disk, by the message they belong to.
 */
export type RestoredStates = ReadonlyMap<LanguageModelChatRequestMessage, ReplayState>;

/**
 * Looks up the saved states of all replies, except those that arrive with a marker, which
 * already is the whole state.
 *
 * Only the Copilot harness drops the markers. In an open chat, it still sends the
 * reasoning, but not the signatures of text. In a chat that it has reopened, it sends
 * neither. If a message carries the reasoning of several replies, no saved state
 * describes it, so there is no lookup and `inPartOrder` uses what is there.
 */
export async function restoreStates(
  messages: readonly LanguageModelChatRequestMessage[],
  conversation: string,
  store: ReplyStore,
): Promise<RestoredStates> {
  const replies = messages.filter(({ role }) => role === LanguageModelChatMessageRole.Assistant);
  const visible = visibleReplies(replies.map(({ content }) => content.flatMap(visibleBlock)));
  const alike = new Map<string, LanguageModelChatRequestMessage[]>();

  for (const [index, message] of replies.entries()) {
    const key = replyKey(visible[index]!);
    alike.set(key, [...(alike.get(key) ?? []), message]);
  }

  const restored = await Promise.all(
    [...alike].map(async ([key, group]) => {
      const states = group.some(needsState) ? await store.find(conversation, key) : [];
      return matchStates(group, states);
    }),
  );
  return new Map(restored.flat());
}

/**
 * The ids of all replies whose reasoning a message carries.
 */
function replyIds(message: LanguageModelChatRequestMessage): ReadonlySet<string> {
  return new Set(message.content.flatMap((part) => thinkingState(part)?.reply ?? []));
}

/**
 * Whether a message lacks a state that describes all of it, and one from disk could help.
 */
function needsState(message: LanguageModelChatRequestMessage): boolean {
  return replyIds(message).size <= 1 && !message.content.some((part) => markerState(part) !== undefined);
}

/**
 * Finds out which saved state belongs to which message, for messages that look the same.
 *
 * While a chat is open, a message carries the id of its reply with its reasoning, so the
 * right state is certain. The messages without an id get the remaining states in order,
 * because states are saved in the order of the chat.
 *
 * If there are more or fewer states than messages, those without an id get none. This
 * happens when a reply was not saved, because another provider wrote it or the disk was
 * full, or when a request was repeated. Wrong reasoning would be worse than none.
 */
function matchStates(
  messages: readonly LanguageModelChatRequestMessage[],
  states: ReadonlyArray<ReplayState | undefined>,
): Array<[LanguageModelChatRequestMessage, ReplayState]> {
  const carried = new Set(messages.flatMap((message) => [...replyIds(message)]));
  const unnamed = messages.filter((message) => replyIds(message).size === 0);
  const remaining = states.filter((state) => state === undefined || !carried.has(state.reply));
  const matches: Array<[LanguageModelChatRequestMessage, ReplayState]> = [];

  for (const message of messages.filter(needsState)) {
    const [id] = replyIds(message);
    const inOrder = unnamed.length === remaining.length ? remaining[unnamed.indexOf(message)] : undefined;
    const state = id === undefined ? inOrder : states.find((candidate) => candidate?.reply === id);

    if (state !== undefined) {
      matches.push([message, state]);
    }
  }

  return matches;
}

/**
 * Converts VS Code's chat history into OMP's messages.
 *
 * VS Code has three roles: system, user and assistant. System messages at the start become
 * the system prompt. Later ones become `developer` messages, so that they keep their place.
 * A user message can contain tool results, which OMP wants as messages of their own.
 */
export function convertMessages(
  messages: readonly LanguageModelChatRequestMessage[],
  restored: RestoredStates = new Map(),
): { systemPrompt: string[]; messages: WireMessage[] } {
  const systemPrompt: string[] = [];
  const converted: WireMessage[] = [];
  const toolNames = new Map<string, string>();

  for (const message of messages) {
    if (message.role === LanguageModelChatMessageRole.Assistant) {
      for (const part of message.content) {
        if (part instanceof LanguageModelToolCallPart) {
          toolNames.set(part.callId, part.name);
        }
      }

      const assistant = convertAssistant(message.content, restored.get(message));

      if (assistant !== undefined) {
        converted.push(assistant);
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
      converted.push(...convertUser(message.content, toolNames));
    }
  }

  return { systemPrompt: systemPrompt, messages: converted };
}

/**
 * Splits a user message into tool results and the rest. The results come first, because
 * providers expect them right after the tool calls they answer.
 */
function convertUser(parts: Parts, toolNames: ReadonlyMap<string, string>): WireMessage[] {
  const messages: WireMessage[] = [];

  for (const part of parts) {
    if (part instanceof LanguageModelToolResultPart) {
      const content = convertContent(part.content);
      messages.push({
        role: "toolResult",
        toolCallId: part.callId,
        toolName: toolNames.get(part.callId) ?? "unknown",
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
 * Converts an attachment. Images and text are passed on. For anything else, the model
 * gets a note that something was left out.
 */
function convertData(part: LanguageModelDataPart): Array<WireText | WireImage> {
  if (HOST_MIME_TYPES.has(part.mimeType) || part.data.length === 0) {
    return [];
  }

  // Providers check the bytes and reject an image whose declared type is wrong.
  const image = imageType(part.data) ?? (part.mimeType.startsWith("image/") ? part.mimeType : undefined);

  if (image !== undefined) {
    return [
      {
        type: "image",
        data: Buffer.from(part.data).toString("base64"),
        mimeType: image,
      },
    ];
  }

  const textual = /^text\/|[/+]json$|[/+]xml$/.test(part.mimeType);
  return [
    {
      type: "text",
      text: textual
        ? new TextDecoder().decode(part.data)
        : `[${part.mimeType} attachment omitted: OMP accepts only text and images here]`,
    },
  ];
}

/**
 * Recognizes an image by its first bytes. Providers check them and reject an image whose
 * declared type is wrong.
 */
function imageType(data: Uint8Array): string | undefined {
  const head = Buffer.from(data.subarray(0, 12)).toString("latin1");

  if (head.startsWith("\x89PNG\r\n\x1A\n")) {
    return "image/png";
  }

  if (head.startsWith("\xFF\xD8\xFF")) {
    return "image/jpeg";
  }

  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) {
    return "image/gif";
  }

  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") {
    return "image/webp";
  }

  return undefined;
}

/**
 * Rebuilds a reply of the model, including its reasoning.
 *
 * If there is a marker, or a state from disk, it describes the whole reply. Without one,
 * the parts are used in the order they arrive in. See `replay.ts` for why there are two
 * ways. Returns `undefined` if nothing is left of the reply.
 */
function convertAssistant(parts: Parts, restored: ReplayState | undefined): WireMessage | undefined {
  const marker = parts.map(markerState).find((state) => state !== undefined) ?? restored;
  const { turn, content } =
    marker === undefined
      ? inPartOrder(parts)
      : {
          turn: marker.turn,
          content: inMarkerOrder(
            parts,
            marker.entries.map((entry) => entry.block),
          ),
        };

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
 * The block for a text or tool call, and nothing for other parts.
 */
function visibleBlock(part: unknown): WireBlock[] {
  if (part instanceof LanguageModelTextPart && part.value.length > 0) {
    return [{ type: "text", text: part.value }];
  }

  return part instanceof LanguageModelToolCallPart ? [toolCall(part)] : [];
}

/**
 * All text of a message in one piece.
 */
function textOf(parts: Parts): string {
  return parts
    .filter((part) => part instanceof LanguageModelTextPart)
    .map((part) => part.value)
    .join("");
}

/**
 * Rebuilds a reply from a state that describes all its blocks.
 *
 * The state knows the order of the blocks and holds the reasoning, while the message
 * holds the text and the tool calls. The text arrives in one piece and is cut again at
 * the saved lengths. If its total length has changed, VS Code has edited it and the cuts
 * would be wrong, so it stays in one piece. Tool calls that the state doesn't know are
 * added at the end.
 */
function inMarkerOrder(parts: Parts, blocks: readonly WireBlock[]): WireBlock[] {
  const text = textOf(parts);
  const calls = new Map(
    parts.filter((part) => part instanceof LanguageModelToolCallPart).map((part) => [part.callId, part]),
  );
  const lengths = blocks.filter((block) => block.type === "text").map((block) => Number(block["length"]));
  // If the host changed the text, the split points are meaningless and it stays in one piece.
  const intact = lengths.reduce((total, length) => total + length, 0) === text.length;
  const content: WireBlock[] = [];
  let offset = 0;

  for (const block of blocks) {
    if (block.type === "text") {
      const { length, ...rest } = block;
      const value = text.slice(offset, intact ? offset + Number(length) : undefined);
      offset += value.length;

      if (value.length > 0) {
        content.push(intact ? { ...rest, text: value } : { type: "text", text: value });
      }
    } else if (block.type === "toolCall") {
      const call = calls.get(String(block["id"]));

      if (call !== undefined) {
        content.push(toolCall(call, block));
      }

      calls.delete(String(block["id"]));
    } else {
      content.push(block);
    }
  }

  if (offset < text.length) {
    content.push({ type: "text", text: text.slice(offset) });
  }

  return [...content, ...[...calls.values()].map((call) => toolCall(call))];
}

/**
 * Rebuilds a reply from the thinking parts of the Copilot harness.
 *
 * There, the parts keep their order, and each block that must be preserved is attached to
 * a thinking part at its place. The same block can arrive twice if it grew while the
 * reply was streamed. Its last version is used, at the place of the first.
 *
 * A state can also belong to a tool call, such as Gemini's signature. It is then merged
 * into that call instead of becoming a block of its own.
 */
function inPartOrder(parts: Parts): { turn: ReplayTurn; content: WireBlock[] } {
  const states = parts.map(thinkingState);
  const known = states.filter((state) => state !== undefined);
  const latest = new Map(
    known.flatMap(({ reply, entries }) =>
      entries.map(({ index, block }): [string, WireBlock] => [`${reply}:${index}`, block]),
    ),
  );
  const callExtras = new Map(
    [...latest.values()].filter((block) => block.type === "toolCall").map((block) => [String(block["id"]), block]),
  );
  const placed = new Set<string>();
  const content: WireBlock[] = [];

  for (const [position, part] of parts.entries()) {
    for (const { index } of states[position]?.entries ?? []) {
      const key = `${states[position]!.reply}:${index}`;
      const block = latest.get(key)!;

      if (!placed.has(key) && block.type !== "toolCall") {
        content.push(block);
      }

      placed.add(key);
    }

    if (part instanceof LanguageModelTextPart && part.value.length > 0) {
      content.push({ type: "text", text: part.value });
    } else if (part instanceof LanguageModelToolCallPart) {
      content.push(toolCall(part, callExtras.get(part.callId)));
    }
  }

  return {
    turn: known.at(-1)?.turn ?? FOREIGN_TURN,
    content: content,
  };
}

/**
 * Converts a tool call and adds the fields that were saved for it.
 */
function toolCall(part: LanguageModelToolCallPart, extras: WireBlock = { type: "toolCall" }): WireBlock {
  return {
    ...extras,
    type: "toolCall",
    id: part.callId,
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
