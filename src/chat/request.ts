import type { LanguageModelChatRequestMessage, ProvideLanguageModelChatResponseOptions } from "vscode";
import type { StreamRequest } from "../gateway/protocol.ts";
import type { HostRequestOptions } from "./host.ts";
import type { OmpModel } from "./models.ts";
import type { ReplyStore } from "./replyStore.ts";
import { createHash, randomUUID } from "node:crypto";
import { LanguageModelChatMessageRole, LanguageModelChatToolMode } from "vscode";
import { nonEmptyString, positiveInteger } from "../shared.ts";
import { isSeparateSummary } from "./compaction.ts";
import { convertMessages, restoreStates } from "./convert.ts";
import { NO_THINKING } from "./models.ts";
import { markerState } from "./replay.ts";

/**
 * Builds the request for `POST /v1/pi/stream` from what VS Code passes to the provider.
 *
 * The thinking effort is the one chosen in the model picker, or the model's default. An
 * output limit is only passed on if the caller asks for less than the model allows.
 * Otherwise OMP chooses one that fits.
 *
 * Copilot's requests for a summary keep their model, tools and effort, because a change
 * would make the prompt cache useless. Only those that cannot use the cache anyway are
 * kept out of it.
 *
 * `chat` comes from `localChatName`.
 */
export async function buildRequest(
  model: OmpModel,
  messages: readonly LanguageModelChatRequestMessage[],
  options: ProvideLanguageModelChatResponseOptions,
  store: ReplyStore,
  chat: string | undefined,
): Promise<StreamRequest> {
  const conversation = conversationId(options);
  const context = convertMessages(
    messages,
    conversation === undefined ? undefined : await restoreStates(messages, conversation, store),
  );
  const requestedEffort = (options as HostRequestOptions).modelConfiguration?.reasoningEffort;
  const effort = model.efforts.find((candidate) => candidate === requestedEffort) ?? model.defaultEffort;
  const tools = (options.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema ?? { type: "object", properties: {} },
  }));
  const maxTokens = positiveInteger(options.modelOptions?.["max_tokens"]);
  return {
    modelId: model.gatewayId,
    context: {
      ...(context.systemPrompt.length > 0 ? { systemPrompt: context.systemPrompt } : {}),
      messages: context.messages,
      ...(tools.length > 0 ? { tools: tools } : {}),
    },
    options: {
      sessionId: sessionId(model, context, conversation ?? chat),
      ...(effort === undefined ? {} : effort === NO_THINKING ? { disableReasoning: true } : { reasoning: effort }),
      // OMP picks a sensible cap itself, so only a caller's deliberately smaller one is
      // passed on.
      ...(maxTokens !== undefined && maxTokens < model.maxOutputTokens && !model.omitMaxOutputTokens
        ? { maxTokens: maxTokens }
        : {}),
      // Anthropic charges extra for storing a prompt, and nothing would read this one again.
      ...(isSeparateSummary(context) ? { cacheRetention: "none" as const } : {}),
      ...(tools.length > 0
        ? {
            toolChoice:
              options.toolMode === LanguageModelChatToolMode.Required ? ("required" as const) : ("auto" as const),
          }
        : {}),
    },
    stream: true,
  };
}

/**
 * The id of the conversation, which stays the same when a chat is reopened. Only the
 * Copilot harness sends one.
 */
export function conversationId(options: ProvideLanguageModelChatResponseOptions): string | undefined {
  return nonEmptyString(options.modelOptions?.["_conversationId"]);
}

/**
 * The name of a chat in the Local harness, which sends no id for it.
 *
 * A chat gets a random name with its first request. The marker of each reply carries it,
 * so the later requests find it there. Returns `undefined` if the history has replies but
 * no name, because another provider wrote them, the markers got lost, or they are from
 * version 0.2.0 or older.
 */
export function localChatName(messages: readonly LanguageModelChatRequestMessage[]): string | undefined {
  const replies = messages.filter(({ role }) => role === LanguageModelChatMessageRole.Assistant);
  return replies.length === 0
    ? randomUUID()
    : replies.flatMap(({ content }) => content.map((part) => markerState(part)?.chat)).findLast(Boolean);
}

/**
 * A stable name for the conversation. OMP uses it for the provider's prompt cache and to
 * stay on the same account.
 *
 * Without a name, OMP derives one from the request, including the tools. Every change of
 * the tools would then start over with an empty cache. OMP also keeps state under it, and
 * for some providers a whole conversation, so two chats must not share one. Only if `name`
 * is missing, the beginning of the conversation serves as one, because it never changes.
 */
function sessionId(model: OmpModel, context: ReturnType<typeof convertMessages>, name: string | undefined): string {
  const firstMessage = context.messages[0];
  const identity = name ?? JSON.stringify([context.systemPrompt, firstMessage?.role, firstMessage?.content]);
  return createHash("sha256")
    .update(JSON.stringify(["omp-chat-provider", model.gatewayId, identity]))
    .digest("hex")
    .slice(0, 32);
}
