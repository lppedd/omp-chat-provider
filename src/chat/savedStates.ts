import type { LanguageModelChatRequestMessage } from "vscode";
import type { WireBlock } from "../gateway/protocol.ts";
import type { Harness } from "./host.ts";
import type { ReplayState } from "./replay.ts";
import type { ReplyStore } from "./replyStore.ts";
import type { RequestLog } from "./requestLog.ts";
import type { FinishedReply } from "./response.ts";
import { LanguageModelChatMessageRole } from "vscode";
import { textOf, visibleBlock } from "./convert.ts";
import { comparableCallId, isMarker, markerState, thinkingState } from "./replay.ts";
import { digest } from "./replyStore.ts";

/**
 * What Copilot itself writes among the user's messages, such as the list of deferred tools.
 * When it reopens a chat, that list moves to the end (live, VS Code 1.151.1), so no reply
 * can be recognized by it.
 */
const REMINDERS = /<system_reminder>.*?<\/system_reminder>/gs;

/**
 * The tags that Local chats put around what the user has typed, each on a line of its own:
 * `<prompt>` in Ask mode, and `<userRequest>` in Agent mode, or `<user_query>` for Grok
 * (live, VS Code 1.151.1).
 */
const OPENING_TAG = /^<(?:prompt|userRequest|user_query)>$/m;
const CLOSING_TAGS = /(?:<\/(?:prompt|userRequest|user_query)>\s*)+$/;

/**
 * What a reply is recognized by in a history without reasoning.
 */
interface VisibleReply {
  /**
   * The name of the file for the reply and all that look the same: a hash of its text and
   * tool calls. If it has none, the last one before it is used. That tells short answers
   * such as "Done." apart, which have no id of their own.
   */
  readonly key: string;

  /**
   * What the reply answers, see `ReplayState`.
   */
  readonly question: string;
  readonly afterCall: boolean;
}

/**
 * A reply in the history that VS Code sent.
 */
interface EarlierReply extends VisibleReply {
  readonly message: LanguageModelChatRequestMessage;

  /**
   * The ids of the replies whose reasoning the message carries, in thinking parts or a marker.
   */
  readonly ids: readonly string[];
}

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
  const { key, question, afterCall } = visibleReplies(earlier, harness, reply.message.content).at(-1)!;
  await store.save(conversation, key, { ...reply.state, question: question, afterCall: afterCall });
}

/**
 * Looks up the saved states of all replies, except those that arrive with a marker, which
 * already is the whole state, or is from another provider.
 *
 * The Copilot harness drops all markers.
 * In an open chat, it still sends the reasoning, but not the signatures of text.
 * In a chat that it has reopened, it sends neither.
 *
 * The Local harness leaves out all markers in Ask mode.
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
  const visible = visibleReplies(messages, harness);
  const replies = messages
    .filter((message) => message.role === LanguageModelChatMessageRole.Assistant)
    .map((message, index): EarlierReply => ({
      ...visible[index]!,
      message: message,
      ids: message.content.flatMap((part) => (thinkingState(part) ?? markerState(part))?.reply ?? []),
    }));
  const carried = new Set(replies.flatMap((reply) => reply.ids));
  // A marker that isn't ours can't be read, but proves that another provider wrote the reply.
  const unmarked = replies.filter((reply) => !reply.message.content.some(isMarker));
  const alike = Map.groupBy(unmarked, (reply) => reply.key);
  const restored = await Promise.all(
    [...alike].map(async ([key, group]) => {
      const states = await store.find(conversation, key);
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
 *
 * So there are four ways to match them, the surest first. What one of them has matched
 * stays, and no state is used twice: OpenAI's reasoning and messages have ids of their
 * own, which must not be sent twice.
 *
 * `carried` has the ids of the whole chat, because a reply with a marker may look different
 * now: Ask mode leaves out the tool call before it, which is part of the file's name.
 */
function matchStates(
  replies: readonly EarlierReply[],
  states: ReadonlyArray<ReplayState | undefined>,
  carried: ReadonlySet<string>,
): Map<LanguageModelChatRequestMessage, ReplayState> {
  const matches = new Map<LanguageModelChatRequestMessage, ReplayState>();

  // States are saved in the order of the chat. If there are more or fewer than replies, none
  // is matched, because wrong reasoning would be worse than none. This happens when a reply
  // was not saved, because another provider wrote it or the disk was full, or when a request
  // was repeated.
  const matchByOrder = (some: readonly EarlierReply[], candidates: ReadonlyArray<ReplayState | undefined>): void => {
    if (some.length !== candidates.length) {
      return;
    }

    for (const [index, reply] of some.entries()) {
      const state = candidates[index];

      if (state !== undefined && !matches.has(reply.message) && ![...matches.values()].includes(state)) {
        matches.set(reply.message, state);
      }
    }
  };

  // 1. A message with reasoning has the id of its reply. If it has several, no state fits.
  for (const reply of replies.filter((candidate) => candidate.ids.length > 0)) {
    matchByOrder(
      [reply],
      states.filter((state) => reply.ids.every((id) => id === state?.reply)),
    );
  }

  const unnamed = replies.filter((reply) => reply.ids.length === 0);
  const remaining = states.filter((state) => state === undefined || !carried.has(state.reply));

  // 2. The others are matched with the states that answered the same: the user's message
  // itself, or the results of tool calls after it. The two are told apart, because a summary
  // can replace the message, but not the tool calls after it (live). The state of the answer
  // after them must not go to an equal answer that the same words got later without a tool.
  for (const { question, afterCall } of unnamed) {
    const answersTheSame = (other: Partial<VisibleReply> | undefined): boolean =>
      other?.question === question && other.afterCall === afterCall;
    matchByOrder(unnamed.filter(answersTheSame), remaining.filter(answersTheSame));
  }

  // 3. Copilot can compact a chat in the middle of a turn. The last tool calls then stay
  // without the question (live). For them and the answer after them, the ids of the calls,
  // which are part of the file's name, have to do.
  matchByOrder(
    unnamed.filter((reply) => reply.afterCall),
    remaining.filter((state) => state?.afterCall),
  );

  // 4. Version 0.7.0 didn't save the question. Its states are older than all that have one.
  const firstNewer = unnamed.findIndex((reply) => remaining.some((state) => state?.question === reply.question));
  matchByOrder(
    firstNewer === -1 ? unnamed : unnamed.slice(0, firstNewer),
    remaining.filter((state) => state?.question === undefined),
  );
  return matches;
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
  harness: Harness | undefined,
  newReply?: readonly WireBlock[],
): VisibleReply[] {
  const replies: VisibleReply[] = [];
  let previousCall: string | undefined;
  let question = "";
  let afterCall = false;

  const add = (blocks: readonly WireBlock[]): void => {
    const text = blocks
      .filter((block) => block.type === "text")
      .map((block) => String(block["text"]))
      .join("");
    const calls = blocks
      .filter((block) => block.type === "toolCall")
      .map((block) => [comparableCallId(String(block["id"])), String(block["name"])] as const);
    afterCall ||= calls.length > 0;
    replies.push({
      key: digest([withoutWhitespace(text), calls.length > 0 ? calls : (previousCall ?? null)]),
      question: question,
      afterCall: afterCall,
    });
    previousCall = calls.at(-1)?.[0] ?? previousCall;
  };

  for (const message of messages) {
    if (message.role === LanguageModelChatMessageRole.Assistant) {
      add(message.content.flatMap(visibleBlock));
    } else if (message.role === LanguageModelChatMessageRole.User) {
      const text = withoutWhitespace(typedText(textOf(message.content), harness));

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
 * A user's message without what the harness adds, because it doesn't always add the same.
 *
 * In Ask mode, Local chats have tags only around the newest message (live). The user and
 * attached files can have such tags too. What follows the last one is the same with and
 * without those of VS Code.
 *
 * Copilot chats have reminders instead. They also start each message with its time, as
 * `<current_datetime>`. It must stay, because it tells equal messages apart.
 *
 * A request from neither harness is treated like one of a Copilot chat. If VS Code renames
 * the initiator, only Local chats then lose reasoning.
 */
function typedText(text: string, harness: Harness | undefined): string {
  return harness === "Local" ? text.split(OPENING_TAG).at(-1)!.replace(CLOSING_TAGS, "") : text.replace(REMINDERS, "");
}

/**
 * VS Code may trim or wrap a text, which doesn't make it another one.
 */
function withoutWhitespace(text: string): string {
  return text.replace(/\s+/g, "");
}
