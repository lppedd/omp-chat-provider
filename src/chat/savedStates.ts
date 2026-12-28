import type { LanguageModelChatRequestMessage } from "vscode";
import type { WireBlock } from "../gateway/protocol.ts";
import type { ReplayState } from "./replay.ts";
import type { ReplyStore } from "./replyStore.ts";
import type { RequestLog } from "./requestLog.ts";
import type { FinishedReply } from "./response.ts";
import { LanguageModelChatMessageRole } from "vscode";
import { textOf, visibleBlock } from "./convert.ts";
import { comparableCallId, markerState, thinkingState } from "./replay.ts";
import { digest } from "./replyStore.ts";

/**
 * What Copilot itself writes among the user's messages, such as the list of deferred tools.
 * When it reopens a chat, that list moves to the end (live, VS Code 1.151.1), so no reply
 * can be recognized by it.
 */
const REMINDERS = /<system_reminder>.*?<\/system_reminder>/gs;

/**
 * The messages with which VS Code replaces what it has summarized (live, VS Code 1.151.1).
 * The Copilot harness first repeats what the user wrote, and then has the whole reply of the
 * model. The Local harness has only what is between the reply's own tags, see `replyKey`.
 */
const LOCAL_SUMMARY = /^\s*<conversation-summary>(.*)<\/conversation-summary>/s;
const COPILOT_SUMMARY =
  /^(?:Some of the|The) conversation history has been summarized.*?Here is a summary of the prior context:\s*<summary>(.*)<\/summary>/s;

/**
 * What Copilot Chat adds to a summary: where to find the whole chat. The reply didn't have
 * it, unless the model has repeated it from the summary before.
 */
const SUMMARY_HINT = /If you need specific details from before compaction.*/s;

/**
 * How many messages before a reply are saved with it, and compared. More would only help
 * if equal messages with equal answers followed each other even more often.
 */
const PAST_LENGTH = 30;

/**
 * Stands in a past for the beginning of the chat.
 */
const START = "start";

/**
 * Stands in a past for messages that a summary has replaced, if it isn't known which ones.
 */
const HIDDEN = "hidden";

/**
 * What a reply of the model starts with in a past. The user's messages are only a hash.
 */
const REPLY = "reply ";

/**
 * What is left of a reply in a history without reasoning. A reply is recognized by this.
 */
interface VisibleReply {
  readonly text: string;
  readonly calls: ReadonlyArray<{ readonly id: string; readonly name: string }>;

  /**
   * The messages before the reply, see `ReplayState`.
   */
  readonly past: readonly string[];
}

/**
 * A reply in the history that VS Code sent.
 */
interface EarlierReply {
  readonly message: LanguageModelChatRequestMessage;
  readonly visible: VisibleReply;
}

/**
 * States that were found on disk, by the message they belong to.
 */
export type RestoredStates = ReadonlyMap<LanguageModelChatRequestMessage, ReplayState>;

/**
 * Saves the state of a new reply, so that `restoreStates` finds it when the chat goes on.
 * `earlier` is the history that the reply answers.
 */
export async function saveState(
  reply: FinishedReply,
  earlier: readonly LanguageModelChatRequestMessage[],
  conversation: string,
  store: ReplyStore,
): Promise<void> {
  const visible = (await visibleReplies(earlier, conversation, store, reply.message.content)).at(-1)!;
  await store.save(conversation, replyKey(visible), { ...reply.state, past: visible.past });
}

/**
 * Looks up the saved states of all replies, except those that arrive with a marker, which
 * already is the whole state.
 *
 * The Copilot harness drops all markers.
 * In an open chat, it still sends the reasoning, but not the signatures of text.
 * In a chat that it has reopened, it sends neither.
 *
 * The Local harness leaves out the markers when it summarizes a chat in the background,
 * and later those of the replies that were written before the summary was ready, but that
 * it doesn't cover (live, VS Code 1.151.1).
 * Any reply can lack its marker, not only the oldest ones: VS Code can lose a summary when
 * it restarts, and then sends the markers from before it, but not those from after it (live).
 *
 * If a message carries the reasoning of several replies, no saved state describes it, so
 * there is no lookup and `inPartOrder` uses what is there.
 */
export async function restoreStates(
  messages: readonly LanguageModelChatRequestMessage[],
  conversation: string,
  store: ReplyStore,
  log: RequestLog,
): Promise<RestoredStates> {
  const visible = await visibleReplies(messages, conversation, store);
  const replies = messages
    .filter((message) => message.role === LanguageModelChatMessageRole.Assistant)
    .map((message, index): EarlierReply => ({ message: message, visible: visible[index]! }));
  const alike = Map.groupBy(replies, (reply) => replyKey(reply.visible));
  const restored = await Promise.all(
    [...alike].map(async ([key, group]) => {
      const states = group.some((reply) => needsState(reply.message)) ? await store.find(conversation, key) : [];
      const matches = matchStates(group, states);

      if (states.length > 0) {
        const unnamed = group.filter((reply) => needsState(reply.message) && replyIds(reply.message).size === 0);
        log.addUnmatched(unnamed.filter((reply) => !matches.has(reply.message)).length);
      }

      return [...matches];
    }),
  );
  return new Map(restored.flat());
}

/**
 * The ids of all replies whose reasoning a message carries, in thinking parts or a marker.
 */
function replyIds(message: LanguageModelChatRequestMessage): ReadonlySet<string> {
  return new Set(message.content.flatMap((part) => (thinkingState(part) ?? markerState(part))?.reply ?? []));
}

/**
 * Whether a message lacks a state that describes all of it, and one from disk could help.
 */
function needsState(message: LanguageModelChatRequestMessage): boolean {
  return replyIds(message).size <= 1 && !message.content.some((part) => markerState(part) !== undefined);
}

/**
 * Finds out which saved state belongs to which reply, for replies that look the same.
 *
 * A message with a marker carries the id of its reply, and so does one with reasoning.
 * The right state is then certain, and no other reply can have it: OpenAI's reasoning and
 * messages have ids of their own, which must not be sent twice.
 *
 * For the others, the past decides, see `agreement`. A reply and a state belong together
 * if each fits the other better than anything else does. If two fit equally well, none is
 * used, because wrong reasoning would be worse than none.
 * A state without a past is never used for them, because nothing tells whether it fits.
 *
 * There are often more states than replies. When the user edits a message, or Copilot
 * compacts the chat, replies disappear from the history, but not from the disk. And the
 * requests of a subagent have the id of the chat that started it.
 * There can also be fewer, because another provider wrote a reply or the disk was full.
 */
function matchStates(
  replies: readonly EarlierReply[],
  states: readonly ReplayState[],
): Map<LanguageModelChatRequestMessage, ReplayState> {
  const carried = new Set(replies.flatMap((reply) => [...replyIds(reply.message)]));
  const unnamed = replies.filter((reply) => replyIds(reply.message).size === 0);
  const remaining = states.filter((state) => state.past !== undefined && !carried.has(state.reply));
  const matches = new Map<LanguageModelChatRequestMessage, ReplayState>();

  for (const reply of replies.filter((candidate) => needsState(candidate.message))) {
    const [id] = replyIds(reply.message);
    let state = states.find((candidate) => candidate.reply === id);

    if (id === undefined) {
      const best = onlyBest(remaining, (candidate) => agreement(reply.visible, candidate));
      const claimant = best && onlyBest(unnamed, (candidate) => agreement(candidate.visible, best));
      state = claimant === reply ? best : undefined;
    }

    if (state !== undefined) {
      matches.set(reply.message, state);
    }
  }

  return matches;
}

/**
 * The item with the highest score, unless that is 0 or another item has the same.
 */
function onlyBest<T>(items: readonly T[], score: (item: T) => number): T | undefined {
  const scores = items.map(score);
  const highest = Math.max(0, ...scores);
  const index = scores.indexOf(highest);
  return highest > 0 && index === scores.lastIndexOf(highest) ? items[index] : undefined;
}

/**
 * How well the past of a reply fits that of a saved state with the same key: the number of
 * messages directly before it that are the same in both.
 *
 * Where one of the two pasts ends, the rest can't contradict the other. That counts a little
 * more than a difference, and is enough if nothing else fits.
 * So is the id of a tool call, because it is nearly always unique. Copilot can compact a
 * chat in the middle of a turn, and then nothing before its last calls is left (live).
 */
function agreement(reply: VisibleReply, state: ReplayState): number {
  const itemsBefore = (count: number): string[] =>
    [reply.past, state.past ?? []].map((past) => past.at(-1 - count) ?? HIDDEN);

  let count = 0;
  let [visible, saved] = itemsBefore(count);

  while (visible === saved && visible !== HIDDEN) {
    [visible, saved] = itemsBefore(++count);
  }

  if (visible === HIDDEN || saved === HIDDEN) {
    return count + 0.5;
  }

  return count === 0 && reply.calls.length > 0 ? 0.25 : count;
}

/**
 * What the history shows of each reply once its reasoning is gone, and last of the new
 * reply to it if there is one. `messages` must be the whole chat so far, because replies
 * that look the same are only told apart by what is before them.
 *
 * `saveState` and `restoreStates` depend on this, once with the reply that OMP sent and
 * once with what VS Code made of it. If the two differ, the reasoning is not found.
 */
async function visibleReplies(
  messages: readonly LanguageModelChatRequestMessage[],
  conversation: string,
  store: ReplyStore,
  newReply?: readonly WireBlock[],
): Promise<VisibleReply[]> {
  const replies: VisibleReply[] = [];
  let past = [START];

  const add = (blocks: readonly WireBlock[]): void => {
    const calls = blocks
      .filter((block) => block.type === "toolCall")
      .map((block) => ({
        id: comparableCallId(String(block["id"])),
        name: String(block["name"]),
      }));
    const reply = {
      text: blocks
        .filter((block) => block.type === "text")
        .map((block) => String(block["text"]))
        .join(""),
      calls: calls,
      past: past.slice(-PAST_LENGTH),
    };
    replies.push(reply);
    past.push(REPLY + shortDigest(replyKey(reply)));
  };

  for (const message of messages) {
    if (message.role === LanguageModelChatMessageRole.Assistant) {
      add(message.content.flatMap(visibleBlock));
    } else if (message.role === LanguageModelChatMessageRole.User) {
      const text = textOf(message.content).replace(REMINDERS, "");
      const local = LOCAL_SUMMARY.exec(text)?.[1];
      const summary = local ?? COPILOT_SUMMARY.exec(text)?.[1];

      if (summary !== undefined) {
        const [copy] = (await store.find(conversation, replyKey({ text: summary, calls: [] }))).slice(-1);
        past = summarizedPast(copy?.past ?? [], local !== undefined);
      } else if (text.trim() !== "") {
        past.push(shortDigest(withoutWhitespace(text)));
      }
    }
  }

  if (newReply !== undefined) {
    add(newReply);
  }

  return replies;
}

/**
 * The messages that a summary has replaced.
 *
 * The model wrote the summary in a request of this chat, so it was saved like any reply, and
 * `past` has the messages before it. The last one is only the request for the summary.
 *
 * The Copilot harness has replaced all others.
 * The Local harness still shows the end of them (`backgroundSummarizer.ts`): the user's
 * message if there was no reply to it yet, or the last reply if the turn already had two.
 */
function summarizedPast(past: readonly string[], local: boolean): string[] {
  const isReply = (item: string | undefined): boolean => item?.startsWith(REPLY) === true;
  let covered = past.slice(0, -1);

  if (local) {
    const last = covered.findLastIndex(isReply);
    const isShown = last === covered.length - 1 && isReply(covered[last - 1]);
    covered = covered.slice(0, isShown ? last : last + 1);
  }

  return covered.length > 0 ? covered : [HIDDEN];
}

/**
 * The name of the file for a reply and all that look the same. The ids of tool calls are
 * compared as `comparableCallId` explains.
 *
 * Of a summary, only what is between its tags counts, because Copilot Chat keeps no more.
 * Other replies can have such tags too, but not at their beginning: HTML has them in
 * `<details>`.
 */
function replyKey(reply: Pick<VisibleReply, "text" | "calls">): string {
  const { text, calls } = reply;
  const summary = /^\s*(?:<analysis>.*?<\/analysis>\s*)?<summary>(.*?)(?:<\/summary>|$)/s.exec(text)?.[1];
  return digest([
    withoutWhitespace((summary ?? text).replace(SUMMARY_HINT, "")),
    calls.length > 0 ? calls.map((call) => [call.id, call.name]) : null,
  ]);
}

/**
 * Enough of a hash to tell the messages of one chat apart.
 */
function shortDigest(value: string): string {
  return digest(value).slice(0, 8);
}

/**
 * VS Code may trim or wrap a text, which doesn't make it another one.
 */
function withoutWhitespace(text: string): string {
  return text.replace(/\s+/g, "");
}
