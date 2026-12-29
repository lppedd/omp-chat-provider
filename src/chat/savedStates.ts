import type { LanguageModelChatRequestMessage } from "vscode";
import type { EarlierReply } from "./history.ts";
import type { Harness } from "./host.ts";
import type { ReplayState } from "./replay.ts";
import type { ReplyStore } from "./replyStore.ts";
import type { RequestLog } from "./requestLog.ts";
import type { FinishedReply } from "./response.ts";
import { comparablePast, isReplyWithCalls, isUser, readHistory, replyKey, replySummaryKey } from "./history.ts";
import { isMarker } from "./replay.ts";

/**
 * States that were found on disk, by the message they belong to.
 */
export type RestoredStates = ReadonlyMap<LanguageModelChatRequestMessage, ReplayState>;

/**
 * Saves the state of a new reply, so that `restoreStates` finds it when the chat goes on.
 * `earlier` is the history that the reply answers. `harness` must be the one that later
 * asks for the state, because the user's message is compared as `typedText` explains.
 */
export async function saveState(
  reply: FinishedReply,
  earlier: readonly LanguageModelChatRequestMessage[],
  conversation: string,
  harness: Harness | undefined,
  store: ReplyStore,
): Promise<void> {
  const { past } = await readHistory(earlier, conversation, harness, store);
  const state: ReplayState = { ...reply.state, past: past };
  await store.save(conversation, replyKey(reply.message.content), state);
  const summary = harness === "Local" ? replySummaryKey(reply.message.content) : undefined;

  if (summary !== undefined) {
    await store.save(conversation, summary, { ...state, entries: [] });
  }
}

/**
 * Looks up the saved states of all replies, except those that arrive with a marker, which
 * already is the whole state, or is from another provider.
 *
 * The Copilot harness drops all markers.
 * In an open chat, it still sends the reasoning, but not the signatures of text.
 * In a chat that it has reopened, it sends neither.
 *
 * The Local harness leaves out all markers in Ask mode, and that of a reply that was stopped.
 * In Agent mode, it leaves them out when it summarizes a chat in the background, and later
 * those of the replies that were written before the summary was ready, but that it doesn't
 * cover (both live, VS Code 1.151.1).
 * Any reply can lack its marker, not only the oldest ones: VS Code can lose a summary when
 * it restarts, and then sends the markers from before it, but not those from after it (live).
 *
 * If a message carries the reasoning of several replies, no saved state describes it, so
 * it gets none, and `inPartOrder` uses what is there.
 */
export async function restoreStates(
  messages: readonly LanguageModelChatRequestMessage[],
  conversation: string,
  harness: Harness | undefined,
  store: ReplyStore,
  log: RequestLog,
): Promise<RestoredStates> {
  const history = await readHistory(messages, conversation, harness, store);
  const showsCalls = history.replies.some((reply) => reply.hasCalls || reply.past.some(isReplyWithCalls));
  const replies = history.replies.map((reply) => ({ ...reply, past: comparablePast(reply.past, showsCalls) }));
  const carried = new Set(replies.flatMap((reply) => reply.ids));
  // A marker that isn't ours can't be read, but proves that another provider wrote the reply.
  const unmarked = replies.filter((reply) => !reply.message.content.some(isMarker));
  const alike = Map.groupBy(unmarked, (reply) => reply.key);
  const restored = await Promise.all(
    [...alike].map(async ([key, group]) => {
      const saved = await store.find(conversation, key);
      const states = saved.map((state) => ({
        ...state,
        past: comparablePast(state.past ?? [], showsCalls),
      }));
      const matches = matchStates(group, states, carried);

      if (states.length > 0) {
        log.addUnmatched(group.filter((reply) => reply.ids.length === 0 && !matches.has(reply.message)).length);
      }

      return [...matches];
    }),
  );
  return new Map(restored.flat());
}

/**
 * Finds out which saved state belongs to which reply, for replies that look the same.
 *
 * There are often more states than replies. When the user edits a message, or Copilot
 * compacts the chat, replies disappear from the history, but not from the disk. And the
 * requests of a subagent have the id of the chat that started it.
 * There can also be fewer, because another provider wrote a reply or the disk was full.
 *
 * No state is used twice: OpenAI's reasoning and messages have ids of their own, which must
 * not be sent twice. `carried` has the ids of the whole chat, because VS Code may have
 * changed the text of a reply with a marker, which then belongs to another file.
 */
function matchStates(
  replies: readonly EarlierReply[],
  states: readonly ReplayState[],
  carried: ReadonlySet<string>,
): Map<LanguageModelChatRequestMessage, ReplayState> {
  const matches = new Map<LanguageModelChatRequestMessage, ReplayState>();

  // A message with reasoning has the id of its reply. If it has several, no state fits.
  for (const reply of replies.filter((candidate) => candidate.ids.length > 0)) {
    const state = states.find((candidate) => reply.ids.every((id) => id === candidate.reply));

    if (state !== undefined) {
      matches.set(reply.message, state);
    }
  }

  // For the others, the messages before them decide. A reply and a state belong together
  // if each fits the other better than anything else does.
  // The newest reply comes first. If equal messages with equal answers follow each other, the
  // states of the later ones fit the earlier ones as well, until they are taken.
  let unnamed = replies.filter((reply) => reply.ids.length === 0);
  let unused = states.filter((state) => !carried.has(state.reply));

  for (const reply of unnamed.toReversed()) {
    const state = onlyBest(unused, (candidate) => agreement(reply, candidate));

    if (state !== undefined && onlyBest(unnamed, (candidate) => agreement(candidate, state)) === reply) {
      matches.set(reply.message, state);
      unnamed = unnamed.filter((other) => other !== reply);
      unused = unused.filter((other) => other !== state);
    }
  }

  return matches;
}

/**
 * How well a reply fits a saved state that looks the same: the number of messages directly
 * before it that are the same in both, or 0 if they don't belong together.
 *
 * Everything back to the user's message must be the same. If that message is gone, because
 * nobody knows what a summary has replaced, everything after the summary must be.
 *
 * Tool calls count like one more message, because their ids are the same too, and nearly
 * always unique. So they are enough right after such a summary. The text of an answer
 * isn't, because another provider can have given the same one.
 */
function agreement(reply: EarlierReply, state: ReplayState): number {
  const turn = reply.past.length - Math.max(0, reply.past.findLastIndex(isUser));
  let count = 0;

  while (count < reply.past.length && reply.past.at(-1 - count) === state.past?.at(-1 - count)) {
    count++;
  }

  if (count < turn) {
    return 0;
  }

  return reply.hasCalls ? count + 1 : count;
}

/**
 * The item with the highest score, unless that is 0 or another item has the same. Wrong
 * reasoning would be worse than none.
 */
function onlyBest<T>(items: readonly T[], score: (item: T) => number): T | undefined {
  const scores = items.map(score);
  const highest = Math.max(0, ...scores);
  const best = items.filter((_, index) => scores[index] === highest);
  return highest > 0 && best.length === 1 ? best[0] : undefined;
}
