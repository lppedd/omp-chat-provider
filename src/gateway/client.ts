import type { GatewayModel, ModelCost, QuotaReport, StreamEvent, StreamRequest } from "./protocol.ts";
import { errorMessage, finiteNumber, isRecord, nonEmptyString, positiveInteger } from "../shared.ts";
import { GatewayError, GatewayProtocolError, GatewayTokenError } from "./errors.ts";
import { parseStreamEvent, readSse } from "./events.ts";
import { MIN_GATEWAY_VERSION } from "./protocol.ts";
import { parseUsage } from "./usage.ts";

/**
 * How long the gateway may take to say its version and list its models: 15 seconds. It
 * has both at hand, so a gateway that takes longer hangs.
 */
const DISCOVERY_TIMEOUT_MS = 15_000;

/**
 * How long the gateway may take to report the quotas: 1 minute. The gateway may have to
 * ask every provider first.
 */
const USAGE_TIMEOUT_MS = 60_000;

/**
 * What the gateway offers: its version and its chat models.
 */
export interface Discovery {
  readonly version: string;
  readonly models: GatewayModel[];

  /**
   * How many models were left out because they aren't for chat, such as image or speech
   * models.
   */
  readonly otherKinds: number;

  /**
   * How many models were left out because a required field was missing or had the wrong type.
   */
  readonly malformed: number;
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
 * The gateway also has routes that imitate OpenAI and Anthropic. The `pi` routes are OMP's
 * own format. Only they carry every detail of the models and return reasoning without loss.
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
        `The OMP gateway is version ${version}. Version ${MIN_GATEWAY_VERSION} or newer is required, so update OMP and restart the gateway.`,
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
    const response = await this.request("/v1/usage", { signal: withTimeout(signal, USAGE_TIMEOUT_MS) });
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
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
      },
      body: JSON.stringify(request),
      signal: signal,
    });

    if (response.body === null || !response.headers.get("content-type")?.includes("text/event-stream")) {
      throw new GatewayProtocolError("The OMP gateway did not answer with an event stream.");
    }

    for await (const data of readSse(response.body)) {
      if (data === "[DONE]") {
        break;
      }

      const event = parseStreamEvent(data);
      yield event;

      if (event.type === "done") {
        return;
      }
    }

    throw new GatewayError("The connection to the OMP gateway ended before the reply was complete.");
  }

  /**
   * Asks `/healthz` for the version. The route needs no token, so its answer tells a
   * missing gateway, or some other server, apart from a wrong token.
   */
  private async version(signal: AbortSignal): Promise<string> {
    const response = await this.request("/healthz", { signal: signal });
    const body = await readJson(response);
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
  private async request(path: string, init: RequestInit): Promise<Response> {
    let response: Response;

    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        // A redirect could carry the token to another host.
        redirect: "error",
        headers: {
          ...(init.headers as Record<string, string>),
          "x-omp-app": "vscode",
          ...(this.token === undefined ? {} : { Authorization: `Bearer ${this.token}` }),
        },
      });
    } catch (error) {
      if (init.signal?.aborted && (init.signal.reason as Error | undefined)?.name !== "TimeoutError") {
        throw error;
      }

      const cause =
        error instanceof Error && error.cause !== undefined ? errorMessage(error.cause) : errorMessage(error);
      throw new GatewayError(
        `Cannot reach the OMP gateway at ${this.baseUrl}. Is \`omp auth-gateway serve\` running? (${cause})`,
      );
    }

    if (!response.ok) {
      throw await responseError(response, path, this.token !== undefined);
    }

    return response;
  }
}

/**
 * A signal that is aborted together with the given one, or once the time is up.
 */
function withTimeout(signal: AbortSignal | undefined, milliseconds: number): AbortSignal {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new GatewayProtocolError("The OMP gateway sent a reply that is not valid JSON.");
  }
}

/**
 * Turns a failed HTTP answer into the matching error.
 *
 * A 401 can mean two things. The gateway's own check answers
 * `{ "error": "unauthorized" }`, so our token is wrong or missing. A provider's failure
 * arrives as `{ "error": { "type", "message" } }`, so OMP's login at the provider is the
 * problem and a new gateway token wouldn't help.
 */
async function responseError(response: Response, path: string, hasToken: boolean): Promise<GatewayError> {
  const text = await response.text().catch(() => "");
  let error: unknown;

  try {
    const body: unknown = JSON.parse(text);
    error = isRecord(body) ? body["error"] : undefined;
  } catch {}

  if (response.status === 401 && error === "unauthorized") {
    return new GatewayTokenError(hasToken);
  }

  if (response.status === 404 && !isRecord(error)) {
    return new GatewayProtocolError(`The OMP gateway does not support ${path}.`);
  }

  const message = isRecord(error) ? nonEmptyString(error["message"]) : nonEmptyString(error);
  const retryAfter = Number(response.headers.get("retry-after") ?? Number.NaN);
  return new GatewayError(
    message ?? `The OMP gateway answered with HTTP ${response.status}.`,
    response.status,
    Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
  );
}

/**
 * Checks the model list and keeps the chat models. A model without a `kind` is a chat model.
 * Broken rows are counted instead of thrown, so that one of them can't hide all the others.
 */
export function parseModels(body: unknown): Omit<Discovery, "version"> {
  if (!isRecord(body) || !Array.isArray(body["models"])) {
    throw new GatewayProtocolError("The OMP gateway sent a model list in an unknown format.");
  }

  const models = new Map<string, GatewayModel>();
  let otherKinds = 0;
  let malformed = 0;

  for (const row of body["models"] as unknown[]) {
    if (isRecord(row) && row["kind"] !== undefined && row["kind"] !== "chat") {
      otherKinds++;
      continue;
    }

    const model = parseModel(row);

    if (model === undefined) {
      malformed++;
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
 * Checks one row of the model list. Returns `undefined` if a field is missing that the
 * extension can't do without.
 */
function parseModel(row: unknown): GatewayModel | undefined {
  if (!isRecord(row)) {
    return undefined;
  }

  const [id, name, api, provider] = [row["id"], row["name"], row["api"], row["provider"]].map(nonEmptyString);

  if (
    id === undefined ||
    name === undefined ||
    api === undefined ||
    provider === undefined ||
    !Array.isArray(row["input"])
  ) {
    return undefined;
  }

  const thinking = isRecord(row["thinking"]) ? row["thinking"] : {};
  const efforts = Array.isArray(thinking["efforts"])
    ? [...new Set(thinking["efforts"].filter((effort): effort is string => nonEmptyString(effort) !== undefined))]
    : [];
  return stripUndefined({
    id: id,
    name: name,
    api: api,
    provider: provider,
    reasoning: row["reasoning"] === true,
    efforts: efforts,
    defaultEffort: nonEmptyString(thinking["defaultLevel"]),
    requiresEffort: thinking["requiresEffort"] === true,
    imageInput: row["input"].includes("image"),
    contextWindow: positiveInteger(row["contextWindow"]),
    maxContextWindow: positiveInteger(row["maxContextWindow"]),
    maxTokens: positiveInteger(row["maxTokens"]),
    omitMaxOutputTokens: row["omitMaxOutputTokens"] === true,
    supportsTools: row["supportsTools"] !== false,
    cost: parseCost(row["cost"]),
    pricingStatus: nonEmptyString(row["pricingStatus"]),
    description: nonEmptyString(row["description"])?.trim(),
    isBeta: row["isBeta"] === true,
  }) as unknown as GatewayModel;
}

/**
 * Reads the prices of a model. Without prices for input and output the cost counts as
 * unknown. The cache prices are optional.
 */
function parseCost(value: unknown): ModelCost | undefined {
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
 * Leaves out fields that are `undefined`, because the types of this project treat a
 * missing field and an undefined one differently.
 */
function stripUndefined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));
}

/**
 * Compares the first three numbers of two versions. The result is negative if `a` is
 * older, positive if it is newer and 0 if they are equal.
 */
export function compareVersions(a: string, b: string): number {
  const parts = (version: string): number[] => version.split(/[.\-+]/, 3).map(Number);
  const [left, right] = [parts(a), parts(b)];

  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);

    if (difference !== 0) {
      return difference;
    }
  }

  return 0;
}
