import type { LanguageModelChatRequestMessage, LogOutputChannel } from "vscode";
import type { AssistantMessage, StreamEvent, StreamRequest } from "../gateway/protocol.ts";
import type { ReplayEntry, ReplayState } from "./replay.ts";
import type { MissingReason, RestoredStates } from "./savedStates.ts";
import { LanguageModelChatMessageRole } from "vscode";
import { describeError, isDebugging } from "../log.ts";
import { finiteNumber, isRecord, nonEmptyString } from "../shared.ts";
import { callId, CODEX_API } from "./codexHistory.ts";
import { FOREIGN_TURN } from "./convert.ts";
import { harnessOf } from "./host.ts";
import { isMarker, isOpaque, markerState, thinkingState, toEntry } from "./replay.ts";
import { digest } from "./replyStore.ts";

/**
 * Why a reply goes to the model without its thinking, with the words for the log.
 */
const MISSING_REASONS: Record<MissingReason, string> = {
  "not saved":
    "no saved thinking found. Possible causes: written by another provider or VS Code itself, ended with an error, text changed, or saved thinking deleted or from an older version.",
  "no match":
    "found a saved copy of an equal reply, but the messages before it are different or unknown. Possible causes: the copy belongs to a subagent or to a reply that is no longer in the chat, VS Code has changed or summarized the messages, or an older version saved it.",
  "ambiguous":
    "found a saved copy of an equal reply, but can't tell which reply it belongs to. Possible cause: the same message got the same answer twice.",
};

/**
 * Logs what happens to one request. A chat sends several, one after each tool call, and
 * requests of other chats, titles and commit messages can run at the same time.
 * Every message therefore has the number of its request, which is not a number of the chat.
 *
 * People paste logs into public issues. Never log the text of a chat, thinking, names or
 * input of tools, or the token. Only the error messages of providers, their reasons for
 * dropping thinking, and the `status` of tool calls are logged as they are.
 */
export class RequestLog {
  private readonly startedAt = Date.now();

  private answered = false;

  /**
   * `warned` has what a warning was already about: the keys of replies, and each unusual
   * `status` of tool calls. All requests share it, because later ones have the same again.
   */
  constructor(
    private readonly log: LogOutputChannel,
    private readonly number: number,
    private readonly warned: Set<string>,
  ) {}

  /**
   * Logs what goes to the gateway.
   *
   * Both harnesses send an id for the chat. Titles, commit messages and Copilot's separate
   * summaries have none (seen with VS Code 1.151.1).
   */
  request(request: StreamRequest, conversation: string | undefined, initiator: string = "unknown"): void {
    this.debug(() => {
      const { modelId, context, options } = request;
      const harness = harnessOf(initiator);
      return [
        `Sent to ${modelId}`,
        `effort ${options.disableReasoning === true ? "none" : (options.reasoning ?? "not set")}`,
        conversation === undefined
          ? `no chat id, from ${initiator}`
          : `${harness === undefined ? `from ${initiator}` : `${harness} harness`}, chat ${fingerprint(conversation)}`,
        `messages ${context.messages.length}`,
        `tools ${context.tools?.length ?? 0}`,
        ...(options.cacheRetention === "none" ? ["separate summary, not cached"] : []),
      ].join(", ");
    });
  }

  /**
   * Logs whether the model gets back the thinking of its earlier replies.
   *
   * First come the numbers of replies whose state VS Code has returned, was found on
   * disk, or is missing. Then follows what is sent for each reply: the same fingerprint
   * that `reply` has logged for it, `none` if the reply had no hidden data, or `missing`.
   *
   * Some of the missing ones were not even looked up on disk: all if the request has no chat
   * id, and else those with another provider's marker. And some never had any thinking,
   * because Copilot itself has written them. The message says so.
   * If others were looked up, but not found, `missingThinking` logs why.
   */
  history(
    messages: readonly LanguageModelChatRequestMessage[],
    restored: RestoredStates | undefined,
    request: StreamRequest,
    conversation: string | undefined,
  ): void {
    const replies = messages.filter((message) => message.role === LanguageModelChatMessageRole.Assistant);

    if (replies.length === 0) {
      return;
    }

    this.debug(() => {
      const returned = replies.filter((reply) =>
        reply.content.some((part) => markerState(part) ?? thinkingState(part)),
      );
      const found = replies.filter((reply) => !returned.includes(reply) && restored?.states.has(reply));
      const missing = replies.filter((reply) => !returned.includes(reply) && !found.includes(reply));
      const foreign = missing.filter((reply) => reply.content.some(isMarker)).length;
      const reason =
        missing.length > 0 && conversation === undefined
          ? ", can't be looked up without a chat id"
          : foreign > 0
            ? `, ${foreign} of them from another provider`
            : "";
      const byCopilot = restored?.byCopilot ?? 0;
      const added = byCopilot > 0 ? `, ${byCopilot} of them by Copilot itself` : "";
      const sent = request.context.messages.flatMap((message) => {
        if (message.role !== "assistant") {
          return [];
        }

        return message["provider"] === FOREIGN_TURN.provider ? ["missing"] : [hiddenData(message.content.map(toEntry))];
      });
      return `Earlier replies: ${replies.length} (from VS Code ${returned.length}, from disk ${found.length}, missing ${missing.length}${reason}${added}), fingerprints: ${sent.join(" ")}`;
    });

    if (restored !== undefined && restored.missing.size > 0) {
      this.missingThinking(replies, restored.missing, request.modelId, conversation);
    }
  }

  /**
   * Logs which replies go to the model without their thinking, because it was looked up, but
   * not found, and why. They are named by their place among all replies, as in the list of
   * fingerprints, unless one was empty and is not sent.
   *
   * It is a warning if it concerns a reply for the first time, and else a debug message,
   * because every later request of the chat has the same replies.
   * The model and the chat are named again, because the other messages about them are
   * usually hidden. Each reason has a line of its own, because the texts are long.
   *
   * A reply without a copy may never have had any thinking. Nobody knows that anymore.
   */
  private missingThinking(
    replies: readonly LanguageModelChatRequestMessage[],
    notFound: RestoredStates["missing"],
    modelId: string,
    conversation: string | undefined,
  ): void {
    const missing = replies.flatMap((reply, index) => {
      const entry = notFound.get(reply);
      return entry === undefined ? [] : [{ ...entry, place: index + 1 }];
    });
    const isNew = missing.some((reply) => !this.warned.has(reply.key));

    for (const reply of missing) {
      this.warned.add(reply.key);
    }

    const message = (): string => {
      const reasons = [...Map.groupBy(missing, (reply) => reply.reason)].map(([reason, group]) => {
        const places = group.map((reply) => reply.place).join(", ");
        return `\n    ${group.length === 1 ? "Reply" : "Replies"} ${places}: ${MISSING_REASONS[reason]}`;
      });
      return `Thinking is missing for ${missing.length} of ${replies.length} earlier replies (chat ${fingerprint(conversation)}, ${modelId})${reasons.join("")}`;
    };

    if (isNew) {
      this.log.warn(this.line(message()));
    } else {
      this.debug(message);
    }
  }

  /**
   * Logs when the model begins to answer. If a chat hangs and this is missing, the reply
   * never began.
   */
  event(event: StreamEvent): void {
    // OMP's own `start` is ignored too. It doesn't mean that the provider has answered.
    if (!this.answered && event.type !== "ignored") {
      this.answered = true;
      this.debug(() => `First answer after ${this.seconds()} s`);
    }
  }

  /**
   * Logs a complete reply. Its fingerprint should be in every later request of the chat.
   *
   * The account is OMP's number for it, if the gateway says which one it was. OMP doesn't
   * send Claude's thinking on to another account, so this explains why a model may not
   * get it.
   *
   * The `status` of tool calls is only there for a ChatGPT login, see `noteCallStatus`.
   */
  reply(message: AssistantMessage): void {
    const statuses = callStatuses(message);
    this.unusualStatus(message, statuses);
    this.debug(() => {
      const count = (...types: string[]): number =>
        message.content.filter((block) => types.includes(block.type)).length;
      const usage = isRecord(message["usage"]) ? message["usage"] : {};
      const tokens = (key: string): number => finiteNumber(usage[key]) ?? 0;
      const account = finiteNumber(message["credentialId"]);
      return [
        `Reply: ${String(message["stopReason"])} after ${this.seconds()} s`,
        `${message.provider}/${message.model}`,
        ...(account === undefined ? [] : [`account ${account}`]),
        `fingerprint ${hiddenData(message.content.map(toEntry))}`,
        `thinking blocks ${count("thinking", "redactedThinking")}`,
        `dropped thinking ${droppedThinking(message)}`,
        `tool calls ${count("toolCall")}${statuses.length === 0 ? "" : ` (${statuses.join(", ")})`}`,
        `input tokens ${tokens("input") + tokens("cacheRead") + tokens("cacheWrite")} (cached ${tokens("cacheRead")})`,
        `output tokens ${tokens("output")}`,
      ].join(", ");
    });
  }

  /**
   * Warns about tool calls of a ChatGPT login with another `status` than the usual one,
   * because then the workaround in `codexHistory.ts` may not help.
   *
   * It does so once for each such `status`, because all later replies probably have it too.
   * The debug message about each reply always has it.
   */
  private unusualStatus(message: AssistantMessage, statuses: readonly string[]): void {
    for (const status of statuses) {
      const key = `status ${status}`;

      if (status !== "completed" && !this.warned.has(key)) {
        this.warned.add(key);
        this.log.warn(
          this.line(
            `Unexpected status of tool calls from ${message.provider}/${message.model}: ${status} (expected completed). The model may lose its earlier thinking after such calls.`,
          ),
        );
      }
    }
  }

  /**
   * Logs that the user has stopped the reply.
   * `state` is what is saved of it, if anything. Its fingerprint should be in later requests,
   * like that of a complete reply.
   */
  cancelled(state?: ReplayState): void {
    this.debug(() => {
      const code = state === undefined ? "" : `, fingerprint ${hiddenData(state.entries)}`;
      return `Cancelled after ${this.seconds()} s${code}`;
    });
  }

  /**
   * Logs an error. The model is named again, because the debug messages are usually hidden.
   */
  failed(modelId: string, error: unknown): void {
    this.log.error(this.line(`Failed after ${this.seconds()} s, ${modelId}: ${describeError(error)}`));
  }

  private debug(message: () => string): void {
    if (isDebugging(this.log)) {
      this.log.debug(this.line(message()));
    }
  }

  private line(message: string): string {
    return `[chat request#${this.number}] ${message}`;
  }

  private seconds(): string {
    return ((Date.now() - this.startedAt) / 1000).toFixed(1);
  }
}

/**
 * How many blocks of earlier thinking the provider didn't give to the model for this reply,
 * with the provider's reasons. For example:
 *
 * ```
 * 3 (prefix_mismatch 2, model_mismatch 1)
 * ```
 *
 * The APIs of OpenAI and Claude can report it, and OMP passes it on with the reply.
 */
function droppedThinking(message: AssistantMessage): string {
  const reported = message["inputTransformations"];

  // This isn't 0, because either nothing was dropped or the provider doesn't report it.
  // We can't tell which, because OMP usually leaves out the list in both cases.
  if (!Array.isArray(reported)) {
    return "none reported";
  }

  // OpenAI calls such an entry `reasoning`, and Anthropic `thinking_dropped`.
  // Anthropic also lists thinking that the model did get, as `thinking_mismatch_allowed`.
  const dropped = reported
    .filter(isRecord)
    .filter((entry) => entry["type"] === "reasoning" || entry["type"] === "thinking_dropped");

  // The list can also have only thinking that the model did get.
  if (dropped.length === 0) {
    return "none reported";
  }

  const reasons = Map.groupBy(dropped, (entry) => nonEmptyString(entry["reason"]) ?? "unknown");
  const counts = [...reasons].map(([reason, entries]) => `${reason} ${entries.length}`);
  return `${dropped.length} (${counts.join(", ")})`;
}

/**
 * The `status` of the tool calls of a ChatGPT login, each value once. It is empty for other logins.
 *
 * Two values are not from ChatGPT:
 * - `none`: the call has no `status`.
 * - `unknown`: OMP's own copy of the items, which is the only place with the `status`, lacks
 *   the call. The next requests then say `completed`, but that is only a guess.
 */
function callStatuses(message: AssistantMessage): string[] {
  if (message.api !== CODEX_API) {
    return [];
  }

  const payload = message["providerPayload"];
  const items = isRecord(payload) && Array.isArray(payload["items"]) ? payload["items"].filter(isRecord) : [];
  const statuses = message.content
    .filter((block) => block.type === "toolCall")
    .map((call) => {
      const item = items.find((entry) => entry["type"] === "function_call" && entry["call_id"] === callId(call));
      return item === undefined ? "unknown" : (nonEmptyString(item["status"]) ?? "none");
    });
  return [...new Set(statuses)];
}

/**
 * A fingerprint of everything in a reply that VS Code doesn't show and that must return
 * unchanged: thinking, and the signatures of text and tool calls. `none` if there is nothing.
 */
function hiddenData(entries: readonly ReplayEntry[]): string {
  const hidden = entries.flatMap((entry) => {
    if (entry.block.type === "text") {
      const { length: _, ...rest } = entry.block;
      return Object.keys(rest).length > 1 ? [rest] : [];
    }

    return isOpaque(entry.block) ? [entry.block] : [];
  });
  return hidden.length === 0 ? "none" : fingerprint(hidden);
}

/**
 * A short code that is the same for the same value.
 */
function fingerprint(value: unknown): string {
  return digest(value).slice(0, 6);
}
