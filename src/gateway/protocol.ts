/**
 * The parts of OMP's pi-native gateway protocol this extension uses, transcribed from
 * `@oh-my-pi/pi-ai` and `@oh-my-pi/pi-catalog` 19.8.14. OMP builds it for its own clients
 * and does not promise stability, so everything received is validated before use.
 */

/**
 * The first OMP release with `GET /v1/pi/models`. Older gateways are rejected with a
 * request to update.
 */
export const MIN_GATEWAY_VERSION = "19.1.1";

/**
 * The newest major version this extension was tested with. A newer gateway is still used,
 * but a warning is logged.
 */
export const TESTED_GATEWAY_MAJOR = 19;

/**
 * One chat model from `GET /v1/pi/models`, reduced to what this extension uses.
 *
 * OMP sends its whole catalog entry, with far more fields than these. `parseModel` in
 * `client.ts` picks the ones below and gives missing flags a value.
 */
export interface GatewayModel {
  readonly id: string;
  readonly name: string;

  /**
   * The wire format of the provider behind the gateway, such as `anthropic-messages`. OMP
   * needs it back in the history.
   */
  readonly api: string;

  /**
   * OMP's name for the provider, such as `anthropic` or `openrouter`. Several providers
   * may offer the same model.
   */
  readonly provider: string;

  readonly reasoning: boolean;

  /**
   * The thinking levels the model accepts, from least to most intensive. Empty if the
   * level can't be chosen.
   */
  readonly efforts: string[];

  readonly defaultEffort?: string;

  /**
   * Whether the provider rejects requests that turn thinking off.
   */
  readonly requiresEffort: boolean;

  readonly imageInput: boolean;
  readonly contextWindow?: number;

  /**
   * A larger context window that the model offers in addition to its normal one.
   */
  readonly maxContextWindow?: number;

  readonly maxTokens?: number;

  /**
   * Whether OMP doesn't know the real output limit. Sending one could then make the
   * provider reject the request.
   */
  readonly omitMaxOutputTokens: boolean;

  readonly supportsTools: boolean;
  readonly cost?: ModelCost;

  /**
   * What it means when all prices are zero: `free`, `included` in a plan or `variable`.
   * If missing, the price is unknown.
   */
  readonly pricingStatus?: string;

  readonly description?: string;
  readonly isBeta: boolean;
}

/**
 * Prices in US dollars per million tokens.
 */
export interface ModelCost {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}
