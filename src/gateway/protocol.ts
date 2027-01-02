/**
 * The parts of OMP's pi-native gateway protocol this extension uses, transcribed from
 * `@oh-my-pi/pi-ai` and `@oh-my-pi/pi-catalog` 19.8.14. OMP builds it for its own clients
 * and does not promise stability, so everything received is validated before use.
 */

/**
 * The first OMP release that keeps the `status` of tool calls that `codexHistory.ts` sends
 * in chats with a ChatGPT login. Without it, GPT-6.2 and newer lose their earlier reasoning.
 * `GET /v1/pi/models` exists since 19.1.1. Older gateways are rejected with a request to
 * update.
 */
export const MIN_GATEWAY_VERSION = "19.4.1";

/**
 * The newest major version this extension was tested with. A newer gateway is still used,
 * but the log and the status bar's tooltip mention it.
 */
export const TESTED_GATEWAY_MAJOR = 19;

/**
 * One chat model from `GET /v1/pi/models`, reduced to what this extension uses.
 *
 * OMP sends its whole catalog entry, with far more fields than these. `parseModel` in
 * `client.ts` picks the ones below and gives missing flags a value.
 */
export interface GatewayModel {
  /**
   * The model's id at its provider, such as `claude-opus-5-6`. Only together with
   * `provider` is it unique.
   */
  readonly id: string;

  readonly name: string;

  /**
   * The wire format of the provider behind the gateway, such as `anthropic-messages`.
   * OMP needs it back in the history.
   */
  readonly api: string;

  /**
   * OMP's name for the provider, such as `anthropic` or `openrouter`. Several providers
   * may offer the same model.
   */
  readonly provider: string;

  /**
   * Whether the model can think. `efforts` says if the user can choose how much.
   */
  readonly reasoning: boolean;

  /**
   * The thinking levels the model accepts, from least to most intensive. Empty if the
   * level can't be chosen.
   */
  readonly efforts: string[];

  /**
   * The effort that OMP itself starts with when this model is selected.
   */
  readonly defaultEffort?: string;

  /**
   * Whether the provider rejects requests that turn thinking off.
   */
  readonly requiresEffort: boolean;

  readonly imageInput: boolean;

  /**
   * How many tokens fit into a request together with its reply. For some models, it is the
   * request alone, see `isInputWindow`. Missing if OMP doesn't know it.
   */
  readonly contextWindow?: number;

  /**
   * A larger context window that the model offers in addition to its normal one.
   */
  readonly maxContextWindow?: number;

  /**
   * The most tokens a reply can have. Missing if OMP doesn't know it.
   */
  readonly maxTokens?: number;

  /**
   * Whether OMP doesn't know the real output limit. Sending one could then make the
   * provider reject the request.
   */
  readonly omitMaxOutputTokens: boolean;

  /**
   * Whether the model can call tools. OMP only says so if it can't, so this is `true` by default.
   */
  readonly supportsTools: boolean;

  /**
   * Missing if OMP sends no prices. If those for input and output are zero, `pricingStatus`
   * says why.
   */
  readonly cost?: ModelCost;

  /**
   * What it means when the prices for input and output are zero: `free`, `included` in a
   * plan or `variable`. If missing, the price is unknown.
   */
  readonly pricingStatus?: string;

  /**
   * One line about the model, written by its provider. Only a few providers send one.
   */
  readonly description?: string;

  /**
   * Whether the provider calls the model a beta or preview.
   */
  readonly isBeta: boolean;
}

/**
 * Prices in US dollars per million tokens.
 */
export interface TokenCost {
  readonly input: number;
  readonly output: number;

  /**
   * The price of input that comes from the provider's prompt cache. 0 can also mean that
   * OMP doesn't know it.
   */
  readonly cacheRead: number;

  /**
   * The price of storing input in that cache. 0 can also mean that OMP doesn't know it.
   */
  readonly cacheWrite: number;
}

/**
 * The prices of a model.
 */
export interface ModelCost extends TokenCost {
  /**
   * The prices of requests with a lot of input. Missing if the price doesn't depend on that.
   */
  readonly longContext?: LongContextTokenCost;
}

/**
 * The prices of requests with a lot of input.
 * They apply to the whole request, not only to the tokens above the threshold.
 */
export interface LongContextTokenCost extends TokenCost {
  /**
   * The prices apply to requests with more input tokens than this, including those that
   * come from the prompt cache.
   */
  readonly inputThreshold: number;

  /**
   * Whether they also apply to requests with exactly that many.
   */
  readonly inputThresholdInclusive: boolean;
}

/**
 * One piece of a message: text, thinking, redacted thinking, a tool call or an image.
 *
 * Blocks can have fields that only OMP or the provider understands, such as `thinkingSignature`.
 * This extension reads just a few fields and sends the rest back exactly as it came.
 * That is why the type allows any field.
 */
export type WireBlock = { readonly type: string } & Record<string, unknown>;

/**
 * An image in a user message or tool result.
 */
export interface WireImage {
  readonly type: "image";

  /**
   * The image in base64.
   */
  readonly data: string;

  readonly mimeType: string;
}

/**
 * A text in a user message or tool result.
 */
export interface WireText {
  readonly type: "text";
  readonly text: string;
}

/**
 * A reply of the model, both as the gateway sends it and as it goes back with the history.
 *
 * `api`, `provider` and `model` say who wrote it. OMP compares them with the model of the
 * next request. If they match, it passes the reasoning on unchanged. If not, it converts
 * or drops the reasoning, because a provider would reject signatures it didn't create.
 */
export interface AssistantMessage extends Record<string, unknown> {
  readonly role: "assistant";
  readonly content: WireBlock[];
  readonly api: string;
  readonly provider: string;
  readonly model: string;
}

/**
 * A message of the conversation in OMP's own format. There are four roles:
 *
 * - `user` holds what the user wrote and attached.
 * - `developer` holds instructions that come up in the middle of a conversation.
 * - `toolResult` holds the output of one tool call. `toolCallId` links it to the call in
 *   the assistant message before it.
 * - `assistant` holds a reply of the model.
 *
 * OMP's format has a timestamp. VS Code doesn't tell when a message was written, so it is
 * always 0.
 */
export type WireMessage =
  | {
      readonly role: "user" | "developer";
      readonly content: Array<WireText | WireImage>;
      readonly timestamp: number;
    }
  | {
      readonly role: "toolResult";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly content: Array<WireText | WireImage>;
      readonly isError: boolean;
      readonly timestamp: number;
    }
  | AssistantMessage;

/**
 * A tool the model may call.
 */
export interface WireTool {
  readonly name: string;
  readonly description: string;

  /**
   * A JSON schema of the tool's input.
   */
  readonly parameters: object;
}

/**
 * The body of `POST /v1/pi/stream`.
 */
export interface StreamRequest {
  /**
   * The model as `provider/id`. A bare id could match several providers.
   */
  readonly modelId: string;

  /**
   * Everything the model sees: system prompt, messages and tools. The gateway stores no
   * conversations, so every request carries the whole history.
   */
  readonly context: {
    /**
     * The system messages at the start of the chat, one text for each. OMP takes a list
     * and passes it on in the provider's format.
     */
    readonly systemPrompt?: string[];

    readonly messages: WireMessage[];
    readonly tools?: WireTool[];
  };

  readonly options: {
    /**
     * Names the conversation. OMP uses it for the provider's prompt cache and to stay on
     * the same account.
     */
    readonly sessionId?: string;

    /**
     * One of the model's thinking levels. If this and `disableReasoning` are missing, OMP decides.
     */
    readonly reasoning?: string;

    /**
     * Turns thinking off.
     */
    readonly disableReasoning?: boolean;

    /**
     * Limits the length of the reply. If it is missing, OMP chooses a limit that fits the model.
     */
    readonly maxTokens?: number;

    /**
     * Whether the model may call a tool (`auto`) or has to (`required`).
     */
    readonly toolChoice?: "auto" | "required";

    /**
     * `"none"` keeps the request out of the provider's prompt cache. If it is missing,
     * OMP stores the prompt for as long as it thinks best. The gateway ignores it if the
     * token belongs to a client with limited rights.
     */
    readonly cacheRetention?: "none";
  };

  readonly stream: true;
}

/**
 * An event of a streamed reply, after `parseStreamEvent` in `events.ts` has simplified
 * and checked it.
 *
 * - `text_delta` and `thinking_delta` bring the next few characters of the block at `contentIndex`.
 * - `block` says that a block has started or `ended`. It carries the message as it is so far.
 *   The message can be newer than the event, because the gateway only writes an event
 *   when it sends it.
 * - `done` brings the complete message.
 * - `ignored` stands for events this extension has no use for, including unknown ones
 *   from newer gateways.
 */
export type StreamEvent =
  | {
      readonly type: "text_delta" | "thinking_delta";
      readonly contentIndex: number;
      readonly delta: string;
    }
  | {
      readonly type: "block";
      readonly contentIndex: number;
      readonly ended: boolean;
      readonly message: AssistantMessage;
    }
  | {
      readonly type: "done";
      readonly message: AssistantMessage;
    }
  | { readonly type: "ignored" };

/**
 * One limit of an account, such as a 5-hour window or a prepaid balance.
 *
 * Providers report limits in very different ways. Some give a percentage, some an amount
 * with a maximum, and others only what is left of a balance. `parseLimit` in `usage.ts`
 * turns these into one form.
 */
export interface QuotaLimit {
  /**
   * The name that OMP gives the limit, such as "Claude 5 Hour".
   */
  readonly label: string;

  /**
   * The kind of model the limit is for, if it isn't for all of them.
   */
  readonly tier: string | undefined;

  /**
   * The period the limit covers, such as "7 Day".
   */
  readonly window: string | undefined;

  /**
   * When the limit starts over, in milliseconds since 1970.
   */
  readonly resetsAt: number | undefined;

  /**
   * A verb that replaces "resets", for limits that refill bit by bit.
   */
  readonly resetLabel: string | undefined;

  /**
   * The unit of `used` and `remaining`, such as `percent`, `usd` or `credits`.
   */
  readonly unit: string;

  /**
   * How much is used, in `unit`. Many providers only report a share, which is in `usedFraction`.
   */
  readonly used: number | undefined;

  /**
   * How much is left, in `unit`. For a prepaid balance, this is often all there is.
   */
  readonly remaining: number | undefined;

  /**
   * How much is used, from 0 to 1, or more if the account may go over its limit.
   * Missing for balances without a total.
   */
  readonly usedFraction: number | undefined;

  /**
   * What OMP remarks about this limit, in words for the user.
   */
  readonly notes: string[];
}

/**
 * Resets that an account has saved up. Each one can clear a used-up limit before its time.
 *
 * Only some providers have them, such as Claude, Codex and OMP's own pass. The gateway
 * only reports them. Using one takes `omp usage reset` or the OMP app.
 */
export interface SavedResets {
  /**
   * How many there are, at least one.
   */
  readonly count: number;

  /**
   * How many of them the provider would accept right now. Some only work once a limit is
   * used up.
   */
  readonly usable: number;

  /**
   * When they expire, in milliseconds since 1970, soonest first. Shorter than `count`, or
   * empty, if the provider doesn't say it for all of them.
   */
  readonly expiries: number[];
}

/**
 * The limits of one account that OMP is signed in to.
 */
export interface AccountQuota {
  readonly provider: string;

  /**
   * Usually an email address, otherwise an organization or an id.
   */
  readonly account: string | undefined;

  /**
   * The name of the organization, or the beginning of its id if OMP doesn't know the name,
   * as with ChatGPT's workspaces.
   * One login can have several, each with its own quotas.
   */
  readonly organization: string | undefined;

  /**
   * The subscription, such as "Max 20x", if the provider names it.
   */
  readonly plan: string | undefined;

  readonly limits: QuotaLimit[];

  /**
   * When OMP got these numbers from the provider, in milliseconds since 1970, if they are
   * outdated because OMP failed to get new ones. Otherwise `undefined`.
   */
  readonly outdatedSince: number | undefined;

  /**
   * Missing if the account has none, which is also the case for most providers.
   */
  readonly savedResets: SavedResets | undefined;

  /**
   * What OMP remarks about all limits of the account, in words for the user.
   */
  readonly notes: string[];
}

/**
 * The checked answer of `GET /v1/usage`.
 */
export interface QuotaReport {
  readonly accounts: AccountQuota[];

  /**
   * How many accounts and limits were left out because their format is unknown.
   */
  readonly malformed: number;
}
