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
 * What was already passed on of a text or thinking block.
 */
interface ShownBlock {
  readonly type: "text" | "thinking";
  readonly text: string;

  /**
   * Only for text: the length of all text that was passed on before it. Missing if other
   * text has arrived between two pieces of it, because it then has no single place.
   */
  readonly start: number | undefined;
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
   * What has arrived of each text or thinking block, by its place in the reply. All of it
   * was passed on, except line breaks that `show` has left out.
   */
  private readonly shown = new Map<number, ShownBlock>();

  /**
   * The data of each image that was passed on.
   */
  private readonly reportedImages: string[] = [];

  /**
   * The length of all text that was passed on, also of what OMP has discarded since.
   */
  private textLength = 0;

  /**
   * The last state that had a text.
   * It is needed if OMP discards that text, and the user stops the reply before the new
   * answer has any, because VS Code then has only the discarded one.
   */
  private lastStateWithText: ReplayState | undefined;

  /**
   * Whether VS Code would add new thinking to what it shows last, because that is
   * thinking too. See `show`, `reportState` and `invisibleText`.
   */
  private endsWithThinking = false;

  /**
   * The id of the last thinking that was passed on, and the blocks whose states were
   * attached to it so far, see `reportState`.
   */
  private lastThinking: {
    readonly id: string;
    readonly entries: readonly ReplayEntry[];
  } = { id: "", entries: [] };

  /**
   * In Copilot chats, a state that still has to be passed on, and the id of its thinking, see
   * `reportHeldState`.
   */
  private heldState: { readonly id: string; readonly state: ReplayState } | undefined;

  /**
   * The blocks so far, as the state needs them: text as soon as it starts, others once they
   * are complete, and no images.
   */
  private readonly entries = new Map<number, ReplayEntry>();

  /**
   * How many blocks of thinking OMP has discarded after they were shown, so that new thinking
   * gets another id than the old one at the same place, see `thinkingId`.
   */
  private discardedBlocks = 0;

  /**
   * Whether OMP has discarded or moved a block whose text or state was already passed on, see
   * `reportWholeReply`.
   */
  private isRearranged = false;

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
    const state = this.stateOfAllBlocks();

    if (this.result !== undefined) {
      return state;
    }

    const isShownText = (entry: ReplayEntry): boolean =>
      entry.block.type === "text" && this.shownText(entry.index).trim() !== "";
    const entries = state.entries.slice(0, state.entries.findLastIndex(isShownText) + 1);
    return entries.length === 0
      ? this.lastStateWithText && {
          ...this.lastStateWithText,
          textLength: this.textLength,
          abandoned: true,
        }
      : { ...state, entries: entries };
  }

  /**
   * The state of everything in `entries`.
   */
  private stateOfAllBlocks(): ReplayState {
    const entries = [...this.entries.values()].map((entry) => {
      const shownBlock = this.shown.get(entry.index);
      // A text that has only started isn't shown yet. If events come late, thinking can have
      // its place.
      const { text, start } = shownBlock?.type === "text" ? shownBlock : { text: "", start: this.textLength };
      // If OMP has changed a text that was already shown, VS Code shows another one, and
      // `start` and `length` would cut out the wrong part of it.
      // Blocks that aren't text have no `length`, so they stay as they are.
      const isWhole = entry.block["length"] === text.length;
      return isWhole ? { ...entry, block: { ...entry.block, start: start } } : entry;
    });
    return withoutUndefined({
      reply: this.reply,
      chat: this.chat,
      turn: this.turn!,
      entries: entries.sort((a, b) => a.index - b.index),
      textLength: this.textLength,
    });
  }

  /**
   * Processes the next event.
   *
   * @throws {GatewayError} if the finished reply contains nothing to show.
   */
  handle(event: StreamEvent): void {
    switch (event.type) {
      case "text_delta":
      case "thinking_delta":
        this.show(event.type === "text_delta" ? "text" : "thinking", event.contentIndex, event.delta);
        break;

      case "block":
        if (!this.isOutdated(event.message, event.contentIndex)) {
          this.forgetDiscarded(event.message, event.ended ? undefined : event.contentIndex);
          this.finishBlocks(event.message, event.contentIndex + (event.ended ? 1 : 0), false);
        }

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
   * Nothing happens without a part: this version of VS Code may have none for thinking, and
   * OMP may have sent no token usage.
   */
  private report(part: LanguageModelResponsePart | undefined): void {
    if (part === undefined) {
      return;
    }

    this.reportHeldState();
    const isEmpty = isThinkingPart(part) && part.value.length === 0;

    // Only in Local chats, an empty part ends the thinking before it, see `invisibleText`.
    if (!isEmpty || this.harness === "Local") {
      this.endsWithThinking = isThinkingPart(part) && !isEmpty;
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

    const { text, start } = this.shown.get(index) ?? { text: "", start: this.textLength };
    const isNext = start !== undefined && start + text.length === this.textLength;
    this.shown.set(index, {
      type: kind,
      text: text + value,
      start: isNext ? start : undefined,
    });

    if (kind === "text") {
      this.textLength += value.length;
      // What came with the start of the block stays, such as OpenAI's id and phase.
      const known = this.entries.get(index)?.block;
      this.entries.set(index, toEntry({ ...known, type: kind, text: text + value }, index));
      this.report(new LanguageModelTextPart(value));
    } else if (this.endsWithThinking || value.trim() !== "") {
      // Without thinking right before them, VS Code would show line breaks as an empty group
      // (live, VS Code 1.151.1). OMP adds two when it learns that a part of the thinking is
      // complete, and that can be after the answer.
      this.reportThinking(value, this.thinkingId(index));
    }
  }

  private shownText(index: number): string {
    return this.shown.get(index)?.text ?? "";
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
   *
   * `isFinal` tells that `message` is the finished reply.
   */
  private finishBlocks(message: AssistantMessage, end: number, isFinal: boolean): void {
    this.turn = replayTurn(message);

    for (const [index, block] of message.content.slice(0, end).entries()) {
      if (block.type === "text" || block.type === "thinking") {
        const text = String(block[block.type]);
        // Only what no event has brought.
        this.show(block.type, index, text.slice(this.shownText(index).length));
      }

      // While the reply is arriving, the message of a late event can already be the next
      // answer, see `isOutdated`. The text in it is then another one than the text that VS
      // Code shows, whose entry must stay.
      const isOtherText = !isFinal && block.type === "text" && block["text"] !== this.shownText(index);

      if (block.type === "image") {
        this.reportImage(message, index);
      } else if (isOtherText) {
        const signature = this.entries.get(index)?.block["textSignature"];

        // If the event that started the shown text was already late, the entry has the
        // signature of the other text. That doesn't fit, so only the text stays.
        // An empty text proves nothing, because OMP can have emptied the same block.
        if (block["text"] !== "" && block["textSignature"] === signature) {
          this.entries.set(index, toEntry({ type: "text", text: this.shownText(index) }, index));
        }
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
      this.report(thinkingPart("", this.thinkingId(end)));
    }
  }

  /**
   * Whether an event is still about the old answer, although OMP has discarded that and
   * the message of the event is already the new one (see `StreamEvent`).
   *
   * This can happen if the connection to ChatGPT breaks while events are still waiting.
   * The events of the new answer follow, so if its message were used now, the answer
   * would be shown twice.
   *
   * The places before `index`, the block of the event, give it away:
   *
   * - One has no block. So the new answer hasn't got as far as `index` yet.
   * - One has a text, but thinking was shown there. An event of the new answer would have
   *   announced this text before, and `forgetDiscarded` would have removed the thinking.
   *
   * Thinking in place of a text proves nothing, because thinking can come without events.
   */
  private isOutdated(message: AssistantMessage, index: number): boolean {
    return [...this.shown]
      .filter(([shownIndex]) => shownIndex < index)
      .some(([shownIndex, shownBlock]) => {
        const type = message.content[shownIndex]?.type;
        return type === undefined || (type === "text" && shownBlock.type === "thinking");
      });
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
   * `startIndex` is the place of the block that starts with this event, if one does.
   *
   * VS Code can't take back the text. But the state has no entry for it, so `inStateOrder`
   * leaves it out of later requests, as OMP does in its own history.
   */
  private forgetDiscarded(message: AssistantMessage, startIndex: number = Infinity): void {
    // Before anything is forgotten, because the new answer may never have any text.
    this.lastStateWithText = this.state;

    const isDiscarded = (index: number, type: string): boolean =>
      index >= startIndex || type !== message.content[index]?.type;

    for (const [index, entry] of this.entries) {
      if (isDiscarded(index, entry.block.type)) {
        this.entries.delete(index);
        this.isRearranged = true;
      }
    }

    for (const [index, block] of this.shown) {
      if (isDiscarded(index, block.type)) {
        this.shown.delete(index);
        this.discardedBlocks += block.type === "thinking" ? 1 : 0;
      }
    }
  }

  /**
   * Gives the blocks in `shown` the places that they have in the finished reply, so that
   * they are not shown again if OMP has moved them.
   *
   * For example, OMP leaves out thinking without a text until it is complete. If the answer
   * has started by then, the thinking first comes after it, and only the finished reply has
   * it at its real place, before the answer (live, OMP 19.9.1).
   *
   * It starts with the last block, because a discarded one can still be at the start. If a
   * model repeats itself while it thinks, OMP keeps the beginning of this thinking as the
   * first block of the new reply, without an event (source). `shown` then still has all of
   * it, which could be taken for new thinking with the same text.
   *
   * `entries` keeps the old places on purpose, so that `forgetDiscarded` notices the move.
   */
  private followMoves(message: AssistantMessage): void {
    const shownBlocks = [...this.shown].reverse();
    this.shown.clear();

    for (const [oldIndex, shownBlock] of shownBlocks) {
      const foundIndex = message.content.findLastIndex(
        (block, index) => !this.shown.has(index) && isSameBlock(block, shownBlock),
      );
      // A block that isn't found has changed, or OMP has discarded it.
      const newIndex = foundIndex === -1 ? oldIndex : foundIndex;

      if (message.content[newIndex]?.type === shownBlock.type) {
        this.shown.set(newIndex, shownBlock);
      }
    }
  }

  /**
   * Passes on the state of the whole reply, if OMP has discarded or moved some of its blocks.
   *
   * In the Copilot harness, each block has its own state at the place where it was passed on.
   * VS Code can't take these back or move them, so they would be wrong now. This state
   * comes after them and replaces them, see `fromThinkingParts`.
   *
   * It isn't sent with `reportThinking`, because the state of a tool call after it would then
   * get the same id, and the Agent Host would only keep that one.
   */
  private reportWholeReply(): void {
    if (this.harness === "Copilot" && this.isRearranged) {
      this.report(thinkingPart([], this.thinkingId("reply"), thinkingMetadata(this.stateOfAllBlocks())));
    }
  }

  /**
   * Passes on all tool calls of the finished reply.
   */
  private reportCalls(message: AssistantMessage): void {
    for (const [index, block] of message.content.entries()) {
      if (block.type === "toolCall") {
        // The state comes first, because the Agent Host replays parts in this order.
        this.reportState(this.entries.get(index)!);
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
    this.followMoves(reply);
    this.forgetDiscarded(reply);
    this.finishBlocks(reply, reply.content.length, true);
    const note = cutOffNote(reply, this.ownLimit);

    if (note !== undefined) {
      this.show("text", reply.content.length, note);
    }

    // From here on, the blocks can have other positions, because the note replaces tool calls.
    const message = note === undefined ? reply : withNote(reply, note);

    // The state of the whole reply needs the tool calls, but must come before them.
    for (const [index, block] of message.content.entries()) {
      if (block.type === "toolCall") {
        this.entries.set(index, toEntry(block, index));
      }
    }

    this.reportWholeReply();
    this.reportCalls(message);

    if (!message.content.some((block) => block.type === "toolCall" || block.type === "image" || hasText(block))) {
      throw new GatewayError(emptyReplyReason(message));
    }

    this.result = message;
    this.report(markerPart(this.state!));
    this.report(usagePart(message["usage"]));
  }

  /**
   * Remembers the state of a complete block, and passes it on. This happens again if the
   * block has changed since, or has another place now.
   */
  private carry(block: WireBlock, index: number): void {
    const entry = toEntry(block, index);
    const isNew = !isDeepStrictEqual(this.entries.get(index), entry);
    this.entries.set(index, entry);

    if (isNew) {
      this.reportState(entry);
    }
  }

  /**
   * Attaches the state of a block to a thinking part without text, mainly for the Copilot
   * harness, if VS Code would lose it otherwise.
   *
   * In Copilot chats, it is attached to the thinking right before it, if there is any, even if
   * that is another block. Otherwise, Copilot would split the reply there, and VS Code would
   * lose the time of the thinking once the chat is reopened (live, VS Code 1.151.1).
   */
  private reportState(entry: ReplayEntry): void {
    if (isOpaque(entry.block)) {
      const followsThinking = this.harness === "Copilot" && this.endsWithThinking;
      const id = followsThinking ? this.lastThinking.id : this.thinkingId(entry.index);
      this.reportThinking(this.invisibleText(), id, entry);
    }
  }

  /**
   * The text of a thinking part that only carries a state, so that VS Code shows nothing for
   * it (all live, VS Code 1.151.1).
   */
  private invisibleText(): string | string[] {
    // Even an empty text appears as an empty group if the reply already had other thinking
    // or another state. An empty list doesn't.
    if (this.harness === "Copilot") {
      return [];
    }

    // In Local chats, the thinking after an empty part is a new group, so each block would be
    // a group of its own.
    // With a blank line instead, blocks that follow each other are one group, as in Copilot
    // chats, and the heading of the next block starts on a new line.
    // If there is no thinking before it, the blank line would appear as an empty group.
    return this.harness === "Local" && this.endsWithThinking ? "\n\n" : "";
  }

  /**
   * The id for the thinking or the state of the block at `place`. The Agent Host only keeps ids
   * that start with `rs`, and joins neighboring parts with the same id.
   * So once a block was discarded, the next ones get other ids. Otherwise, Copilot would
   * show the new thinking right after the last word of the old one at the same place.
   */
  private thinkingId(place: number | "reply"): string {
    return `rs_omp_${this.reply}_${place}_${this.discardedBlocks}`;
  }

  /**
   * Passes on thinking with a text, or a part that only carries the state of `entry`.
   *
   * The Agent Host joins neighboring parts with the same id, and only keeps the last state.
   * So each state also has the blocks of the earlier ones.
   */
  private reportThinking(value: string | string[], id: string, entry?: ReplayEntry): void {
    const earlier = this.lastThinking.id === id ? this.lastThinking.entries : [];
    const entries = entry === undefined ? earlier : [...earlier, entry];
    this.lastThinking = { id: id, entries: entries };
    const state = entry && { reply: this.reply, turn: this.turn!, entries: entries };

    if (state === undefined || this.harness !== "Copilot") {
      this.report(thinkingPart(value, id, state && thinkingMetadata(state)));
      return;
    }

    // A state with the same id replaces the held one, because it has the same blocks and more.
    if (this.heldState?.id !== id) {
      this.reportHeldState();
    }

    this.heldState = { id: id, state: state };
  }

  /**
   * In Copilot chats, passes on the state of the last thinking, if that hasn't happened yet.
   *
   * The Agent Host only needs the last state of each id. If a reply has many hidden blocks in
   * a row, the others would be much more data, because each has all earlier blocks.
   * So a state waits until the next part is passed on, or until the reply is stopped or fails.
   */
  reportHeldState(): void {
    const held = this.heldState;

    if (held !== undefined) {
      this.heldState = undefined;
      this.report(thinkingPart(this.invisibleText(), held.id, thinkingMetadata(held.state)));
    }
  }

  /**
   * Passes on an image that the model created, but not again if OMP has only moved it.
   * So it goes by the number of equal images up to this place, because a reply can have the
   * same one twice.
   */
  private reportImage(message: AssistantMessage, index: number): void {
    const block = message.content[index]!;
    const [data, mimeType] = [nonEmptyString(block["data"]), nonEmptyString(block["mimeType"])];
    const same = message.content
      .slice(0, index + 1)
      .filter((other) => other.type === "image" && other["data"] === data);
    const reported = this.reportedImages.filter((other) => other === data);

    if (data !== undefined && mimeType !== undefined && reported.length < same.length) {
      this.reportedImages.push(data);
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
 * Whether a block of the finished reply is the one that was already shown.
 */
function isSameBlock(block: WireBlock, shownBlock: ShownBlock): boolean {
  const text = block[shownBlock.type];

  // A block without any text can't have been shown. Without this check, it would look the
  // same as thinking with only line breaks.
  if (block.type !== shownBlock.type || text === "") {
    return false;
  }

  // The line breaks that OMP adds to thinking can be in `shown` twice, so they don't count.
  // This happens if the message of an event is newer than the event (see `StreamEvent`):
  // `finishBlocks` takes them from the message, and `show` adds them again when their own
  // event arrives.
  // Other thinking can be there twice for the same reason, but only if two blocks of it
  // arrive at the same time. It isn't recognized here.
  return String(text).trimEnd() === shownBlock.text.trimEnd();
}

/**
 * The note for a reply that was cut off at the output limit. Returns `undefined` if the
 * reply is complete, if the caller wanted it short, or if it has no text that could look
 * finished.
 */
function cutOffNote(reply: AssistantMessage, ownLimit: boolean): string | undefined {
  if (!isCutOff(reply)) {
    return undefined;
  }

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
