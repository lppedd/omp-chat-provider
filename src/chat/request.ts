import type { LanguageModelChatRequestMessage, ProvideLanguageModelChatResponseOptions } from "vscode";
import type { StreamRequest } from "../gateway/protocol.ts";
import type { OmpModel } from "./models.ts";
import type { ReplayState } from "./replay.ts";
import { createHash, randomUUID } from "node:crypto";
import { LanguageModelChatMessageRole, LanguageModelChatToolMode } from "vscode";
import { nonEmptyString, positiveInteger, withoutUndefined } from "../shared.ts";
import { isSeparateSummary } from "./compaction.ts";
import { convertMessages } from "./convert.ts";
import { withoutCopilotMentions } from "./copilotMentions.ts";
import { type Harness, type HostRequestOptions, harnessOf } from "./host.ts";
import { NO_THINKING } from "./models.ts";
import { markerState } from "./replay.ts";

/**
 * Builds the request for `POST /v1/pi/stream` from what VS Code passes to the provider.
 *
 * Copilot's requests for a summary keep their model, tools and effort, because a change
 * would make the prompt cache useless. Only those that cannot use the cache anyway are
 * kept out of it.
 *
 * `name` is what tells this chat from others, `conversationId` or `localChatName`.
 * `restored` has the states that `restoreStates` has found.
 * `removeCopilotMentions` is the user's setting for `withoutCopilotMentions`.
 */
export function buildRequest(
  model: OmpModel,
  messages: readonly LanguageModelChatRequestMessage[],
  options: ProvideLanguageModelChatResponseOptions,
  name: string | undefined,
  restored: ReadonlyMap<LanguageModelChatRequestMessage, ReplayState> | undefined,
  removeCopilotMentions: boolean,
): StreamRequest {
  const context = convertMessages(messages, restored);

  // Only what is sent changes. The name of the chat and the check for a summary still use
  // VS Code's own prompt, so the setting has no effect on them. A prompt of which nothing is
  // left is not sent. OMP 19.8.14 would drop it too, but other versions may not.
  const harness = harnessOf((options as HostRequestOptions).requestInitiator);
  const systemPrompt = removeCopilotMentions
    ? context.systemPrompt.map((prompt) => withoutCopilotMentions(prompt, harness)).filter((prompt) => prompt !== "")
    : context.systemPrompt;
  const tools = (options.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema ?? { type: "object", properties: {} },
  }));
  const toolChoice = options.toolMode === LanguageModelChatToolMode.Required ? "required" : "auto";
  return {
    modelId: model.gatewayId,
    context: withoutUndefined({
      systemPrompt: systemPrompt.length > 0 ? systemPrompt : undefined,
      messages: context.messages,
      tools: tools.length > 0 ? tools : undefined,
    }),
    options: withoutUndefined({
      sessionId: sessionId(model, context, name),
      ...thinkingOptions(model, options),
      maxTokens: outputLimit(model, options, harness),
      // Anthropic charges extra for storing a prompt, and nothing would read this one again.
      cacheRetention: isSeparateSummary(context) ? "none" : undefined,
      toolChoice: tools.length > 0 ? toolChoice : undefined,
    }),
    stream: true,
  };
}

/**
 * The thinking effort chosen in the model picker, or the model's default. OMP has a
 * separate option for no thinking. Empty if the model has no effort to choose.
 */
function thinkingOptions(
  model: OmpModel,
  options: ProvideLanguageModelChatResponseOptions,
): Pick<StreamRequest["options"], "reasoning" | "disableReasoning"> {
  const requested = (options as HostRequestOptions).modelConfiguration?.reasoningEffort;
  const effort = model.efforts.find((candidate) => candidate === requested) ?? model.defaultEffort;

  if (effort === undefined) {
    return {};
  }

  return effort === NO_THINKING ? { disableReasoning: true } : { reasoning: effort };
}

/**
 * The output limit that the caller asks for, if it is lower than what the model allows.
 * Otherwise `undefined`, and OMP chooses one that fits.
 */
function outputLimit(
  model: OmpModel,
  options: ProvideLanguageModelChatResponseOptions,
  harness: Harness | undefined,
): number | undefined {
  // The title of a Copilot chat. Its limit is only 32 tokens, and many providers count the
  // thinking too, so nothing may be left for the title.
  // Of the requests that VS Code itself sends outside of a chat, only this one has a limit.
  if (harness === "Copilot" && conversationId(options) === undefined) {
    return undefined;
  }

  const limit = positiveInteger(options.modelOptions?.["max_tokens"]);
  return limit !== undefined && limit < model.maxOutputTokens && !model.omitMaxOutputTokens ? limit : undefined;
}

/**
 * The id of the conversation, which stays the same when a chat is reopened.
 * Both harnesses send one, as seen with VS Code 1.151.1. Copilot Chat's requests for a
 * separate summary, titles and commit messages have none.
 */
export function conversationId(options: ProvideLanguageModelChatResponseOptions): string | undefined {
  return nonEmptyString(options.modelOptions?.["_conversationId"]);
}

/**
 * The name of a chat in the Local harness if it sends no id for it.
 *
 * A chat gets a random name with its first request. The marker of each reply carries it,
 * so the later requests find it there. Returns `undefined` if the history has replies but
 * no name, because another provider wrote them or the markers got lost.
 */
export function localChatName(messages: readonly LanguageModelChatRequestMessage[]): string | undefined {
  const replies = messages.filter((message) => message.role === LanguageModelChatMessageRole.Assistant);
  return replies.length === 0
    ? randomUUID()
    : replies.flatMap((reply) => reply.content.map((part) => markerState(part)?.chat)).findLast(Boolean);
}

/**
 * A stable name for the conversation. OMP uses it for the provider's prompt cache and to
 * stay on the same account.
 *
 * Without a name, OMP derives one from the request, including the tools. Every change of
 * the tools would then start over with an empty cache. OMP also keeps state under it, and
 * for some providers a whole conversation, so two chats must not share one. Only if
 * `name` is missing, the beginning of the conversation serves as one, because it never changes.
 */
function sessionId(model: OmpModel, context: ReturnType<typeof convertMessages>, name: string | undefined): string {
  const firstMessage = context.messages[0];
  const identity = name ?? JSON.stringify([context.systemPrompt, firstMessage?.role, firstMessage?.content]);
  return createHash("sha256")
    .update(JSON.stringify(["omp-chat-provider", model.gatewayId, identity]))
    .digest("hex")
    .slice(0, 32);
}
