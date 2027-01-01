/**
 * Carries OMP's reasoning state through VS Code's chat history and back.
 *
 * Claude's thinking signatures, encrypted reasoning and similar data must return to the
 * provider unchanged, but VS Code keeps only text and tool calls. The state therefore
 * travels in two carriers, an idea from the extension Universal Chat Provider:
 *
 * - The Local harness keeps one `stateful_marker` data part per reply, but reorders
 *   thinking and text. The marker holds the layout of the whole reply.
 *   It leaves markers out in Ask mode, around a summary and for replies that were stopped.
 * - The Copilot harness (Agent Host) drops markers, but keeps the order of parts and the
 *   `encrypted_content` of thinking parts. Each opaque block is attached to a thinking part.
 *   If OMP has discarded or moved blocks, the state of the whole reply follows in another one.
 *   It loses those too when it reopens a session.
 *
 * What both harnesses lose is saved on disk as well, see `replyStore.ts`.
 */
import type { AssistantMessage, WireBlock } from "../gateway/protocol.ts";
import { Buffer } from "node:buffer";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { LanguageModelDataPart } from "vscode";
import { isRecord } from "../shared.ts";
import { isThinkingPart } from "./host.ts";

/**
 * The MIME type of the data part that the Local harness keeps with a reply. Copilot Chat
 * uses it for its own models too.
 */
export const STATEFUL_MARKER = "stateful_marker";

/**
 * The text before the marker's payload. Copilot Chat replaces it with a prefix of its own.
 *
 * It must never be a model id. The Agent Host would then take the marker for a
 * `previous_response_id`, meaning that the provider already has the conversation, and
 * would leave out the earlier messages.
 */
const MARKER_PREFIX = "omp-chat-provider";

/**
 * Marks our own data, and the version of its format. Anything else in the same place is ignored.
 */
export const PAYLOAD_PREFIX = "omp1.";

/**
 * Comes before the payload in a thinking part that has the state of the whole reply, and not
 * that of one block.
 */
const WHOLE_REPLY_PREFIX = "reply:";

/**
 * The largest state that is unpacked. It protects against compressed data that would fill
 * the memory.
 */
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;

/**
 * The fields that say where a reply came from. They go back to OMP, which uses them to
 * decide whether the reasoning can be sent to the model again.
 *
 * For example, Claude's signatures only work with the provider and the account
 * (`credentialId`) that created them. The two `…Controls` record which tools a request had,
 * the first for Claude and the second for GPT-5.4 and newer. With them, OMP can add tools
 * in the middle of a chat without making the provider's prompt cache useless.
 */
const TURN_FIELDS = [
  "api",
  "provider",
  "model",
  "upstreamModel",
  "credentialId",
  "responseId",
  "requestControls",
  "responsesToolControls",
  "timestamp",
] as const;

/**
 * Where a reply came from, taken from the message that OMP sent.
 */
export type ReplayTurn = Pick<AssistantMessage, "api" | "provider" | "model"> & Record<string, unknown>;

/**
 * One block of a reply, without the text or tool input that VS Code's history already contains.
 */
export interface ReplayEntry {
  /**
   * The position of the block in the reply. In a thinking part, it tells whether two
   * entries are the same block, see `inPartOrder`. In a marker, only the order of the
   * entries counts.
   */
  readonly index: number;

  /**
   * The block as `toEntry` has reduced it. A block of text has a `length` instead of its
   * `text`, and a tool call has neither `name` nor `arguments`.
   * If OMP has put the texts of the reply in another order than VS Code shows them, each has
   * a `start` too, see `ResponseWriter.movedTexts`.
   */
  readonly block: WireBlock;
}

/**
 * Everything about a reply that VS Code's history would lose. Together with the visible
 * history, it is enough to rebuild the message that OMP sent.
 */
export interface ReplayState {
  /**
   * A random id of the reply. It tells replies apart that VS Code has merged into one message.
   */
  readonly reply: string;

  /**
   * The name of the chat in the Local harness, see `localChatName`.
   */
  readonly chat?: string;

  /**
   * Where the reply came from. OMP only passes the reasoning on if this fits the next request.
   */
  readonly turn: ReplayTurn;

  /**
   * In a marker and on disk, all blocks of the reply in their order, except images. If the
   * user stopped the reply, only those up to its last text.
   * In a thinking part, only the block that is attached to it.
   */
  readonly entries: ReplayEntry[];

  /**
   * The length of the text at the start of the reply that OMP has discarded, but that VS
   * Code still shows. `entries` doesn't have it. Missing if there is none.
   */
  readonly discarded?: number;

  /**
   * Whether OMP has discarded all of the text, and the user stopped the reply before the
   * new answer had any. `fit` then prefers another reply that looks the same.
   */
  readonly abandoned?: true;

  /**
   * Only on disk: short hashes of the messages up to this reply, which is the last one. They
   * tell replies apart that look the same, such as two that say "Done.". Copilot starts what
   * the user writes with the time, to the millisecond, and keeps it when it reopens a chat
   * (live, VS Code 1.151.1). So the same text has another hash when it is sent again.
   */
  readonly trail?: readonly string[];
}

/**
 * Picks the origin of a reply out of OMP's message.
 */
export function replayTurn(message: AssistantMessage): ReplayTurn {
  return Object.fromEntries(
    TURN_FIELDS.flatMap((field) => (message[field] === undefined ? [] : [[field, message[field]]])),
  ) as ReplayTurn;
}

/**
 * Reduces a block to what must be saved. Text is replaced by its `length`, so that it can
 * be cut again where the model started a new block. The name and input of a tool call are
 * left out, but unknown fields are kept, because they can be signatures. All other blocks
 * are kept whole.
 */
export function toEntry(block: WireBlock, index: number): ReplayEntry {
  if (block.type === "text") {
    const { text, ...rest } = block;
    return {
      index: index,
      block: { ...rest, length: (text as string).length },
    };
  }

  if (block.type === "toolCall") {
    // `partialArgs` and `streamIndex` are only here because of a bug in OMP, last seen in
    // 19.8.14. Its Chat Completions provider deletes them when a call is complete, but
    // `wrapLeakedThinkingStream` has copied them by then, and we get the copy.
    // `partialArgs` is the whole input again.
    // Once no supported OMP has this bug, they don't have to be named here anymore.
    const { name: _name, arguments: _arguments, partialArgs: _partialArgs, streamIndex: _streamIndex, ...rest } = block;
    return { index: index, block: rest };
  }

  return { index: index, block: block };
}

/**
 * Whether a block holds something that VS Code's history would lose: thinking, or a tool
 * call with extra fields such as Gemini's signature.
 */
export function isOpaque(block: WireBlock): boolean {
  if (block.type === "text" || block.type === "image") {
    return false;
  }

  if (block.type === "toolCall") {
    // More than its type and id.
    return Object.keys(toEntry(block, 0).block).length > 2;
  }

  return true;
}

/**
 * The id of a tool call in a form that can be compared with the one in VS Code's history.
 *
 * When the Agent Host reopens a session, the Copilot runtime replaces special characters in
 * the ids by `_`, as seen with VS Code 1.151.1. OMP's ids for OpenAI's models have one,
 * because they consist of OpenAI's two ids of the call, such as `call_1|fc_1`.
 */
export function comparableCallId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Packs a state into text that survives VS Code's history: compressed JSON in base64url.
 */
export function encodeState(state: ReplayState): string {
  return PAYLOAD_PREFIX + deflateRawSync(JSON.stringify(state)).toString("base64url");
}

/**
 * Unpacks a state. Returns `undefined` for anything that isn't one, because other
 * extensions put their own data in the same places.
 */
export function decodeState(payload: unknown): ReplayState | undefined {
  if (typeof payload !== "string" || !payload.startsWith(PAYLOAD_PREFIX)) {
    return undefined;
  }

  try {
    const bytes = inflateRawSync(Buffer.from(payload.slice(PAYLOAD_PREFIX.length), "base64url"), {
      maxOutputLength: MAX_PAYLOAD_BYTES,
    });
    const state: unknown = JSON.parse(bytes.toString());
    return isReplayState(state) ? state : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether unpacked data really has the shape of a state.
 */
function isReplayState(value: unknown): value is ReplayState {
  return (
    isRecord(value) &&
    typeof value["reply"] === "string" &&
    ["string", "undefined"].includes(typeof value["chat"]) &&
    ["number", "undefined"].includes(typeof value["discarded"]) &&
    (value["trail"] === undefined ||
      (Array.isArray(value["trail"]) && value["trail"].every((item) => typeof item === "string"))) &&
    isRecord(value["turn"]) &&
    typeof value["turn"]["api"] === "string" &&
    typeof value["turn"]["provider"] === "string" &&
    typeof value["turn"]["model"] === "string" &&
    Array.isArray(value["entries"]) &&
    value["entries"].every(
      (entry) =>
        isRecord(entry) &&
        Number.isInteger(entry["index"]) &&
        isRecord(entry["block"]) &&
        typeof entry["block"]["type"] === "string",
    )
  );
}

/**
 * The carrier for the Local harness: a data part that holds the state of the whole reply.
 */
export function markerPart(state: ReplayState): LanguageModelDataPart {
  return LanguageModelDataPart.text(`${MARKER_PREFIX}\\${encodeState(state)}`, STATEFUL_MARKER);
}

/**
 * The carrier for the Copilot harness: metadata of a thinking part. The Agent Host only
 * keeps the field `encrypted_content`.
 */
export function thinkingMetadata(state: ReplayState): { encrypted_content: string } {
  return { encrypted_content: encodeState(state) };
}

/**
 * The same for the state of a whole reply, which replaces those of its blocks, see
 * `ResponseWriter.reportRearranged`.
 * Version 0.8.1 and older don't know the prefix, and then use the states of the blocks.
 */
export function wholeReplyMetadata(state: ReplayState): { encrypted_content: string } {
  return { encrypted_content: WHOLE_REPLY_PREFIX + encodeState(state) };
}

/**
 * Whether a part is such a data part, no matter whose.
 */
export function isMarker(part: unknown): part is LanguageModelDataPart {
  return part instanceof LanguageModelDataPart && part.mimeType === STATEFUL_MARKER;
}

/**
 * The state in a marker, or `undefined` if the part isn't one of ours. The prefix before
 * the backslash is skipped, because Copilot Chat changes it.
 */
export function markerState(part: unknown): ReplayState | undefined {
  if (!isMarker(part)) {
    return undefined;
  }

  const text = new TextDecoder().decode(part.data);
  return decodeState(text.slice(text.indexOf("\\") + 1));
}

/**
 * The state attached to a thinking part, or `undefined` if there is none.
 */
export function thinkingState(part: unknown): ReplayState | undefined {
  return isThinkingPart(part) ? decodeState(part.metadata?.["encrypted_content"]) : undefined;
}

/**
 * The state of the whole reply that `wholeReplyMetadata` has added to one of its parts, or
 * `undefined` if there is none.
 */
export function wholeReplyState(parts: readonly unknown[]): ReplayState | undefined {
  for (const part of parts) {
    const payload = isThinkingPart(part) ? part.metadata?.["encrypted_content"] : undefined;

    if (typeof payload === "string" && payload.startsWith(WHOLE_REPLY_PREFIX)) {
      const state = decodeState(payload.slice(WHOLE_REPLY_PREFIX.length));
      // Copilot can merge several replies into one message. Then this is only one of them.
      const isOnly = parts.every((other) => [undefined, state?.reply].includes(thinkingState(other)?.reply));
      return isOnly ? state : undefined;
    }
  }

  return undefined;
}
