import type { LanguageModelChatRequestMessage, LogOutputChannel } from "vscode";
import type { AssistantMessage, StreamEvent, StreamRequest } from "../gateway/protocol.ts";
import type { ReplayEntry, ReplayState } from "./replay.ts";
import type { RestoredStates } from "./savedStates.ts";
import { LanguageModelChatMessageRole } from "vscode";
import { describeError, isDebugging } from "../log.ts";
import { finiteNumber, isRecord } from "../shared.ts";
import { FOREIGN_TURN } from "./convert.ts";
import { harnessOf } from "./host.ts";
import { isOpaque, markerState, thinkingState, toEntry } from "./replay.ts";
import { digest } from "./replyStore.ts";

/**
 * Logs what happens to one request. A chat sends several, one after each tool call, and
 * requests of other chats, titles and commit messages can run at the same time.
 * Every message therefore has the number of its request, which is not a number of the chat.
 *
 * People paste logs into public issues. Never log the text of a chat, thinking, names or
 * input of tools, or the token. Only the error message of a provider is logged as it is.
 */
export class RequestLog {
  private readonly startedAt = Date.now();

  private answered = false;
  private unmatched = 0;

  constructor(
    private readonly log: LogOutputChannel,
    private readonly number: number,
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
   * Counts replies that got no state although some were found on disk, because it isn't
   * certain which one is theirs, see `matchStates`. `history` logs them.
   */
  addUnmatched(count: number): void {
    this.unmatched += count;
  }

  /**
   * Logs whether the model gets back the thinking of its earlier replies.
   *
   * First come the numbers of replies whose state VS Code has returned, was found on
   * disk, or is missing. Then follows what is sent for each reply: the same fingerprint
   * that `reply` has logged for it, `none` if the reply had no hidden data, or `missing`.
   */
  history(
    messages: readonly LanguageModelChatRequestMessage[],
    restored: RestoredStates | undefined,
    request: StreamRequest,
  ): void {
    const replies = messages.filter((message) => message.role === LanguageModelChatMessageRole.Assistant);

    if (replies.length === 0) {
      return;
    }

    this.debug(() => {
      const returned = replies.filter((reply) =>
        reply.content.some((part) => markerState(part) ?? thinkingState(part)),
      );
      const found = replies.filter((reply) => !returned.includes(reply) && restored?.has(reply));
      const missing = replies.length - returned.length - found.length;
      const reason = this.unmatched > 0 ? `, no certain match on disk for ${this.unmatched}` : "";
      const sent = request.context.messages.flatMap((message) => {
        if (message.role !== "assistant") {
          return [];
        }

        return message["provider"] === FOREIGN_TURN.provider ? ["missing"] : [hiddenData(message.content.map(toEntry))];
      });
      return `Earlier replies: ${replies.length} (from VS Code ${returned.length}, from disk ${found.length}, missing ${missing}${reason}), fingerprints: ${sent.join(" ")}`;
    });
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
   */
  reply(message: AssistantMessage): void {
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
        `tool calls ${count("toolCall")}`,
        `input tokens ${tokens("input") + tokens("cacheRead") + tokens("cacheWrite")} (cached ${tokens("cacheRead")})`,
        `output tokens ${tokens("output")}`,
      ].join(", ");
    });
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
