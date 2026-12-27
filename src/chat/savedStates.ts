import type { LanguageModelChatRequestMessage } from "vscode";
import type { WireBlock } from "../gateway/protocol.ts";
import type { ReplayState } from "./replay.ts";
import type { ReplyStore } from "./replyStore.ts";
import type { RequestLog } from "./requestLog.ts";
import type { FinishedReply } from "./response.ts";
import { LanguageModelChatMessageRole } from "vscode";
import { visibleBlock } from "./convert.ts";
import { comparableCallId, markerState, thinkingState } from "./replay.ts";
import { digest } from "./replyStore.ts";

/**
 * Where Copilot puts its own notes to the model among the user's messages, such as the
 * list of deferred tools. After a restart, that list is at another place in the chat.
 */
const REMINDERS = /<system_reminder>.*?<\/system_reminder>/gs;

/**
 * What the history always shows of a message.
 */
interface VisibleMessage {
  readonly role: LanguageModelChatMessageRole;
  readonly blocks: readonly WireBlock[];
}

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
   * The fingerprint of the user's message that it answers, see `ReplayState.question`.
   */
  readonly question: string | undefined;
}

/**
 * A reply of the history, with the fingerprint of the message that it answers.
 */
interface AnsweredMessage {
  readonly message: LanguageModelChatRequestMessage;
  readonly question: string | undefined;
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
  const answer = {
    role: LanguageModelChatMessageRole.Assistant,
    blocks: reply.message.content,
  };
  const visible = visibleReplies([...earlier.map(visibleMessage), answer]).at(-1)!;
  await store.save(conversation, replyKey(visible), { ...reply.state, question: visible.question });
}

/**
 * Looks up the saved states of all replies, except those that arrive with a marker, which
 * already is the whole state.
 *
 * Only the Copilot harness drops the markers. In an open chat, it still sends the
 * reasoning, but not the signatures of text. In a chat that it has reopened, it sends neither.
 * If a message carries the reasoning of several replies, no saved state describes it, so
 * there is no lookup and `inPartOrder` uses what is there.
 */
export async function restoreStates(
  messages: readonly LanguageModelChatRequestMessage[],
  conversation: string,
  store: ReplyStore,
  log: RequestLog,
): Promise<RestoredStates> {
  const replies = messages.filter((message) => message.role === LanguageModelChatMessageRole.Assistant);
  const visible = visibleReplies(messages.map(visibleMessage));
  const answers = replies.map((message, index) => ({
    message: message,
    question: visible[index]!.question,
  }));
  const alike = Map.groupBy(answers, (_answer, index) => replyKey(visible[index]!));
  const restored = await Promise.all(
    [...alike].map(async ([key, group]) => {
      const states = group.some((answer) => needsState(answer.message)) ? await store.find(conversation, key) : [];
      const matches = matchStates(group, states);

      if (states.length > 0) {
        const unnamed = group
          .map((answer) => answer.message)
          .filter((message) => needsState(message) && replyIds(message).size === 0);
        log.addUnmatched(unnamed.filter((message) => !matches.has(message)).length);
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
  return replyIds(message).size <= 1 && !message.content.some((part) => markerState(part) !== undefined);
}

/**
 * Finds out which saved state belongs to which message, for messages that look the same.
 *
 * While a chat is open, a message carries the id of its reply with its reasoning, so the
 * right state is certain. For the messages without an id, `matchByQuestion` decides.
 */
function matchStates(
  answers: readonly AnsweredMessage[],
  states: ReadonlyArray<ReplayState | undefined>,
): Map<LanguageModelChatRequestMessage, ReplayState> {
  const carried = new Set(answers.flatMap((answer) => [...replyIds(answer.message)]));
  const unnamed = answers.filter((answer) => replyIds(answer.message).size === 0);
  const remaining = states.filter((state) => state === undefined || !carried.has(state.reply));
  const byQuestion = matchByQuestion(unnamed, remaining);
  const matches = new Map<LanguageModelChatRequestMessage, ReplayState>();

  for (const { message } of answers.filter((answer) => needsState(answer.message))) {
    const [id] = replyIds(message);
    const state = id === undefined ? byQuestion.get(message) : states.find((candidate) => candidate?.reply === id);

    if (state !== undefined) {
      matches.set(message, state);
    }
  }

  return matches;
}

/**
 * Matches messages that carry no id with the states of answers to the same user message.
 *
 * When the user edits or repeats a message, its old answer disappears from the chat, but
 * the state stays on disk. Copilot starts every user message with the time, so the state
 * of the old answer belongs to a message that is gone. If the same message was really
 * sent again, the newest state is the one of the answer that is left.
 *
 * The other messages are matched by order with the states that don't say what they
 * answer, which are those from version 0.7.0 and older. If not a single message was
 * found, Copilot has probably changed them all, so then all states are matched by order.
 */
function matchByQuestion(
  answers: readonly AnsweredMessage[],
  states: ReadonlyArray<ReplayState | undefined>,
): Map<LanguageModelChatRequestMessage, ReplayState | undefined> {
  const saved = new Set(states.map((state) => state?.question));
  const found = new Set(answers.map((answer) => answer.question).filter((question) => saved.has(question)));
  found.delete(undefined);
  const byQuestion = [...found].flatMap((question) => {
    const group = answers.filter((answer) => answer.question === question);
    const own = states.filter((state) => state?.question === question);
    return matchByOrder(group, group.length === 1 ? own.slice(-1) : own);
  });
  const byOrder = matchByOrder(
    answers.filter((answer) => !found.has(answer.question)),
    states.filter((state) => state?.question === undefined || found.size === 0),
  );
  return new Map([...byQuestion, ...byOrder]);
}

/**
 * Matches messages and states in their order, because states are saved in the order of
 * the chat.
 *
 * If there are more or fewer states than messages, none is matched. This happens when a
 * reply was not saved, because another provider wrote it or the disk was full, or when a
 * request was repeated. Wrong reasoning would be worse than none.
 */
function matchByOrder(
  answers: readonly AnsweredMessage[],
  states: ReadonlyArray<ReplayState | undefined>,
): Array<[LanguageModelChatRequestMessage, ReplayState | undefined]> {
  return answers.length === states.length ? answers.map((answer, index) => [answer.message, states[index]]) : [];
}

/**
 * The part of a message that `visibleReplies` looks at.
 */
function visibleMessage(message: LanguageModelChatRequestMessage): VisibleMessage {
  return {
    role: message.role,
    blocks: message.content.flatMap(visibleBlock),
  };
}

/**
 * What the history shows of each reply once its reasoning is gone. `messages` must be the
 * whole chat so far, because some replies are only recognized by what comes before them.
 *
 * Both functions above depend on this, once with the reply that OMP sent and once with
 * what VS Code made of it. If the two differ, the reasoning is not found.
 */
function visibleReplies(messages: readonly VisibleMessage[]): VisibleReply[] {
  const replies: VisibleReply[] = [];
  let previousCall: string | undefined;
  let question: string | undefined;

  for (const { role, blocks } of messages) {
    const text = blocks
      .filter((block) => block.type === "text")
      .map((block) => String(block["text"]))
      .join("");

    if (role === LanguageModelChatMessageRole.User) {
      question = questionId(text) ?? question;
    } else if (role === LanguageModelChatMessageRole.Assistant) {
      const calls = blocks
        .filter((block) => block.type === "toolCall")
        .map((block) => ({
          id: comparableCallId(String(block["id"])),
          name: String(block["name"]),
        }));
      replies.push({
        text: text,
        calls: calls,
        previousCall: previousCall,
        question: question,
      });
      previousCall = calls.at(-1)?.id ?? previousCall;
    }
  }

  return replies;
}

/**
 * The fingerprint of a user message, or `undefined` if the user wrote nothing in it. That
 * is so for the results of tools and for Copilot's reminders.
 */
function questionId(text: string): string | undefined {
  const written = withoutWhitespace(text.replace(REMINDERS, ""));
  return written === "" ? undefined : digest(written);
}

/**
 * VS Code may trim or wrap a text, which doesn't make it another one.
 */
function withoutWhitespace(text: string): string {
  return text.replace(/\s+/g, "");
}

/**
 * The name of the file for a reply and all that look the same. The ids of
 * tool calls are compared as `comparableCallId` explains.
 */
function replyKey(reply: VisibleReply): string {
  const { text, calls, previousCall } = reply;
  return digest([
    withoutWhitespace(text),
    calls.length > 0 ? calls.map((call) => [call.id, call.name]) : (previousCall ?? null),
  ]);
}
