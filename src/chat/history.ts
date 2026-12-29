/**
 * What VS Code's history still shows of the earlier replies once their reasoning is gone.
 *
 * `savedStates.ts` finds the saved copy of a reply by this. The two harnesses change the
 * history in different ways, so everything here that depends on their wording was seen with
 * VS Code 1.151.1.
 */
import type { LanguageModelChatRequestMessage } from "vscode";
import type { WireBlock } from "../gateway/protocol.ts";
import type { Harness } from "./host.ts";
import type { ReplayState } from "./replay.ts";
import type { ReplyStore } from "./replyStore.ts";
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
 * The tags that Local chats put around what the user has typed, each on a line of its own:
 * `<prompt>` in Ask mode, and `<userRequest>` in Agent mode, or `<user_query>` for Grok
 * (live, VS Code 1.151.1).
 */
const OPENING_TAG = /^<(?:prompt|userRequest|user_query)>$/m;
const CLOSING_TAGS = /(?:<\/(?:prompt|userRequest|user_query)>\s*)+$/;

/**
 * The messages with which VS Code replaces what it has summarized (live, VS Code 1.151.1).
 * The Local harness has only what `SUMMARY_IN_REPLY` finds in the model's reply.
 * The Copilot harness first repeats what the user wrote, and then has the whole reply.
 * What the user wrote can have the same words, so the last ones count.
 */
const LOCAL_SUMMARY = /^\s*<conversation-summary>(.*)<\/conversation-summary>/s;
const COPILOT_SUMMARY =
  /^(?:Some of the|The) conversation history has been summarized.*<\/user_message>\s*Here is a summary of the prior context:\s*<summary>(.*)<\/summary>/s;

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
 * How many messages before a reply are saved with it, and compared. Ask mode leaves out tool
 * calls, so after a turn with more of them, there would be nothing left to compare.
 */
const PAST_LENGTH = 100;

/**
 * What the items of a past start with, before the hash of the message.
 */
const USER = "user ";
const REPLY = "reply ";
const REPLY_WITH_CALLS = "calls ";

/**
 * A reply in the history that VS Code sent.
 */
export interface EarlierReply {
  readonly message: LanguageModelChatRequestMessage;

  /**
   * The ids of the replies whose reasoning the message carries, in thinking parts or a marker.
   */
  readonly ids: readonly string[];

  /**
   * The name of the file for the reply and all that look the same, see `replyKey`.
   */
  readonly key: string;
  readonly hasCalls: boolean;

  /**
   * The messages before the reply, see `ReplayState`.
   */
  readonly past: readonly string[];
}

/**
 * Finds out what each reply in the history is recognized by, and what comes before the next
 * one. `messages` must be the whole chat so far, because replies that look the same are only
 * told apart by what is before them.
 *
 * `saveState` and `restoreStates` depend on this and on `replyKey`, once with the reply that
 * OMP sent and once with what VS Code made of it. If the two differ, the reasoning is not found.
 */
export async function readHistory(
  messages: readonly LanguageModelChatRequestMessage[],
  conversation: string,
  harness: Harness | undefined,
  store: ReplyStore,
): Promise<{ replies: EarlierReply[]; past: string[] }> {
  const replies: EarlierReply[] = [];
  let past: string[] = [];

  for (const message of messages) {
    if (message.role === LanguageModelChatMessageRole.Assistant) {
      const blocks = message.content.flatMap(visibleBlock);
      const key = replyKey(blocks);
      const hasCalls = blocks.some((block) => block.type === "toolCall");
      replies.push({
        message: message,
        ids: message.content.flatMap((part) => (thinkingState(part) ?? markerState(part))?.reply ?? []),
        key: key,
        hasCalls: hasCalls,
        past: past,
      });
      past = [...past, (hasCalls ? REPLY_WITH_CALLS : REPLY) + shortDigest(key)];
    } else if (message.role === LanguageModelChatMessageRole.User) {
      const text = textOf(message.content);
      const typed = typedText(text, harness);
      // A summary replaces the beginning of the chat, so no reply comes before it. If one does,
      // the user has written a message that looks like a summary.
      const summary = replies.length === 0 ? summaryFile(text, harness) : undefined;

      if (summary !== undefined) {
        past = summarizedPast(await store.find(conversation, summary), harness);
      } else if (typed.trim() !== "") {
        past = [...past, USER + shortDigest(withoutWhitespace(typed))];
      }
    }

    past = past.slice(-PAST_LENGTH);
  }

  return { replies: replies, past: past };
}

/**
 * The part of a past that is the same in all modes of a chat.
 *
 * Ask mode leaves out all tool calls, so they don't count if the history has none.
 * It also has attached files in a message of their own, but only once there is a newer
 * message, and it lacks the message with which Agent mode starts a chat (all live, VS Code
 * 1.151.1). So of several messages of the user in a row, only the last one counts.
 */
export function comparablePast(past: readonly string[], showsCalls: boolean): string[] {
  const shown = past.filter((item) => showsCalls || !isReplyWithCalls(item));
  return shown.filter((item, index) => !(isUser(item) && isUser(shown[index + 1])));
}

export function isUser(item: string | undefined): boolean {
  return item?.startsWith(USER) === true;
}

export function isReplyWithCalls(item: string): boolean {
  return item.startsWith(REPLY_WITH_CALLS);
}

/**
 * The messages that a summary has replaced, or none if they aren't known. `copies` are the
 * saved copies of the summary.
 *
 * The model wrote the summary in a request of this chat, so it was saved like any reply. The
 * past of its copy ends with the request for it. If several summaries have the same text,
 * nothing tells which of them this one is.
 *
 * The Copilot harness replaces everything before that request.
 * The Local harness only does so if the current turn had one reply. If it had more, the last
 * one still follows the summary, and if it had none, the user's message does
 * (`resolveSummaryAnchorRoundId` in `backgroundSummarizer.ts`).
 */
function summarizedPast(copies: readonly ReplayState[], harness: Harness | undefined): string[] {
  const past = copies.length === 1 ? (copies[0]!.past ?? []).slice(0, -1) : [];
  const repliesOfTurn = past.length - 1 - past.findLastIndex(isUser);
  return harness === "Local" && repliesOfTurn !== 1 ? past.slice(0, -1) : past;
}

/**
 * The name of the file with the copy of a summary, or `undefined` if the text of a user's
 * message isn't one.
 */
function summaryFile(text: string, harness: Harness | undefined): string | undefined {
  if (harness === "Local") {
    const summary = LOCAL_SUMMARY.exec(text)?.[1];
    return summary === undefined ? undefined : summaryKey(summary);
  }

  const reply = COPILOT_SUMMARY.exec(typedText(text, harness))?.[1];
  return reply === undefined ? undefined : replyKey([{ type: "text", text: reply }]);
}

/**
 * The name of the file for a reply and all that look the same. The ids of tool calls are
 * compared as `comparableCallId` explains.
 */
export function replyKey(blocks: readonly WireBlock[]): string {
  const calls = blocks
    .filter((block) => block.type === "toolCall")
    .map((block) => [comparableCallId(String(block["id"])), String(block["name"])]);
  return digest([withoutWhitespace(writtenText(blocks)), calls.length > 0 ? calls : null]);
}

/**
 * The name of a second file for a reply that contains a summary, or `undefined` for others.
 * Copilot Chat only keeps the summary, so the first file wouldn't be found.
 */
export function replySummaryKey(blocks: readonly WireBlock[]): string | undefined {
  const summary = SUMMARY_IN_REPLY.exec(writtenText(blocks))?.[1];
  return summary === undefined ? undefined : summaryKey(summary);
}

function summaryKey(summary: string): string {
  return digest(["summary", withoutWhitespace(summary.replace(SUMMARY_HINT, ""))]);
}

function writtenText(blocks: readonly WireBlock[]): string {
  return blocks
    .filter((block) => block.type === "text")
    .map((block) => String(block["text"]))
    .join("");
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
function shortDigest(value: string): string {
  return digest(value).slice(0, 8);
}

/**
 * VS Code may trim or wrap a text, which doesn't make it another one.
 */
function withoutWhitespace(text: string): string {
  return text.replace(/\s+/g, "");
}
