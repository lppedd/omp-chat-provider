import type { LanguageModelChatRequestMessage } from "vscode";
import type { ShownReply } from "./history.ts";
import type { Harness } from "./host.ts";
import type { ReplayState } from "./replay.ts";
import type { ReplyStore } from "./replyStore.ts";
import { comparableTrail, isByCopilot, isReplyWithCalls, isUser, isUserWithTime, readHistory } from "./history.ts";
import { isMarker } from "./replay.ts";
import { digest } from "./replyStore.ts";

/**
 * Why no saved state was used for a reply:
 * - `not saved`: there is none of an equal reply, or they all belong to other replies.
 * - `no match`: there is one, but the messages before it are different or unknown.
 * - `ambiguous`: there is one, but nothing tells which reply it belongs to.
 */
export type MissingReason = "not saved" | "no match" | "ambiguous";

/**
 * A reply whose thinking was looked up, but not found.
 */
interface MissingState {
  readonly reason: MissingReason;

  /**
   * The same for this reply in later requests of the chat.
   */
  readonly key: string;
}

/**
 * What `restoreStates` has found out about the replies of a chat.
 * A reply is in neither map if it arrived with a marker, if Copilot itself has written it, or
 * if nothing was found, but VS Code has returned at least a part of its thinking.
 */
export interface RestoredStates {
  /**
   * The states that were found on disk, by the message of the reply.
   */
  readonly states: ReadonlyMap<LanguageModelChatRequestMessage, ReplayState>;

  /**
   * The replies that go to the model without their thinking, and why, by their message.
   */
  readonly missing: ReadonlyMap<LanguageModelChatRequestMessage, MissingState>;

  /**
   * How many replies Copilot itself has written, so that they never had any thinking.
   */
  readonly byCopilot: number;
}

/**
 * Saves the state of a new reply, so that `restoreStates` finds it when the chat goes on.
 * `messages` is the history that the reply answers, and then the reply as it was shown.
 * `harness` must be the one that later asks for the state, because the user's message is
 * compared as `typedText` explains.
 */
export async function saveState(
  state: ReplayState,
  messages: readonly LanguageModelChatRequestMessage[],
  conversation: string,
  harness: Harness | undefined,
  store: ReplyStore,
): Promise<void> {
  const replies = await readHistory(messages, conversation, harness, store);
  const { file, trail } = replies.at(-1)!;
  await store.save(conversation, file, { ...state, trail: trail });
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
 * it gets none, and `fromThinkingParts` uses what is there.
 */
export async function restoreStates(
  messages: readonly LanguageModelChatRequestMessage[],
  conversation: string,
  harness: Harness | undefined,
  store: ReplyStore,
): Promise<RestoredStates> {
  if (harness === "Copilot") {
    await copyFromOriginal(messages, conversation, store);
  }

  const replies = await readHistory(messages, conversation, harness, store);
  const showsCalls = replies.some((reply) => reply.trail.some(isReplyWithCalls));
  const comparable = <T extends ShownReply | ReplayState>(item: T): T => ({
    ...item,
    trail: comparableTrail(item.trail ?? [], showsCalls),
  });
  const carried = new Set(replies.flatMap((reply) => [...reply.ids]));
  // A marker that isn't ours can't be read, but proves that another provider wrote the reply.
  const unmarked = replies.filter((reply) => !reply.message.content.some(isMarker)).map(comparable);
  const alike = Map.groupBy(unmarked, (reply) => reply.file);
  const restored = new Map<LanguageModelChatRequestMessage, ReplayState>();
  const missing = new Map<LanguageModelChatRequestMessage, MissingState>();
  let byCopilot = 0;
  await Promise.all(
    [...alike].map(async ([file, group]) => {
      const states = (await store.find(conversation, file)).map(comparable);
      const matches = matchStates(group, states, carried);
      const used = new Set(matches.values());
      const unused = states.filter((state) => !used.has(state) && !carried.has(state.reply));

      for (const reply of group) {
        const state = matches.get(reply.message);

        if (state !== undefined) {
          restored.set(reply.message, state);
        } else if (harness === "Copilot" && states.length === 0 && isByCopilot(reply.message, messages)) {
          // Copilot added this tool call itself, so it never had any thinking.
          // If a state were saved for it, a model would have written it after all.
          byCopilot++;
        } else if (reply.ids.size === 0) {
          // If the reply had ids, VS Code would have returned its thinking, or a part of it.
          // The key isn't the whole trail, because VS Code can leave out the beginning of the
          // chat or the tool calls, which doesn't make it another reply.
          const key = digest([conversation, reply.trail.findLast(isUser), reply.trail.at(-1)]);
          missing.set(reply.message, { reason: missingReason(reply, unused, carried), key: key });
        }
      }
    }),
  );
  return { states: restored, missing: missing, byCopilot: byCopilot };
}

/**
 * Gives a forked Copilot chat the saved states of the chat that it was made from.
 *
 * A fork has an id of its own, and begins like a chat that was reopened, without any
 * reasoning (live, VS Code 1.151.1).
 * So if nothing is saved for a chat yet, but it has replies, this looks for a chat with the
 * same reply to the same message.
 * An earlier message in common would not be enough, because another fork has that too, but
 * may lack the newest replies.
 *
 * The newest reply comes first, because the chat that has it also has all before it.
 * Only a few are tried, because in a chat that isn't a fork, each would be looked up in all
 * chats for nothing.
 */
async function copyFromOriginal(
  messages: readonly LanguageModelChatRequestMessage[],
  conversation: string,
  store: ReplyStore,
): Promise<void> {
  if (await store.has(conversation)) {
    return;
  }

  const replies = await readHistory(messages, conversation, "Copilot", store);
  // In a very long turn, the trails of the last replies don't reach back to the message.
  const answers = replies.filter((reply) => reply.trail.some(isUserWithTime));

  for (const reply of answers.slice(-10).toReversed()) {
    const question = reply.trail.findLast(isUserWithTime);
    const isSame = (state: ReplayState): boolean => state.trail?.findLast(isUserWithTime) === question;

    if (await store.copy(conversation, reply.file, isSame)) {
      return;
    }
  }
}

/**
 * Finds out which saved state belongs to which reply, for replies that look the same: those
 * that fit each other better than anything else does.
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
  replies: readonly ShownReply[],
  states: readonly ReplayState[],
  carried: ReadonlySet<string>,
): Map<LanguageModelChatRequestMessage, ReplayState> {
  const matches = new Map<LanguageModelChatRequestMessage, ReplayState>();
  let unmatched = replies;
  let unused = states;

  // The newest reply comes first. If equal messages with equal answers follow each other, the
  // states of the later ones fit the earlier ones as well, until they are taken.
  for (const reply of replies.toReversed()) {
    const state = onlyBest(unused, (candidate) => fit(reply, candidate, carried));

    if (state !== undefined && onlyBest(unmatched, (candidate) => fit(candidate, state, carried)) === reply) {
      matches.set(reply.message, state);
      unmatched = unmatched.filter((other) => other !== reply);
      unused = unused.filter((other) => other !== state);
    }
  }

  return matches;
}

/**
 * How well a saved state fits a reply, or 0 if they don't belong together.
 *
 * If the reply carries its id, nothing else counts. If it has the ids of several replies,
 * no state fits.
 *
 * Otherwise, it is the number of messages that are the same in both, counted back from the
 * reply.
 * Everything back to the user's message must be the same. If that message is gone, because
 * nobody knows what a summary has replaced, everything after the summary must be.
 * The text of an answer isn't enough by itself, because another provider can have given the
 * same one. Tool calls are, because their ids are nearly always unique.
 *
 * An abandoned reply counts a little less.
 * If the user sends the message again and gets the same answer, both states fit equally
 * well, but VS Code has usually kept only the new answer.
 */
function fit(reply: ShownReply, state: ReplayState, carried: ReadonlySet<string>): number {
  if (reply.ids.size > 0 || carried.has(state.reply)) {
    return reply.ids.size === 1 && reply.ids.has(state.reply) ? Infinity : 0;
  }

  const { trail } = reply;
  const turn = trail.length - Math.max(0, trail.findLastIndex(isUser));
  let count = 0;

  while (count < trail.length && trail.at(-1 - count) === state.trail?.at(-1 - count)) {
    count++;
  }

  const isSame = count >= turn && (count > 1 || isReplyWithCalls(trail.at(-1)));
  return isSame ? count - (state.abandoned ? 0.5 : 0) : 0;
}

/**
 * Why `matchStates` has found no state for a reply.
 * `unused` are the states of all replies that look the same, without those that belong to
 * other replies of the chat.
 */
function missingReason(reply: ShownReply, unused: readonly ReplayState[], carried: ReadonlySet<string>): MissingReason {
  if (unused.length === 0) {
    return "not saved";
  }

  return unused.some((state) => fit(reply, state, carried) > 0) ? "ambiguous" : "no match";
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
