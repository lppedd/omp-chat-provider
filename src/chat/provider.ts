import type {
  CancellationToken,
  LanguageModelChatProvider,
  LanguageModelChatRequestMessage,
  LanguageModelResponsePart,
  LogOutputChannel,
  PrepareLanguageModelChatModelOptions,
  Progress,
  ProvideLanguageModelChatResponseOptions,
} from "vscode";
import type { AssistantMessage, WireBlock, WireMessage } from "../gateway/protocol.ts";
import type { HostRequestOptions } from "./host.ts";
import type { OmpModel } from "./models.ts";
import type { Connection } from "./registry.ts";
import type { VisibleReply } from "./replyStore.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { EventEmitter, LanguageModelError } from "vscode";
import { ConnectionFlow } from "../extension/connectionFlow.ts";
import { UtilityModels } from "../extension/utilityModels.ts";
import { GatewayClient } from "../gateway/client.ts";
import { GatewayError, GatewayTokenError } from "../gateway/errors.ts";
import { Quotas } from "../quota/quotas.ts";
import { errorMessage } from "../shared.ts";
import { IConnection, ILog } from "../tokens.ts";
import { lacksEarlierMessages } from "./convert.ts";
import { rateLimitError } from "./host.ts";
import { withUtilityAliases } from "./models.ts";
import { ModelRegistry } from "./registry.ts";
import { ReplyStore } from "./replyStore.ts";
import { buildRequest, conversationId, localChatName } from "./request.ts";
import { ResponseWriter } from "./response.ts";
import { estimateTokens } from "./tokens.ts";

/**
 * Offers OMP's models to VS Code. This is the interface between VS Code's chat and
 * everything else here.
 *
 * VS Code calls it in two situations: to list the models, and to answer a request with
 * one of them. The same methods serve the Local harness, the Copilot harness and small
 * jobs such as commit messages.
 */
export class OmpChatProvider implements LanguageModelChatProvider<OmpModel> {
  private readonly changed = new EventEmitter<void>();
  readonly onDidChangeLanguageModelChatInformation = this.changed.event;

  constructor(
    @Inject(IConnection) private readonly connection: Connection,
    @Inject(ModelRegistry) private readonly registry: ModelRegistry,
    @Inject(ReplyStore) private readonly store: ReplyStore,
    @Inject(UtilityModels) private readonly utilityModels: UtilityModels,
    @Inject(ConnectionFlow) private readonly connectionFlow: ConnectionFlow,
    @Inject(Quotas) private readonly quotas: Quotas,
    @Inject(ILog) private readonly log: LogOutputChannel,
  ) {
    registry.onDidChange(() => this.changed.fire());
  }

  /**
   * Makes VS Code ask for the models again, for example after the setting for the utility
   * model has changed.
   */
  republish(): void {
    this.changed.fire();
  }

  dispose(): void {
    this.changed.dispose();
  }

  /**
   * Lists the models, including the hidden copies for utility jobs. If VS Code asks
   * because the user is adding the provider (not `silent`) and there are no models yet,
   * the connection is set up first.
   */
  async provideLanguageModelChatInformation(
    options: PrepareLanguageModelChatModelOptions,
    token: CancellationToken,
  ): Promise<OmpModel[]> {
    if (!options.silent && this.registry.models.length === 0) {
      await this.connectionFlow.configure();
    }

    const models = await this.registry.refresh();
    return token.isCancellationRequested ? [] : withUtilityAliases(models, this.utilityModels.configuredIds());
  }

  /**
   * Answers one request: converts the history, sends it to the gateway, passes the reply
   * on as it arrives and saves its reasoning if the conversation can be reopened.
   *
   * A chat turn with tools consists of several such requests. The model asks for a tool,
   * VS Code runs it and then sends the history again, now with the result.
   */
  async provideLanguageModelChatResponse(
    model: OmpModel,
    messages: readonly LanguageModelChatRequestMessage[],
    options: ProvideLanguageModelChatResponseOptions,
    progress: Progress<LanguageModelResponsePart>,
    token: CancellationToken,
  ): Promise<void> {
    if (lacksEarlierMessages(messages)) {
      throw new Error(
        "VS Code sent this chat without its earlier messages, so the model would not know what was said. Start a new chat.",
      );
    }

    const abort = new AbortController();
    const cancellation = token.onCancellationRequested(() => abort.abort());

    try {
      if (token.isCancellationRequested) {
        return;
      }

      const conversation = conversationId(options);
      const chat = conversation === undefined ? localChatName(messages) : undefined;
      const request = await buildRequest(model, messages, options, this.store, chat);
      let saved: Promise<void> | undefined;
      const writer = new ResponseWriter(
        (part) => progress.report(part),
        chat,
        request.options.maxTokens !== undefined,
        (message, state) => {
          if (conversation !== undefined) {
            saved = this.store.save(conversation, visibleReply(message, request.context.messages), state);
          }
        },
      );
      const url = this.connection.url;
      const client = new GatewayClient(url, await this.connection.token(url));

      for await (const event of client.stream(request, abort.signal)) {
        writer.handle(event);
      }

      await saved;
      this.quotas.requestUpdate();
    } catch (error) {
      if (token.isCancellationRequested) {
        return;
      }

      this.log.error(`Request to ${model.gatewayId} failed: ${errorMessage(error)}`);

      if (error instanceof GatewayTokenError) {
        void this.connectionFlow.offerFix(error);
      }

      throw hostError(error, (options as HostRequestOptions).requestInitiator);
    } finally {
      cancellation.dispose();
    }
  }

  /**
   * Estimates tokens for VS Code. See `estimateTokens`.
   */
  async provideTokenCount(model: OmpModel, value: string | LanguageModelChatRequestMessage): Promise<number> {
    return estimateTokens(value, model);
  }
}

/**
 * What VS Code's history will show of a reply once its reasoning is gone. `ReplyStore`
 * files the reasoning under it.
 */
function visibleReply(reply: AssistantMessage, history: readonly WireMessage[]): VisibleReply {
  const callsOf = (content: readonly WireBlock[]) =>
    content
      .filter((block) => block.type === "toolCall")
      .map((block) => ({ id: String(block["id"]), name: String(block["name"]) }));

  return {
    text: reply.content
      .filter((block) => block.type === "text")
      .map((block) => String(block["text"]))
      .join(""),
    calls: callsOf(reply.content),
    previousCall: history.flatMap((message) => (message.role === "assistant" ? callsOf(message.content) : [])).at(-1)
      ?.id,
  };
}

/**
 * Converts an error into the kind that VS Code shows best.
 *
 * VS Code has its own errors for a missing permission, an unknown model and a rate limit.
 * The built-in Copilot Chat extension also shows the stack trace of an error, so it gets
 * one without.
 */
function hostError(error: unknown, initiator: string | undefined): Error {
  const message = errorMessage(error);

  // Copilot Chat shows the stack next to the message, and only plain errors can cross
  // over without one.
  if (initiator?.toLowerCase() === "github.copilot-chat") {
    const plain = new Error(message);
    plain.stack = "";
    return plain;
  }

  if (error instanceof GatewayError) {
    if (error.status === 401 || error.status === 403) {
      return LanguageModelError.NoPermissions(message);
    }

    if (error.status === 404) {
      return LanguageModelError.NotFound(message);
    }

    if (error.status === 429) {
      return rateLimitError(message, error.retryAfterMs) ?? LanguageModelError.Blocked(message);
    }
  }

  return error instanceof Error ? error : new Error(message);
}
