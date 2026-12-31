import type { IncomingMessage } from "node:http";
import type { HttpRequest } from "./http.ts";
import type { GatewayModel, ModelCost, QuotaReport, StreamEvent, StreamRequest, TokenPrices } from "./protocol.ts";
import { text } from "node:stream/consumers";
import {
  finiteNumber,
  isRecord,
  nonEmptyString,
  nonEmptyStrings,
  positiveInteger,
  withoutUndefined,
} from "../shared.ts";
import {
  GatewayConnectionLostError,
  GatewayError,
  GatewayProtocolError,
  GatewayTokenError,
  GatewayUnreachableError,
  modelRequestError,
  QuotaAccessError,
} from "./errors.ts";
import { parseStreamEvent, readSse } from "./events.ts";
import { sendRequest } from "./http.ts";
import { MIN_GATEWAY_VERSION } from "./protocol.ts";
import { parseUsage } from "./usage.ts";

/**
 * How long the gateway may take to say its version and list its models: 15 seconds.
 * It has both at hand, so a gateway that takes longer hangs.
 */
const DISCOVERY_TIMEOUT_MS = 15_000;

/**
 * How long the gateway may take to report the quotas: 1 minute. The gateway may have to
 * ask every provider first.
 */
const USAGE_TIMEOUT_MS = 60_000;

/**
 * The gateway's route for the quotas. It is the only one here that refuses the tokens of
 * `--clients`, so its 403 needs a message of its own.
 */
const USAGE_PATH = "/v1/usage";

/**
 * What the gateway offers: its version and its chat models.
 */
export interface Discovery {
  readonly version: string;
  readonly models: GatewayModel[];

  /**
   * How many models were left out because they aren't for chat, such as image or speech models.
   */
  readonly otherKinds: number;

  /**
   * The models that were left out because a required field was missing or had the wrong
   * type, with the names of these fields. This is for the log.
   */
  readonly malformed: readonly string[];
}

/**
 * Talks HTTP to an OMP auth gateway (`omp auth-gateway serve`).
 *
 * The gateway knows the user's provider accounts and forwards requests to them, so this
 * extension never sees a provider login. It uses these routes:
 *
 * - `GET /healthz` returns `{ ok, version }` and needs no token.
 * - `GET /v1/pi/models` returns OMP's model catalog.
 * - `POST /v1/pi/stream` sends a conversation to a model and streams the reply.
 * - `GET /v1/usage` returns the quotas of all accounts.
 *
 * The gateway also has routes that imitate OpenAI and Anthropic. The `pi` routes are
 * OMP's own format. Only they carry every detail of the models and return reasoning
 * without loss.
 *
 * A client is cheap and holds no connection. Create one per operation, so that it always
 * uses the current address and token.
 */
export class GatewayClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string | undefined,
  ) {}

  /**
   * Checks that a supported OMP gateway is running, and reads its chat models.
   */
  async discover(signal?: AbortSignal): Promise<Discovery> {
    const combined = withTimeout(signal, DISCOVERY_TIMEOUT_MS);
    const version = await this.version(combined);

    if (compareVersions(version, MIN_GATEWAY_VERSION) < 0) {
      throw new GatewayProtocolError(
        `The OMP gateway is version ${version}.`,
        `Version ${MIN_GATEWAY_VERSION} or newer is required, so update OMP and restart the gateway.`,
      );
    }

    const response = await this.request("/v1/pi/models", { signal: combined });
    return {
      version: version,
      ...parseModels(await readJson(response)),
    };
  }

  /**
   * Reads how much of each account's limits is used. OMP asks the providers for this and
   * remembers the answers for about 5 minutes, so calling it more often brings nothing new.
   */
  async usage(signal?: AbortSignal): Promise<QuotaReport> {
    const response = await this.request(USAGE_PATH, { signal: withTimeout(signal, USAGE_TIMEOUT_MS) });
    return parseUsage(await readJson(response));
  }

  /**
   * Sends a conversation and yields the reply piece by piece.
   *
   * OMP streams server-sent events: one JSON document per event, and `[DONE]` at the end.
   * The `done` event brings the finished message, so nothing after it matters. If the
   * connection ends before that, the reply is incomplete and this throws. Otherwise a
   * cut-off answer would look like a finished one.
   *
   * Aborting `signal` closes the connection, which also makes the gateway stop the
   * request at the provider.
   */
  async *stream(request: StreamRequest, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    const response = await this.request("/v1/pi/stream", {
      headers: {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
      },
      body: JSON.stringify(request),
      signal: signal,
    });

    if (!response.headers["content-type"]?.includes("text/event-stream")) {
      response.destroy();
      throw new GatewayProtocolError("The OMP gateway did not answer with an event stream.");
    }

    for await (const data of readSse(response)) {
      if (data === "[DONE]") {
        break;
      }

      const event = parseStreamEvent(data);
      yield event;

      if (event.type === "done") {
        return;
      }
    }

    throw new GatewayConnectionLostError();
  }

  /**
   * Asks `/healthz` for the version. The route needs no token, so its answer tells a
   * missing gateway, or some other server, apart from a wrong token.
   */
  private async version(signal: AbortSignal): Promise<string> {
    const body = await this.request("/healthz", { signal: signal })
      .then(readJson)
      .catch((error: unknown) => {
        // Every supported gateway has this route and answers with JSON.
        if (error instanceof GatewayProtocolError || (error instanceof GatewayError && error.status === 404)) {
          return undefined;
        }

        throw error;
      });
    const version = isRecord(body) && body["ok"] === true ? nonEmptyString(body["version"]) : undefined;

    if (version === undefined || !/^\d+\.\d+\.\d+/.test(version)) {
      throw new GatewayProtocolError(`The server at ${this.baseUrl} is not an OMP gateway.`);
    }

    return version;
  }

  /**
   * Sends a request with the token, and turns every kind of failure into a `GatewayError`
   * that says what to do. Only a deliberate cancellation is passed on as it is.
   *
   * `x-omp-app` tells OMP which program the usage belongs to.
   */
  private async request(path: string, options: HttpRequest): Promise<IncomingMessage> {
    const { headers, body, signal } = options;
    let response: IncomingMessage;

    try {
      response = await sendRequest(
        `${this.baseUrl}${path}`,
        withoutUndefined({
          headers: {
            ...headers,
            "x-omp-app": "vscode",
            ...(this.token === undefined ? {} : { Authorization: `Bearer ${this.token}` }),
          },
          body: body,
          signal: signal,
        }),
      );
    } catch (error) {
      if (signal.aborted && (signal.reason as Error | undefined)?.name !== "TimeoutError") {
        throw error;
      }

      throw new GatewayUnreachableError(this.baseUrl, error);
    }

    const status = response.statusCode ?? 0;

    if (status < 200 || status > 299) {
      throw await this.responseError(response, status, path);
    }

    return response;
  }

  /**
   * Turns a failed HTTP answer into the matching error.
   *
   * A 401 can mean two things. The gateway's own check answers
   * `{ "error": "unauthorized" }`, so our token is wrong or missing. A provider's failure
   * arrives as `{ "error": { "type", "message" } }`, so OMP's login at the provider is
   * the problem and a new gateway token wouldn't help.
   */
  private async responseError(response: IncomingMessage, status: number, path: string): Promise<GatewayError> {
    const answer = await text(response).catch(() => "");
    let error: unknown;

    try {
      const body: unknown = JSON.parse(answer);
      error = isRecord(body) ? body["error"] : undefined;
    } catch {}

    if (status === 401 && error === "unauthorized") {
      return new GatewayTokenError(this.baseUrl, this.token !== undefined);
    }

    // Something in front of the gateway may also answer 403, but not in this form.
    if (status === 403 && path === USAGE_PATH && typeof error === "string") {
      return new QuotaAccessError();
    }

    if (status === 404 && !isRecord(error)) {
      return new GatewayProtocolError(`The OMP gateway does not support ${path}.`);
    }

    const message = isRecord(error) ? nonEmptyString(error["message"]) : nonEmptyString(error);
    return modelRequestError(message ?? `The OMP gateway answered with HTTP ${status}.`, status);
  }
}

/**
 * A signal that is aborted together with the given one, or once the time is up.
 */
function withTimeout(signal: AbortSignal | undefined, milliseconds: number): AbortSignal {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

async function readJson(response: IncomingMessage): Promise<unknown> {
  const body = await text(response).catch((error: unknown) => {
    throw new GatewayConnectionLostError(error);
  });

  try {
    return JSON.parse(body);
  } catch {
    throw new GatewayProtocolError("The OMP gateway sent a reply that is not valid JSON.");
  }
}

/**
 * Checks the model list and keeps the chat models. A model without a `kind` is a chat model.
 * Broken rows are collected instead of thrown, so that one of them can't hide all the others.
 */
function parseModels(body: unknown): Omit<Discovery, "version"> {
  if (!isRecord(body) || !Array.isArray(body["models"])) {
    throw new GatewayProtocolError("The OMP gateway sent a model list in an unknown format.");
  }

  const models = new Map<string, GatewayModel>();
  const malformed: string[] = [];
  let otherKinds = 0;

  for (const row of body["models"] as unknown[]) {
    if (isRecord(row) && row["kind"] !== undefined && row["kind"] !== "chat") {
      otherKinds++;
      continue;
    }

    const model = parseModel(row);

    if (typeof model === "string") {
      malformed.push(model);
    } else if (!models.has(`${model.provider}/${model.id}`)) {
      models.set(`${model.provider}/${model.id}`, model);
    }
  }

  return {
    models: [...models.values()],
    otherKinds: otherKinds,
    malformed: malformed,
  };
}

/**
 * Checks one row of the model list. If a field is missing that the extension can't do
 * without, the result is a text that names the model and its wrong fields.
 */
function parseModel(row: unknown): GatewayModel | string {
  if (!isRecord(row)) {
    return "a row that is not an object";
  }

  const required = {
    id: nonEmptyString(row["id"]),
    name: nonEmptyString(row["name"]),
    api: nonEmptyString(row["api"]),
    provider: nonEmptyString(row["provider"]),
    input: Array.isArray(row["input"]) ? (row["input"] as unknown[]) : undefined,
  };
  const { id, name, api, provider, input } = required;

  if (id === undefined || name === undefined || api === undefined || provider === undefined || input === undefined) {
    const wrong = Object.entries(required).flatMap(([field, value]) => (value === undefined ? [field] : []));
    return `${provider ?? "?"}/${id ?? "?"} (${wrong.join(", ")})`;
  }

  const thinking = isRecord(row["thinking"]) ? row["thinking"] : {};
  return withoutUndefined({
    id: id,
    name: name,
    api: api,
    provider: provider,
    reasoning: row["reasoning"] === true,
    efforts: [...new Set(nonEmptyStrings(thinking["efforts"]))],
    defaultEffort: nonEmptyString(thinking["defaultLevel"]),
    requiresEffort: thinking["requiresEffort"] === true,
    imageInput: input.includes("image"),
    contextWindow: positiveInteger(row["contextWindow"]),
    maxContextWindow: positiveInteger(row["maxContextWindow"]),
    maxTokens: positiveInteger(row["maxTokens"]),
    omitMaxOutputTokens: row["omitMaxOutputTokens"] === true,
    supportsTools: row["supportsTools"] !== false,
    cost: parseCost(row["cost"]),
    pricingStatus: nonEmptyString(row["pricingStatus"]),
    description: nonEmptyString(row["description"])?.trim(),
    isBeta: row["isBeta"] === true,
  });
}

/**
 * Reads the prices of a model. Without prices for input and output the cost counts as unknown.
 */
function parseCost(value: unknown): ModelCost | undefined {
  const prices = parsePrices(value);

  if (!isRecord(value) || prices === undefined) {
    return undefined;
  }

  const longContext = isRecord(value["longContext"]) ? value["longContext"] : {};
  const longContextPrices = parsePrices(longContext);
  const inputThreshold = positiveInteger(longContext["inputThreshold"]);
  return withoutUndefined({
    ...prices,
    longContext:
      longContextPrices === undefined || inputThreshold === undefined
        ? undefined
        : {
            ...longContextPrices,
            inputThreshold: inputThreshold,
            inputThresholdInclusive: longContext["inputThresholdInclusive"] === true,
          },
  });
}

/**
 * Reads one set of prices. The cache prices are optional.
 */
function parsePrices(value: unknown): TokenPrices | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const [input, output] = [finiteNumber(value["input"]), finiteNumber(value["output"])];
  return input === undefined || output === undefined
    ? undefined
    : {
        input: input,
        output: output,
        cacheRead: finiteNumber(value["cacheRead"]) ?? 0,
        cacheWrite: finiteNumber(value["cacheWrite"]) ?? 0,
      };
}

/**
 * Compares two versions number by number.
 * The result is negative if `a` is older, positive if it is newer and 0 if they are equal.
 */
function compareVersions(a: string, b: string): number {
  // The dot at the end makes a pre-release older than its release, because "-" sorts
  // before ".": "19.1.1-rc.1." comes before "19.1.1.", but "19.1.1-rc.1" after "19.1.1".
  return `${a}.`.localeCompare(`${b}.`, "en", { numeric: true });
}
