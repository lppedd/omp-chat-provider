import type { LanguageModelChatRequestMessage } from "vscode";
import type { WireBlock, WireMessage } from "../gateway/protocol.ts";
import type { ReplayState } from "./replay.ts";
import type { ReplyStore } from "./replyStore.ts";
import type { RequestLog } from "./requestLog.ts";
import type { FinishedReply } from "./response.ts";
import { LanguageModelChatMessageRole } from "vscode";
import { visibleBlock } from "./convert.ts";
import { markerState, thinkingState } from "./replay.ts";
import { digest } from "./replyStore.ts";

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
  earlier: readonly WireMessage[],
  conversation: string,
  store: ReplyStore,
): Promise<void> {
  const replies = [...earlier.filter((item) => item.role === "assistant"), reply.message];
  const visible = visibleReplies(replies.map((message) => message.content)).at(-1)!;
  await store.save(conversation, replyKey(visible), reply.state);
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
  const visible = visibleReplies(replies.map((reply) => reply.content.flatMap(visibleBlock)));
  const alike = new Map<string, LanguageModelChatRequestMessage[]>();

  for (const [index, message] of replies.entries()) {
    const key = replyKey(visible[index]!);
    alike.set(key, [...(alike.get(key) ?? []), message]);
  }

  const restored = await Promise.all(
    [...alike].map(async ([key, group]) => {
      const states = group.some(needsState) ? await store.find(conversation, key) : [];
      const matches = matchStates(group, states);

      if (states.length > 0) {
        const matched = new Set(matches.map(([message]) => message));
        const unnamed = group.filter((message) => needsState(message) && replyIds(message).size === 0);
        log.addUnmatched(unnamed.filter((message) => !matched.has(message)).length);
      }

      return matches;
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
 * right state is certain. The messages without an id get the remaining states in order,
 * because states are saved in the order of the chat.
 *
 * If there are more or fewer states than messages, those without an id get none.
 * This happens when a reply was not saved, because another provider wrote it or the disk
 * was full, or when a request was repeated. Wrong reasoning would be worse than none.
 */
function matchStates(
  messages: readonly LanguageModelChatRequestMessage[],
  states: ReadonlyArray<ReplayState | undefined>,
): Array<[LanguageModelChatRequestMessage, ReplayState]> {
  const carried = new Set(messages.flatMap((message) => [...replyIds(message)]));
  const unnamed = messages.filter((message) => replyIds(message).size === 0);
  const remaining = states.filter((state) => state === undefined || !carried.has(state.reply));
  const matches: Array<[LanguageModelChatRequestMessage, ReplayState]> = [];

  for (const message of messages.filter(needsState)) {
    const [id] = replyIds(message);
    const inOrder = unnamed.length === remaining.length ? remaining[unnamed.indexOf(message)] : undefined;
    const state = id === undefined ? inOrder : states.find((candidate) => candidate?.reply === id);

    if (state !== undefined) {
      matches.push([message, state]);
    }
  }

  return matches;
}

/**
 * What the history shows of each of these replies once their reasoning is gone. They must
 * be all replies of the chat so far, in order, because some are only recognized by the
 * tool call before them.
 *
 * Both functions above depend on this, once with the reply that OMP sent and once with
 * what VS Code made of it. If the two differ, the reasoning is not found.
 */
function visibleReplies(replies: ReadonlyArray<readonly WireBlock[]>): VisibleReply[] {
  let previousCall: string | undefined;

  return replies.map((blocks) => {
    const calls = blocks
      .filter((block) => block.type === "toolCall")
      .map((block) => ({ id: String(block["id"]), name: String(block["name"]) }));
    const reply = {
      text: blocks
        .filter((block) => block.type === "text")
        .map((block) => String(block["text"]))
        .join(""),
      calls: calls,
      previousCall: previousCall,
    };
    previousCall = calls.at(-1)?.id ?? previousCall;
    return reply;
  });
}

/**
 * The name of the file for a reply and all that look the same. Whitespace is ignored,
 * because VS Code may trim or wrap the text, which doesn't make it another reply.
 */
function replyKey(reply: VisibleReply): string {
  const { text, calls, previousCall } = reply;
  return digest([
    text.replace(/\s+/g, ""),
    calls.length > 0 ? calls.map((call) => [call.id, call.name]) : (previousCall ?? null),
  ]);
}
