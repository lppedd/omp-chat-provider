/**
 * What VS Code's history shows of the model's replies, even once their reasoning is gone.
 *
 * `savedStates.ts` files the saved copy of a reply by this, and finds it again.
 * The two harnesses change the history in different ways, so everything here that depends on
 * their wording was seen with VS Code 1.151.1.
 */
import type { LanguageModelChatRequestMessage } from "vscode";
import type { Harness } from "./host.ts";
import type { ReplayState } from "./replay.ts";
import type { ReplyStore } from "./replyStore.ts";
import { LanguageModelChatMessageRole, LanguageModelToolCallPart } from "vscode";
import { callsOf, textOf } from "./convert.ts";
import { comparableCallId, markerState, thinkingState } from "./replay.ts";
import { digest } from "./replyStore.ts";

/**
 * What Copilot itself writes among the user's messages, such as the list of deferred tools.
 * When it reopens a chat, that list moves to the end (live, VS Code 1.151.1), so no reply
 * can be recognized by it.
 */
const REMINDERS = /<system_reminder>.*?<\/system_reminder>/gs;

/**
 * How Copilot starts what the user writes.
 * The time is exact to the millisecond, so it proves that two messages are the same one.
 * Only messages that the user sends during a turn have none (live, VS Code 1.151.1).
 */
const TIME = "<current_datetime>";

/**
 * The tags that Local chats put around what the user has typed, each on a line of its own:
 * `<prompt>` in Ask mode, and `<userRequest>` in Agent mode, or `<user_query>` for Grok
 * (live, VS Code 1.151.1).
 */
const OPENING_TAG = /^<(?:prompt|userRequest|user_query)>$/m;
const CLOSING_TAGS = /(?:<\/(?:prompt|userRequest|user_query)>\s*)+$/;

/**
 * The messages with which VS Code replaces what it has summarized (live, VS Code 1.151.1).
 * The Local harness only has the part of the model's reply that `SUMMARY_IN_REPLY` finds.
 * The Copilot harness first repeats what the user wrote, and then has the whole reply.
 * What the user wrote can have the same words, so the last ones count.
 */
const LOCAL_SUMMARY = /^\s*<conversation-summary>(.*)<\/conversation-summary>/s;
const COPILOT_SUMMARY =
  /^(?:Some of the|The) conversation history has been summarized.*Here is a summary of the prior context:\s*<summary>(.*)<\/summary>/s;

/**
 * What Copilot Chat takes for the summary in a reply (`extractSummary`). The first tag
 * counts, wherever it is, and the closing one can be missing.
 */
const SUMMARY_IN_REPLY = /<summary>(.*?)(?:<\/summary>|$)/s;

/**
 * What Copilot Chat adds to a summary: where to find the whole chat. The reply didn't have
 * it, unless the model has repeated it from the summary before.
 */
const SUMMARY_HINT = /If you need specific details from before compaction.*/s;

/**
 * The message with which the Copilot harness says that something in the background is done,
 * such as a subagent (live, VS Code 1.151.1).
 * It must be the whole message, because the user can write this tag too.
 * What they write starts with `TIME`, except during a turn.
 */
const NOTIFICATION = /^\s*<system_notification>.*<\/system_notification>\s*$/s;

/**
 * The tools that the Copilot harness calls itself after a notification (live for `read_agent`
 * and `read_bash`, source for `read_powershell`, VS Code 1.151.1).
 */
const READ_TOOLS = /^read_(?:agent|bash|powershell)$/;

/**
 * The id of a tool call that the Copilot harness has added itself (live, VS Code 1.151.1).
 * The ids of models usually look different, such as `call_1` or `toolu_1`.
 * So if a model answers a notification itself, its call isn't taken for one of Copilot's.
 * Only for Cursor's models, OMP can make up such an id too (source).
 */
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/**
 * How long a trail is: a reply and up to 100 messages before it.
 * Ask mode leaves out tool calls, so after a turn with more of them, there would be nothing
 * left to compare.
 */
const TRAIL_LENGTH = 101;

/**
 * What the items of a trail start with, before the hash of the message. `USER` fits all
 * messages of the user.
 */
const USER = "user ";
const USER_WITH_TIME = "user at ";
const REPLY = "reply ";
const REPLY_WITH_CALLS = "calls ";

/**
 * A reply of the model as VS Code shows it.
 */
export interface ShownReply {
  readonly message: LanguageModelChatRequestMessage;

  /**
   * The ids of the replies whose reasoning the message carries, in thinking parts or a marker.
   */
  readonly ids: ReadonlySet<string>;

  /**
   * The name of the file with the saved copy, see `fileName`.
   */
  readonly file: string;

  /**
   * The messages up to this reply, see `ReplayState`.
   */
  readonly trail: readonly string[];
}

/**
 * Finds out what each reply in the history is recognized by. `messages` must be the whole
 * chat so far, because replies that look the same are only told apart by what is before them.
 */
export async function readHistory(
  messages: readonly LanguageModelChatRequestMessage[],
  conversation: string,
  harness: Harness | undefined,
  store: ReplyStore,
): Promise<ShownReply[]> {
  const replies: ShownReply[] = [];
  let trail: string[] = [];

  for (const message of messages) {
    const text = textOf(message.content);

    if (message.role === LanguageModelChatMessageRole.Assistant) {
      const calls = callsOf(message.content).map((call) => [comparableCallId(call.callId), call.name]);
      trail.push((calls.length > 0 ? REPLY_WITH_CALLS : REPLY) + shortDigest([withoutWhitespace(text), calls]));
      replies.push({
        message: message,
        ids: new Set(message.content.flatMap((part) => (thinkingState(part) ?? markerState(part))?.reply ?? [])),
        file: fileName(text, calls),
        trail: trail.slice(-TRAIL_LENGTH),
      });
    } else if (message.role === LanguageModelChatMessageRole.User) {
      const typed = withoutWhitespace(typedText(text, harness));
      // A summary replaces the beginning of the chat, so no reply comes before it. If one does,
      // the user has written a message that looks like a summary.
      const summary = replies.length === 0 ? summaryIn(text, harness) : undefined;

      if (summary !== undefined) {
        trail = summarizedTrail(await store.find(conversation, fileName(summary)), harness);
      } else if (typed !== "") {
        trail.push((typed.startsWith(TIME) ? USER_WITH_TIME : USER) + shortDigest(typed));
      }
    }
  }

  return replies;
}

/**
 * Whether the Copilot harness has written a reply itself.
 *
 * When a subagent or a command in the background is done, it adds a notification, a tool
 * call that reads the result, and that result (live, VS Code 1.151.1).
 * The call looks like a reply of the model, but it never had any thinking.
 *
 * `messages` must come from the Copilot harness, because no other adds such calls.
 */
export function isByCopilot(
  reply: LanguageModelChatRequestMessage,
  messages: readonly LanguageModelChatRequestMessage[],
): boolean {
  const [call, ...others] = reply.content;
  const before = messages[messages.indexOf(reply) - 1];
  return (
    call instanceof LanguageModelToolCallPart &&
    others.length === 0 &&
    READ_TOOLS.test(call.name) &&
    UUID.test(call.callId) &&
    NOTIFICATION.test(textOf(before?.content ?? []))
  );
}

/**
 * The part of a trail that is the same in all modes of a chat.
 *
 * Ask mode leaves out all tool calls, so they don't count if the history has none.
 * It also has attached files in a message of their own, but only once there is a newer
 * message, and it lacks the message with which Agent mode starts a chat (all live, VS Code
 * 1.151.1). So of several messages of the user in a row, only the last one counts.
 */
export function comparableTrail(trail: readonly string[], showsCalls: boolean): string[] {
  const shown = trail.filter((item) => showsCalls || !isReplyWithCalls(item));
  return shown.filter((item, index) => !(isUser(item) && isUser(shown[index + 1])));
}

export function isUser(item: string | undefined): boolean {
  return item?.startsWith(USER) === true;
}

/**
 * Whether an item is a message of the user that can't be in another chat, unless one of the
 * two chats is a fork.
 */
export function isUserWithTime(item: string | undefined): boolean {
  return item?.startsWith(USER_WITH_TIME) === true;
}

export function isReplyWithCalls(item: string | undefined): boolean {
  return item?.startsWith(REPLY_WITH_CALLS) === true;
}

/**
 * The messages that a summary has replaced, or none if they aren't known. `copies` are the
 * saved copies of the summary.
 *
 * The model wrote the summary in a request of this chat, so it was saved like any reply. Its
 * trail ends with the request for it and the summary itself. If several summaries have the
 * same text, nothing tells which of them this one is.
 *
 * The Copilot harness replaces everything before that request.
 * The Local harness only does so if the current turn had one reply. If it had more, the last
 * one still follows the summary, and if it had none, the user's message does
 * (`resolveSummaryAnchorRoundId` in `backgroundSummarizer.ts`).
 */
function summarizedTrail(copies: readonly ReplayState[], harness: Harness | undefined): string[] {
  const trail = copies.length === 1 ? (copies[0]!.trail ?? []).slice(0, -2) : [];
  const repliesOfTurn = trail.length - 1 - trail.findLastIndex(isUser);
  return harness === "Local" && repliesOfTurn !== 1 ? trail.slice(0, -1) : trail;
}

/**
 * The reply in which the model wrote a summary, as far as VS Code has kept it, or
 * `undefined` if a user's message isn't a summary.
 */
function summaryIn(text: string, harness: Harness | undefined): string | undefined {
  if (harness === "Local") {
    const summary = LOCAL_SUMMARY.exec(text)?.[1];
    return summary === undefined ? undefined : `<summary>${summary}`;
  }

  return COPILOT_SUMMARY.exec(text)?.[1];
}

/**
 * The name of the file for a reply and all that look the same.
 * If a reply contains a summary, only that counts, because Copilot Chat drops the rest.
 * Replies that differ in the rest are told apart by their trails.
 */
function fileName(text: string, calls: readonly string[][] = []): string {
  const summary = SUMMARY_IN_REPLY.exec(text)?.[1] ?? text;
  return digest([withoutWhitespace(summary.replace(SUMMARY_HINT, "")), calls.length > 0 ? calls : null]);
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
 * Enough of a hash to tell the messages of one chat apart.
 */
function shortDigest(value: unknown): string {
  return digest(value).slice(0, 8);
}

/**
 * VS Code may trim or wrap a text, which doesn't make it another one.
 */
function withoutWhitespace(text: string): string {
  return text.replace(/\s+/g, "");
}
