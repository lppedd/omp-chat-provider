import type {
  CancellationToken,
  Disposable,
  LanguageModelChatProvider,
  LanguageModelChatRequestMessage,
  LanguageModelResponsePart,
  LogOutputChannel,
  PrepareLanguageModelChatModelOptions,
  Progress,
  ProvideLanguageModelChatResponseOptions,
} from "vscode";
import type { GatewayEndpoint } from "../gateway/endpoint.ts";
import type { Harness, HostRequestOptions } from "./host.ts";
import type { OmpModel } from "./models.ts";
import type { ReplayState } from "./replay.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { commands, EventEmitter, LanguageModelChatMessageRole, LanguageModelError } from "vscode";
import { CommandId } from "../extension/commandId.ts";
import { GatewayConnection } from "../extension/gatewayConnection.ts";
import { GatewaySetup } from "../extension/gatewaySetup.ts";
import { ExtensionSettings } from "../extension/settings.ts";
import { UtilityModels } from "../extension/utilityModels.ts";
import { GatewayClient } from "../gateway/client.ts";
import { GatewayError, GatewayTokenError } from "../gateway/errors.ts";
import { Quotas } from "../quota/quotas.ts";
import { errorMessage } from "../shared.ts";
import { IGatewayEndpoint, ILog } from "../injectionTokens.ts";
import { lacksEarlierMessages } from "./convert.ts";
import { harnessOf, rateLimitError } from "./host.ts";
import { ModelRegistry } from "./registry.ts";
import { ReplyStore } from "./replyStore.ts";
import { RequestLog } from "./requestLog.ts";
import { buildRequest, conversationId, localChatName } from "./request.ts";
import { ResponseWriter } from "./response.ts";
import { restoreStates, saveState } from "./savedStates.ts";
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
  private readonly subscriptions: readonly Disposable[];

  /**
   * How many requests there were, to number them in the log.
   */
  private requests = 0;

  /**
   * The replies that the log has warned about, because their thinking is missing.
   */
  private readonly warnedReplies = new Set<string>();

  /**
   * The utility models that were last logged as missing.
   */
  private missingUtilityModels = "";

  readonly onDidChangeLanguageModelChatInformation = this.changed.event;

  constructor(
    @Inject(IGatewayEndpoint) private readonly endpoint: GatewayEndpoint,
    @Inject(GatewayConnection) private readonly connection: GatewayConnection,
    @Inject(ModelRegistry) private readonly registry: ModelRegistry,
    @Inject(ReplyStore) private readonly store: ReplyStore,
    @Inject(UtilityModels) private readonly utilityModels: UtilityModels,
    @Inject(GatewaySetup) private readonly gatewaySetup: GatewaySetup,
    @Inject(Quotas) private readonly quotas: Quotas,
    @Inject(ExtensionSettings) private readonly settings: ExtensionSettings,
    @Inject(ILog) private readonly log: LogOutputChannel,
  ) {
    this.subscriptions = [
      registry.onDidChangeModels(() => this.changed.fire()),
      utilityModels.onDidChange(() => this.changed.fire()),
    ];
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }

    this.changed.dispose();
  }

  /**
   * Lists the models, including the hidden copies for utility jobs. If VS Code asks
   * because the user is adding the provider (not `silent`) and the gateway offers none,
   * the connection is set up first.
   */
  async provideLanguageModelChatInformation(
    options: PrepareLanguageModelChatModelOptions,
    token: CancellationToken,
  ): Promise<OmpModel[]> {
    await this.connection.refresh();

    if (!options.silent && this.registry.models.length === 0) {
      await commands.executeCommand(CommandId.Configure);
      await this.connection.refresh();
    }

    if (token.isCancellationRequested) {
      return [];
    }

    this.logMissingUtilityModels();
    return this.utilityModels.withHiddenCopies(this.registry.models);
  }

  /**
   * Answers one request: converts the history, sends it to the gateway, passes the reply
   * on as it arrives and saves its reasoning if VS Code has sent an id for the conversation.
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
    const log = new RequestLog(this.log, ++this.requests, this.warnedReplies);
    const { requestInitiator } = options as HostRequestOptions;
    const harness = harnessOf(requestInitiator);
    const abort = new AbortController();
    const cancellation = token.onCancellationRequested(() => abort.abort());
    const conversation = conversationId(options);
    const shown: LanguageModelResponsePart[] = [];
    let writer: ResponseWriter | undefined;

    const report = (part: LanguageModelResponsePart): void => {
      shown.push(part);
      progress.report(part);
    };

    // Returns what was saved, if anything.
    const save = async (): Promise<ReplayState | undefined> => {
      const state = writer?.state;

      if (state === undefined || conversation === undefined) {
        return undefined;
      }

      const reply = {
        role: LanguageModelChatMessageRole.Assistant,
        content: shown,
        name: undefined,
      };
      await saveState(state, [...messages, reply], conversation, harness, this.store);
      return state;
    };

    try {
      if (token.isCancellationRequested) {
        log.cancelled();
        return;
      }

      if (lacksEarlierMessages(messages)) {
        throw new GatewayError(
          "VS Code sent this chat without its earlier messages, so the model would not know what was said. Start a new chat.",
        );
      }

      const chat = conversation === undefined ? localChatName(messages) : undefined;
      const restored =
        conversation === undefined ? undefined : await restoreStates(messages, conversation, harness, this.store);
      const request = buildRequest(
        model,
        messages,
        options,
        conversation ?? chat,
        restored?.states,
        this.settings.removesCopilotMentions(),
      );
      log.request(request, conversation, requestInitiator);
      log.history(messages, restored, request, conversation);
      writer = new ResponseWriter(report, chat, request.options.maxTokens !== undefined, harness);
      const url = this.endpoint.getUrl();
      const client = new GatewayClient(url, await this.endpoint.getToken(url));

      let answered = false;

      for await (const event of client.stream(request, abort.signal)) {
        // Only once, because each report can start an attempt to connect.
        if (!answered) {
          answered = true;
          void this.connection.reportSuccess();
        }

        log.event(event);
        writer.handle(event);
      }

      if (writer.finished !== undefined) {
        log.reply(writer.finished);
        await save();
      }

      this.quotas.requestUpdate();
    } catch (error) {
      if (token.isCancellationRequested) {
        log.cancelled(await save());
        return;
      }

      log.failed(model.gatewayId, error);

      // Although the reply has failed, a Copilot chat keeps what was shown of it,
      // and sends it back to the model with the user's next message.
      // Before the error, OMP may have discarded a part of the reply and started it over.
      // `fail` passes on which part that is, so that it isn't sent back too.
      writer?.fail();

      void this.connection.reportFailure(error);

      if (error instanceof GatewayTokenError) {
        void this.gatewaySetup.offerFix(error);
      }

      throw hostError(error, harness);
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

  /**
   * Logs utility models in the settings that the gateway doesn't offer. VS Code then uses
   * another model, or none, without saying so. It asks for the models often, so this is
   * only logged when it has changed.
   */
  private logMissingUtilityModels(): void {
    if (this.connection.state !== "connected") {
      return;
    }

    const missing = this.utilityModels.findMissingIds(this.registry.models).join(", ");

    if (missing !== "" && missing !== this.missingUtilityModels) {
      this.log.warn(`[extension] The gateway doesn't offer the utility model from VS Code's settings: ${missing}`);
    }

    this.missingUtilityModels = missing;
  }
}

/**
 * Converts an error into the kind that VS Code shows best.
 *
 * VS Code has its own errors for a missing permission, an unknown model and a rate limit.
 * The built-in Copilot Chat extension, which runs the Local harness, also shows the stack
 * trace of an error, so it gets one without. Only plain errors can cross over to it like
 * that.
 */
function hostError(error: unknown, harness: Harness | undefined): Error {
  const message = errorMessage(error);

  if (harness === "Local") {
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
