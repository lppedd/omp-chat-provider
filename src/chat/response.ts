import type { LanguageModelResponsePart } from "vscode";
import type { AssistantMessage, StreamEvent, WireBlock } from "../gateway/protocol.ts";
import type { Harness } from "./host.ts";
import type { ReplayEntry, ReplayState, ReplayTurn } from "./replay.ts";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { LanguageModelDataPart, LanguageModelTextPart, LanguageModelToolCallPart } from "vscode";
import { GatewayError } from "../gateway/errors.ts";
import { finiteNumber, isRecord, nonEmptyString, withoutUndefined } from "../shared.ts";
import { noteCallStatus } from "./codexHistory.ts";
import { isThinkingPart, thinkingPart } from "./host.ts";
import { DISCARDED, isOpaque, markerPart, replayTurn, thinkingMetadata, toEntry } from "./replay.ts";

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
  private readonly shown = new Map<number, string>();

  /**
   * The place and data of each image that was passed on.
   */
  private readonly reportedImages = new Set<string>();

  /**
   * The length of all text that was passed on, also of what OMP has discarded since.
   */
  private textLength = 0;

  /**
   * How much of that text OMP has discarded, see `forgetDiscarded`.
   */
  private discarded = 0;

  /**
   * The last state that had a text.
   * It is needed if OMP discards that text, and the user stops the reply before the new
   * answer has any, because VS Code then has only the discarded one.
   */
  private discardedState: ReplayState | undefined;

  /**
   * Whether the last part was thinking that isn't empty, see `carry`.
   */
  private endsWithThinking = false;

  /**
   * The blocks so far, as the state needs them: text as soon as it starts, others once they
   * are complete, and no images.
   */
  private readonly entries = new Map<number, ReplayEntry>();

  /**
   * How often the block at a place was forgotten, see `forget` and `reportThinking`.
   */
  private readonly forgotten = new Map<number, number>();

  /**
   * The places of forgotten blocks whose state was already passed on, and has not been
   * replaced by that of another block. See `carry`.
   */
  private readonly obsoleteStates = new Set<number>();

  /**
   * Where the reply comes from. OMP says it before the first text.
   */
  private turn: ReplayTurn | undefined;

  private result: AssistantMessage | undefined;

  /**
   * `chat` is the name of the chat, which the marker keeps for the next requests, see
   * `localChatName`.
   *
   * `ownLimit` tells that the caller asked for an output limit of its own. An answer that
   * ends there is what it wanted.
   *
   * `harness` is where the reply is shown, because the two group thinking in different ways.
   */
  constructor(
    private readonly send: (part: LanguageModelResponsePart) => void,
    private readonly chat: string | undefined,
    private readonly ownLimit: boolean,
    private readonly harness: Harness | undefined,
  ) {}

  /**
   * The reply once it is complete, or `undefined` while it is still arriving. It is as it
   * was shown: with a note if it was cut off, and without the tool calls that are not run then.
   */
  get finished(): AssistantMessage | undefined {
    return this.result;
  }

  /**
   * What the marker carries. While the reply is still arriving, it is what must be saved if
   * the user stops it now, or `undefined` if it has no text, because VS Code then has nothing
   * of the reply in its history.
   * If OMP has started the reply over, but the new answer has no text yet, it is still
   * the state of the discarded text.
   *
   * The thinking of a stopped reply is as valid as before, as long as it is complete. OMP
   * sends it back too when the user stops a reply in its own terminal (source).
   * Thinking after the last text is left out, because a message must not end with it.
   * Blank text doesn't count, because OMP leaves it out for Claude (source).
   */
  get state(): ReplayState | undefined {
    let entries = [...this.entries.values()].sort((a, b) => a.index - b.index);

    if (this.result === undefined) {
      const isShownText = (entry: ReplayEntry): boolean =>
        entry.block.type === "text" && this.shownText(entry.index).trim() !== "";
      entries = entries.slice(0, entries.findLastIndex(isShownText) + 1);

      if (entries.length === 0) {
        return this.discardedState && this.abandonedState(this.discardedState);
      }
    }

    return withoutUndefined({
      reply: this.reply,
      chat: this.chat,
      turn: this.turn!,
      entries: entries,
      discarded: this.discarded === 0 ? undefined : this.discarded,
    });
  }

  /**
   * What `state` becomes if OMP has discarded its text and the new answer has none yet.
   *
   * If the new answer has begun with blank text, this is added to the last text.
   * VS Code has both in one piece, and `inStateOrder` only cuts it if all lengths add up.
   */
  private abandonedState(state: ReplayState): ReplayState {
    const last = state.entries.at(-1)!;
    const lengths = state.entries.slice(0, -1).map((entry) => Number(entry.block["length"] ?? 0));
    const start = lengths.reduce((total, length) => total + length, state.discarded ?? 0);
    const length = this.textLength - start;
    const extended = { ...last, block: { ...last.block, length: length } };
    return {
      ...state,
      entries: state.entries.with(-1, extended),
      abandoned: true,
    };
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
        this.forgetDiscarded(event.message, event.ended ? undefined : event.contentIndex);
        this.finishBlocks(event.message, event.contentIndex + (event.ended ? 1 : 0));
        break;

      case "done":
        this.finish(noteCallStatus(event.message));
        break;

      case "ignored":
        break;
    }
  }

  /**
   * Passes on a part. All parts of the reply go through here.
   */
  private report(part: LanguageModelResponsePart): void {
    // An empty list doesn't end the thinking before it, see `carry`.
    if (!isThinkingPart(part) || !Array.isArray(part.value)) {
      this.endsWithThinking = isThinkingPart(part) && part.value !== "";
    }

    this.send(part);
  }

  /**
   * Passes on new text or thinking, and remembers what was shown of the block.
   */
  private show(kind: "text" | "thinking", index: number, value: string): void {
    if (value.length === 0) {
      return;
    }

    const text = this.shownText(index) + value;
    this.shown.set(index, text);

    if (kind === "text") {
      this.textLength += value.length;
      const started = this.entries.get(index)?.block;
      this.entries.set(index, toEntry({ ...started, type: kind, text: text }, index));
      this.report(new LanguageModelTextPart(value));
    } else if (this.endsWithThinking || value.trim() !== "") {
      // Without thinking right before them, VS Code would show line breaks as an empty group
      // (live, VS Code 1.151.1). OMP adds two when it learns that a part of the thinking is
      // complete, and that can be after the answer.
      this.reportThinking(value, index);
    }
  }

  private shownText(index: number): string {
    return this.shown.get(index) ?? "";
  }

  /**
   * Completes all blocks before position `end`.
   * The one at `end`, if there is one, has only started. If it is text, OpenAI's id and phase
   * of it are already there. If it is a tool call, the thinking before it is over.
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
    this.turn = replayTurn(message);

    for (const [index, block] of message.content.slice(0, end).entries()) {
      if (block.type === "text" || block.type === "thinking") {
        this.show(block.type, index, String(block[block.type]).slice(this.shownText(index).length));
      }

      if (block.type === "image") {
        this.reportImage(block, index);
      } else if (block.type !== "toolCall") {
        this.carry(block, index);
      }
    }

    const started = message.content[end];

    if (started?.type === "text") {
      this.entries.set(end, toEntry({ ...started, text: this.shownText(end) }, end));
    } else if (started?.type === "toolCall" && this.harness === "Local" && this.endsWithThinking) {
      // The tool call itself is only passed on at the end, and its input can take long.
      // Until then, VS Code would show the thinking as still going on. An empty part ends it
      // (live, VS Code 1.151.1).
      this.reportThinking("", end);
    }
  }

  /**
   * Forgets the blocks that OMP has discarded, although their text was already passed on:
   *
   * - It asks the model again within the same reply, for example if the model repeats
   *   itself, or if the connection to ChatGPT breaks.
   * - What it took for text turns out to be thinking.
   *
   * The new blocks take the places of the old ones (all live, OMP 19.8.14).
   * So if a block starts, the old one at its place and all after it are discarded.
   * At other events, only a block whose place now has one of another type is discarded.
   * The others can still be the same.
   * `started` is the place of the block that starts with this event, if one does.
   *
   * VS Code can't take back the text, so its length is noted.
   * `inStateOrder` then leaves it out of later requests, as OMP does in its own history.
   */
  private forgetDiscarded(message: AssistantMessage, started: number = Infinity): void {
    this.discardedState = this.state;

    for (const index of [...this.entries.keys(), ...this.shown.keys()]) {
      const type = this.entries.get(index)?.block.type;

      if (index >= started || (type !== undefined && type !== message.content[index]?.type)) {
        this.forget(index);
      }
    }

    // The length only tells which text was discarded if all text before that was too.
    // If a text is kept, nothing is noted. The lengths then don't add up, and
    // `inStateOrder` sends all of the text. We know of no case in which OMP does this.
    if (![...this.entries.values()].some((entry) => entry.block.type === "text")) {
      this.discarded = this.textLength;
    }
  }

  /**
   * Forgets the block at a place, because OMP has discarded it or moved it to another one.
   */
  private forget(index: number): void {
    const entry = this.entries.get(index);

    if (entry !== undefined && isOpaque(entry.block)) {
      this.obsoleteStates.add(index);
    }

    this.entries.delete(index);
    this.shown.delete(index);
    this.forgotten.set(index, (this.forgotten.get(index) ?? 0) + 1);
  }

  /**
   * Follows the blocks that OMP has moved in the finished reply, so that they are not taken
   * for new ones and shown again.
   *
   * OMP leaves out thinking without a text until it is complete. If the answer has
   * started by then, the thinking first comes after it, and only the finished reply has it
   * at its real place, before the answer (live, OMP 19.9.1).
   *
   * Each block is looked up by itself, so one that has changed doesn't make the others
   * appear again. If a block isn't found, it keeps its place, and `forgetDiscarded` finds
   * out whether OMP has discarded it. It is only forgotten here if another block has its
   * place now.
   *
   * The state of a moved block is passed on again, for its new place. Without the saved
   * copy, the thinking then goes back in the right order.
   */
  private followMoves(message: AssistantMessage): void {
    const places = new Map<number, number>();
    const taken = new Set<number>();
    const known = [...new Set([...this.entries.keys(), ...this.shown.keys()])].sort((a, b) => a - b);

    // Blocks that are exactly the same come first. Otherwise, one that OMP has discarded
    // could take the place of another block with the same text.
    for (const exact of [true, false]) {
      for (const index of known.filter((candidate) => !places.has(candidate))) {
        const place = message.content.findIndex((block, at) => !taken.has(at) && this.isSameBlock(block, index, exact));

        if (place !== -1) {
          places.set(index, place);
          taken.add(place);
        }
      }
    }

    const moved = known
      .filter((index) => places.get(index) !== index && (places.has(index) || taken.has(index)))
      .map((index) => ({
        from: index,
        to: places.get(index),
        text: this.shown.get(index),
        block: this.entries.get(index)?.block,
      }));

    // All are forgotten first, because one can have the old place of another.
    moved.forEach((move) => this.forget(move.from));

    for (const { to, text, block } of moved) {
      if (to !== undefined && text !== undefined) {
        this.shown.set(to, text);
      }

      // Without an entry, `carry` takes the block for a new one and passes on its state.
      if (to !== undefined && block !== undefined && !isOpaque(block)) {
        this.entries.set(to, { index: to, block: block });
      }
    }
  }

  /**
   * Whether `block` is the one that was at `index` before the reply was finished.
   *
   * If `exact` is false, only the texts are compared, because the signature of thinking can
   * change, or arrive only with the finished reply.
   */
  private isSameBlock(block: WireBlock, index: number, exact: boolean): boolean {
    const entry = this.entries.get(index);
    const text = this.shown.get(index);

    if (exact) {
      // The entry of a text only has its length.
      return isDeepStrictEqual(toEntry(block, index), entry) && (block.type !== "text" || block["text"] === text);
    }

    // Text has an entry as soon as it is shown, thinking only once it is complete.
    const type = entry?.block.type ?? "thinking";
    // The line breaks that OMP adds to thinking can be in `shown` twice.
    // The gateway writes an event only when it sends it, so the message in the event can be
    // newer than the event itself. `finishBlocks` then shows the line breaks from the
    // message, and `show` does it again when their own event arrives.
    return text !== undefined && block.type === type && String(block[type]).trimEnd() === text.trimEnd();
  }

  /**
   * Passes on all tool calls of the finished reply.
   */
  private reportCalls(message: AssistantMessage): void {
    for (const [index, block] of message.content.entries()) {
      if (block.type === "toolCall") {
        // The state comes first, because the Agent Host replays parts in this order.
        this.carry(block, index);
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
    // This needs the reply as it came, because `shown` and `entries` go by the positions
    // of its blocks. Without the tool calls, the blocks after them have others.
    this.followMoves(reply);
    this.forgetDiscarded(reply);
    this.finishBlocks(reply, reply.content.length);

    if (note !== undefined) {
      this.show("text", reply.content.length, note);
    }

    this.reportCalls(message);

    if (!message.content.some((block) => block.type === "toolCall" || block.type === "image" || hasText(block))) {
      throw new GatewayError(emptyReplyReason(message));
    }

    this.result = message;
    this.report(markerPart(this.state!));
    const usage = usagePart(message["usage"]);

    if (usage !== undefined) {
      this.report(usage);
    }
  }

  /**
   * Remembers the state of a complete block. If VS Code would lose it, it is also attached to
   * a thinking part without text, mainly for the Copilot harness. This happens again if the
   * block has changed since.
   */
  private carry(block: WireBlock, index: number): void {
    const entry = toEntry(block, index);
    const isNew = !isDeepStrictEqual(this.entries.get(index), entry);
    this.entries.set(index, entry);

    if (isNew && isOpaque(block)) {
      // In Local chats, VS Code shows the thinking after an empty part as a new group (live,
      // VS Code 1.151.1), so each block would be a group of its own.
      // With a blank line instead, blocks that follow each other are one group, as in Copilot
      // chats, and the heading of the next block starts on a new line.
      // If there is no thinking before it, the blank line would appear as an empty group.
      const value = this.harness === "Local" && this.endsWithThinking ? "\n\n" : "";
      // In Copilot chats, even an empty text appears as an empty group if the reply already had
      // other thinking or another state. An empty list doesn't (live, VS Code 1.151.1).
      const text = this.harness === "Copilot" ? [] : value;
      // VS Code can't take back the states of forgotten blocks, and without the saved copy,
      // `inPartOrder` would send these blocks to the model.
      // The state of this block replaces an earlier one for the same place. For the other
      // places, it says that their blocks are gone.
      this.obsoleteStates.delete(index);
      const gone = [...this.obsoleteStates].map((place) => ({ index: place, block: { type: DISCARDED } }));
      this.obsoleteStates.clear();
      this.reportThinking(
        text,
        index,
        thinkingMetadata({
          reply: this.reply,
          turn: this.turn!,
          entries: [entry, ...gone],
        }),
      );
    }
  }

  /**
   * Passes on thinking, with an id for its block. The Agent Host only keeps ids that
   * start with `rs`, and joins neighboring parts with the same id.
   * So if a block was forgotten, the next one at its place gets another id. Otherwise,
   * Copilot would show the new thinking right after the last word of the old one.
   */
  private reportThinking(value: string | string[], index: number, metadata?: Record<string, unknown>): void {
    const id = `rs_omp_${this.reply}_${index}_${this.forgotten.get(index) ?? 0}`;
    const part = thinkingPart(value, id, metadata);

    if (part !== undefined) {
      this.report(part);
    }
  }

  /**
   * Passes on an image that the model created, but only once.
   * Another one in its place is new.
   */
  private reportImage(block: WireBlock, index: number): void {
    const [data, mimeType] = [nonEmptyString(block["data"]), nonEmptyString(block["mimeType"])];
    const key = `${index} ${data}`;

    if (data !== undefined && mimeType !== undefined && !this.reportedImages.has(key)) {
      this.reportedImages.add(key);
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
