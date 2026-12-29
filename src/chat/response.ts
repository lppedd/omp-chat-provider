import type { LanguageModelResponsePart } from "vscode";
import type { AssistantMessage, StreamEvent, WireBlock } from "../gateway/protocol.ts";
import type { ReplayState } from "./replay.ts";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { LanguageModelDataPart, LanguageModelTextPart, LanguageModelToolCallPart } from "vscode";
import { GatewayError } from "../gateway/errors.ts";
import { finiteNumber, isRecord, nonEmptyString, withoutUndefined } from "../shared.ts";
import { thinkingPart } from "./host.ts";
import { isOpaque, markerPart, replayTurn, thinkingMetadata, toEntry } from "./replay.ts";

/**
 * Shown when the output limit was reached in the middle of a tool call. Without it, the
 * chat would just stop, as if the model were done.
 */
const CUT_CALL_NOTE =
  "_The model reached its output limit in the middle of a tool call, so the tool was not run. Ask it to go on in smaller steps._";

/**
 * Shown when the output limit was reached in the middle of the answer, which would
 * otherwise look finished.
 */
const CUT_TEXT_NOTE = "_The answer was cut off at the model's output limit. Ask it to go on._";

/**
 * A complete reply, or what was shown of one that the user has stopped.
 */
export interface FinishedReply {
  /**
   * The reply as it was shown: with a note if it was cut off, and without the tool calls
   * that are not run then.
   */
  readonly message: AssistantMessage;

  /**
   * What the marker carries.
   */
  readonly state: ReplayState;
}

/**
 * Turns the events of one reply into parts that VS Code shows and keeps.
 *
 * Text and thinking are passed on as they arrive, images when they are complete and tool
 * calls at the end. The reply's reasoning state is hidden in extra parts, so that it
 * comes back with the next request. `replay.ts` explains how.
 */
export class ResponseWriter {
  /**
   * A random id of this reply. See `ReplayState`.
   */
  private readonly reply = randomUUID().slice(0, 8);

  /**
   * What was already passed on of each text or thinking block.
   */
  private readonly shown = new Map<number, WireBlock>();

  private readonly reportedImages = new Set<number>();

  /**
   * The blocks whose state was already attached to a thinking part, as they were at that time.
   */
  private readonly carried = new Map<number, string>();

  /**
   * The latest message from OMP, but only with the blocks that were complete by then.
   */
  private completed: AssistantMessage | undefined;

  private result: FinishedReply | undefined;

  /**
   * `chat` is the name of the chat, which the marker keeps for the next requests, see
   * `localChatName`.
   *
   * `ownLimit` tells that the caller asked for an output limit of its own. An answer that
   * ends there is what it wanted.
   */
  constructor(
    private readonly report: (part: LanguageModelResponsePart) => void,
    private readonly chat: string | undefined,
    private readonly ownLimit: boolean,
  ) {}

  /**
   * The reply once it is complete, or `undefined` while it is still arriving.
   */
  get finished(): FinishedReply | undefined {
    return this.result;
  }

  /**
   * What was shown of a reply that the user has stopped, or `undefined` if there is no text,
   * because VS Code then has nothing of the reply in its history.
   *
   * Its thinking is as valid as before, as long as it is complete. OMP sends it back too
   * when the user stops a reply in its own terminal (source).
   * Tool calls were not passed on yet. Thinking after the last text is left out, because a
   * message must not end with it.
   */
  stopped(): FinishedReply | undefined {
    if (this.completed === undefined || this.result !== undefined) {
      return undefined;
    }

    const complete = this.completed.content;
    const last = this.shown.get(complete.length);
    const blocks = last?.type === "text" ? [...complete, last] : complete;
    const message = {
      ...this.completed,
      content: blocks.slice(0, blocks.findLastIndex(hasText) + 1).filter((block) => block.type !== "toolCall"),
    };
    return message.content.length > 0 ? { message: message, state: this.stateOf(message) } : undefined;
  }

  /**
   * Processes the next event. Throws if the finished reply contains nothing to show.
   */
  handle(event: StreamEvent): void {
    switch (event.type) {
      case "text_delta":
      case "thinking_delta":
        this.show(event.type === "text_delta" ? "text" : "thinking", event.contentIndex, event.delta);
        break;

      case "block":
        this.finishBlocks(event.message, event.contentIndex + (event.ended ? 1 : 0));
        break;

      case "done":
        this.finish(event.message);
        break;

      case "ignored":
        break;
    }
  }

  /**
   * Passes on new text or thinking, and remembers what was shown of the block.
   */
  private show(kind: "text" | "thinking", index: number, value: string): void {
    if (value.length === 0) {
      return;
    }

    this.shown.set(index, { type: kind, [kind]: this.shownText(index) + value });

    if (kind === "text") {
      this.report(new LanguageModelTextPart(value));
    } else {
      this.reportThinking(value, index);
    }
  }

  private shownText(index: number): string {
    const block = this.shown.get(index);
    return block === undefined ? "" : String(block[block.type]);
  }

  /**
   * Completes all blocks before position `end`.
   *
   * It goes through all of them each time, because some blocks have no events of their
   * own, such as redacted thinking. They only appear in the message that the other events carry.
   * The same goes for a provider that sends its whole reply at once.
   *
   * Tool calls are left for `finish`. A later block doesn't mean that the calls before it
   * are complete: in the Chat Completions API, the input of several calls can arrive
   * mixed, so OMP completes all of them only at the end.
   */
  private finishBlocks(message: AssistantMessage, end: number): void {
    this.completed = { ...message, content: message.content.slice(0, end) };

    for (const [index, block] of this.completed.content.entries()) {
      if (block.type === "toolCall") {
        continue;
      }

      if (block.type === "text" || block.type === "thinking") {
        this.show(block.type, index, String(block[block.type]).slice(this.shownText(index).length));
      }

      this.carry(message, block, index);

      if (block.type === "image" && !this.reportedImages.has(index)) {
        this.reportedImages.add(index);
        this.reportImage(block);
      }
    }
  }

  /**
   * Passes on all tool calls of the finished reply.
   */
  private reportCalls(message: AssistantMessage): void {
    for (const [index, block] of message.content.entries()) {
      if (block.type === "toolCall") {
        // The state comes first, because the Agent Host replays parts in this order.
        this.carry(message, block, index);
        this.report(
          new LanguageModelToolCallPart(
            String(block["id"]),
            String(block["name"]),
            isRecord(block["arguments"]) ? block["arguments"] : {},
          ),
        );
      }
    }
  }

  /**
   * Completes the reply, adds the marker and the token usage, and sets `finished`. If the
   * model wrote nothing that VS Code could show, this throws and gives the reason,
   * because VS Code would only show an empty answer.
   */
  private finish(reply: AssistantMessage): void {
    const note = isCutOff(reply) ? cutOffNote(reply, this.ownLimit) : undefined;
    const message = note === undefined ? reply : withNote(reply, note);
    // This needs the reply as it came, because `shown` and `carried` go by the positions
    // of its blocks. Without the tool calls, the blocks after them have others.
    this.finishBlocks(reply, reply.content.length);

    if (note !== undefined) {
      this.report(new LanguageModelTextPart(note));
    }

    this.reportCalls(message);

    if (!message.content.some((block) => block.type === "toolCall" || block.type === "image" || hasText(block))) {
      throw new GatewayError(emptyReplyReason(message));
    }

    const state = this.stateOf(message);
    this.report(markerPart(state));
    this.result = { message: message, state: state };
    const usage = usagePart(message["usage"]);

    if (usage !== undefined) {
      this.report(usage);
    }
  }

  /**
   * The state of the whole reply.
   */
  private stateOf(message: AssistantMessage): ReplayState {
    return withoutUndefined({
      reply: this.reply,
      chat: this.chat,
      turn: replayTurn(message),
      entries: message.content.filter((block) => block.type !== "image").map(toEntry),
    });
  }

  /**
   * Attaches the state of a block to an empty thinking part, for the Copilot harness.
   * This happens again if the block has changed since.
   */
  private carry(message: AssistantMessage, block: WireBlock, index: number): void {
    if (!isOpaque(block)) {
      return;
    }

    const entry = toEntry(block, index);
    const content = JSON.stringify(entry.block);

    if (this.carried.get(index) === content) {
      return;
    }

    this.carried.set(index, content);
    this.reportThinking(
      "",
      index,
      thinkingMetadata({
        reply: this.reply,
        turn: replayTurn(message),
        entries: [entry],
      }),
    );
  }

  /**
   * Passes on thinking, with an id for its block. The Agent Host only keeps ids that
   * start with `rs`, and joins neighboring parts with the same id.
   */
  private reportThinking(value: string, index: number, metadata?: Record<string, unknown>): void {
    const part = thinkingPart(value, `rs_omp_${this.reply}_${index}`, metadata);

    if (part !== undefined) {
      this.report(part);
    }
  }

  /**
   * Passes on an image that the model created.
   */
  private reportImage(block: WireBlock): void {
    const [data, mimeType] = [nonEmptyString(block["data"]), nonEmptyString(block["mimeType"])];

    if (data !== undefined && mimeType !== undefined) {
      this.report(LanguageModelDataPart.image(Buffer.from(data, "base64"), mimeType));
    }
  }
}

/**
 * Whether a reply ended at the output limit.
 */
function isCutOff(reply: AssistantMessage): boolean {
  return reply["stopReason"] === "length";
}

/**
 * Whether a block is text that isn't empty.
 */
function hasText(block: WireBlock): boolean {
  return block.type === "text" && block["text"] !== "";
}

/**
 * Says why a reply has nothing to show. The provider's own explanation comes first.
 */
function emptyReplyReason(reply: AssistantMessage): string {
  const details = reply["stopDetails"];
  const refusal = isRecord(details) ? nonEmptyString(details["explanation"]) : undefined;

  if (refusal !== undefined) {
    return refusal;
  }

  return isCutOff(reply)
    ? "The model reached its output limit before it wrote an answer. Try a lower thinking effort."
    : "The model returned an empty reply.";
}

/**
 * The note for a reply that was cut off at the output limit. Returns `undefined` if it
 * needs none, because the caller wanted it short or it has no text that could look finished.
 */
function cutOffNote(reply: AssistantMessage, ownLimit: boolean): string | undefined {
  if (reply.content.some((block) => block.type === "toolCall")) {
    return `\n\n${CUT_CALL_NOTE}`;
  }

  return reply.content.some(hasText) && !ownLimit ? `\n\n${CUT_TEXT_NOTE}` : undefined;
}

/**
 * Ends a cut-off reply with a note.
 *
 * If it has tool calls, the note takes their place. The input of the last one is
 * incomplete, and nothing tells for sure whether the others are whole. OMP doesn't run
 * any of them either.
 *
 * The note becomes part of the reply, so the model reads it too and can go on from there.
 * An error would not allow that, because the Local harness then drops the reply from the history.
 */
function withNote(reply: AssistantMessage, note: string): AssistantMessage {
  return {
    ...reply,
    content: [...reply.content.filter((block) => block.type !== "toolCall"), { type: "text", text: note }],
  };
}

/**
 * The token usage for VS Code's context indicator, in the format of OpenAI's API, which
 * both harnesses read. OMP counts cached input separately, while OpenAI includes it.
 */
function usagePart(usage: unknown): LanguageModelDataPart | undefined {
  if (!isRecord(usage)) {
    return undefined;
  }

  const count = (key: string): number => Math.max(0, finiteNumber(usage[key]) ?? 0);
  const prompt = count("input") + count("cacheRead") + count("cacheWrite");
  const completion = count("output");

  if (prompt + completion === 0) {
    return undefined;
  }

  return LanguageModelDataPart.json(
    {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      prompt_tokens_details: { cached_tokens: count("cacheRead") },
      completion_tokens_details: { reasoning_tokens: count("reasoningTokens") },
    },
    "usage",
  );
}
