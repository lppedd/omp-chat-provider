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
 * What is left of a reply in a history without reasoning. A reply is recognized by this.
 */
interface VisibleReply {
  readonly text: string;
  readonly calls: ReadonlyArray<{ readonly id: string; readonly name: string }>;

  /**
   * The id of the last tool call before the reply. It tells short answers such as "Done."
   * apart, which have no id of their own.
   */
  readonly previousCall: string | undefined;

  /**
   * What the reply answers, see `ReplayState`.
   */
  readonly question: string;
  readonly afterCall: boolean;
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
  const visible = visibleReplies(earlier, reply.message.content).at(-1)!;
  const { question, afterCall } = visible;
  await store.save(conversation, replyKey(visible), { ...reply.state, question: question, afterCall: afterCall });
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
 *
 * A reply of another provider has no marker either.
 * So once a reply has one, those after it that have none are not looked up:
 * only the oldest replies in a request can lose theirs.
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
  const visible = visibleReplies(messages);
  const replies = messages
    .filter((message) => message.role === LanguageModelChatMessageRole.Assistant)
    .map((message, index): EarlierReply => ({ message: message, visible: visible[index]! }));
  const firstMarked = replies.findIndex((reply) => hasMarker(reply.message));
  const ours = replies.filter((reply, index) => firstMarked === -1 || index < firstMarked || hasMarker(reply.message));
  const alike = Map.groupBy(ours, (reply) => replyKey(reply.visible));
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
 * The ids of all replies whose reasoning a message carries.
 */
function replyIds(message: LanguageModelChatRequestMessage): ReadonlySet<string> {
  return new Set(message.content.flatMap((part) => thinkingState(part)?.reply ?? []));
}

/**
 * Whether a message lacks a state that describes all of it, and one from disk could help.
 */
function needsState(message: LanguageModelChatRequestMessage): boolean {
  return replyIds(message).size <= 1 && !hasMarker(message);
}

/**
 * Whether a message still has the marker that we gave the reply.
 */
function hasMarker(message: LanguageModelChatRequestMessage): boolean {
  return message.content.some((part) => markerState(part) !== undefined);
}

/**
 * Finds out which saved state belongs to which reply, for replies that look the same.
 *
 * While a chat is open, a message carries the id of its reply with its reasoning, so the
 * right state is certain. For the others, `matchByQuestion` decides.
 */
function matchStates(
  replies: readonly EarlierReply[],
  states: ReadonlyArray<ReplayState | undefined>,
): Map<LanguageModelChatRequestMessage, ReplayState> {
  const carried = new Set(replies.flatMap((reply) => [...replyIds(reply.message)]));
  const unnamed = replies.filter((reply) => replyIds(reply.message).size === 0);
  const remaining = states.filter((state) => state === undefined || !carried.has(state.reply));
  const byQuestion = matchByQuestion(unnamed, remaining);
  const matches = new Map<LanguageModelChatRequestMessage, ReplayState>();

  for (const reply of replies.filter((candidate) => needsState(candidate.message))) {
    const [id] = replyIds(reply.message);
    const state = id === undefined ? byQuestion.get(reply) : states.find((candidate) => candidate?.reply === id);

    if (state !== undefined) {
      matches.set(reply.message, state);
    }
  }

  return matches;
}

/**
 * Matches replies with the states that answered the same question.
 *
 * There are often more states than replies. When the user edits a message, or Copilot
 * compacts the chat, replies disappear from the history, but not from the disk. And the
 * requests of a subagent have the id of the chat that started it.
 *
 * Two kinds of states can belong to a reply although the question isn't the same:
 *
 * - Copilot can compact a chat in the middle of a turn. The last tool calls then stay
 *   without the question (live). For them and the answer after them, the ids of the calls,
 *   which are part of the file's name, have to do.
 * - Version 0.7.0 didn't save the question. Its states are older than all that have one.
 *
 * Of these, only as many as there are replies are used, see `matchByOrder`. The same
 * question comes last here, because it is the best proof and replaces the others.
 */
function matchByQuestion(
  replies: readonly EarlierReply[],
  states: ReadonlyArray<ReplayState | undefined>,
): Map<EarlierReply, ReplayState | undefined> {
  const saved = new Set(states.map((state) => state?.question));
  const firstFound = replies.findIndex((reply) => saved.has(reply.visible.question));
  const older = firstFound === -1 ? replies : replies.slice(0, firstFound);
  const byQuestion = Map.groupBy(replies, (reply) => reply.visible.question);
  return new Map([
    ...matchByOrder(
      older,
      states.filter((state) => state?.question === undefined),
    ),
    ...matchByOrder(
      replies.filter((reply) => reply.visible.afterCall),
      states.filter((state) => state?.afterCall),
    ),
    ...[...byQuestion].flatMap(([question, group]) =>
      matchByOrder(
        group,
        states.filter((state) => state?.question === question),
      ),
    ),
  ]);
}

/**
 * Matches replies and states in their order, because states are saved in the order of the chat.
 *
 * If there are more or fewer states than replies, none is matched. This happens when a
 * reply was not saved, because another provider wrote it or the disk was full, or when a
 * request was repeated. Wrong reasoning would be worse than none.
 */
function matchByOrder(
  replies: readonly EarlierReply[],
  states: ReadonlyArray<ReplayState | undefined>,
): Array<[EarlierReply, ReplayState | undefined]> {
  return replies.length === states.length ? replies.map((reply, index) => [reply, states[index]]) : [];
}

/**
 * What the history shows of each reply once its reasoning is gone, and last of the new
 * reply to it if there is one. `messages` must be the whole chat so far, because some
 * replies are only recognized by what is before them.
 *
 * `saveState` and `restoreStates` depend on this, once with the reply that OMP sent and
 * once with what VS Code made of it. If the two differ, the reasoning is not found.
 */
function visibleReplies(
  messages: readonly LanguageModelChatRequestMessage[],
  newReply?: readonly WireBlock[],
): VisibleReply[] {
  const replies: VisibleReply[] = [];
  let previousCall: string | undefined;
  let question = "";
  let afterCall = false;

  const add = (blocks: readonly WireBlock[]): void => {
    const calls = blocks
      .filter((block) => block.type === "toolCall")
      .map((block) => ({
        id: comparableCallId(String(block["id"])),
        name: String(block["name"]),
      }));
    afterCall ||= calls.length > 0;
    replies.push({
      text: blocks
        .filter((block) => block.type === "text")
        .map((block) => String(block["text"]))
        .join(""),
      calls: calls,
      previousCall: previousCall,
      question: question,
      afterCall: afterCall,
    });
    previousCall = calls.at(-1)?.id ?? previousCall;
  };

  for (const message of messages) {
    if (message.role === LanguageModelChatMessageRole.Assistant) {
      add(message.content.flatMap(visibleBlock));
    } else if (message.role === LanguageModelChatMessageRole.User) {
      const text = withoutWhitespace(textOf(message.content).replace(REMINDERS, ""));

      if (text !== "") {
        question = digest(text);
        afterCall = false;
      }
    }
  }

  if (newReply !== undefined) {
    add(newReply);
  }

  return replies;
}

/**
 * The name of the file for a reply and all that look the same. The ids of tool calls are
 * compared as `comparableCallId` explains.
 */
function replyKey(reply: VisibleReply): string {
  const { text, calls, previousCall } = reply;
  return digest([
    withoutWhitespace(text),
    calls.length > 0 ? calls.map((call) => [call.id, call.name]) : (previousCall ?? null),
  ]);
}

/**
 * VS Code may trim or wrap a text, which doesn't make it another one.
 */
function withoutWhitespace(text: string): string {
  return text.replace(/\s+/g, "");
}
