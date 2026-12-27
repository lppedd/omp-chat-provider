import { errorMessage, isRecord } from "../shared.ts";
import { moment, timeZone } from "../time.ts";

/**
 * What OMP appends to an error message if the provider said how long to wait, such as
 * " retry-after-ms=30000". The pattern is as tolerant as OMP's own.
 */
const RETRY_AFTER = /(?:^|\s)retry-after-ms=(\d+(?:\.\d+)?)(?=\s|$)/i;

/**
 * The HTTP statuses of a provider that will answer later: a rate limit, an unavailable
 * service, and Anthropic's own one for an overload.
 */
const BUSY_STATUSES: ReadonlyArray<number | undefined> = [429, 503, 529];

/**
 * The longest wait that is believed: 300 days. The text for the user has no year.
 */
const MAX_RETRY_AFTER_MS = 300 * 24 * 60 * 60_000;

interface GatewayErrorOptions {
  /**
   * The reason, or what to do about it.
   */
  readonly detail?: string | undefined;

  /**
   * The HTTP status, if there was one. It can come from the gateway or from the provider
   * behind it.
   */
  readonly status?: number | undefined;

  /**
   * How long the provider asks to wait before the next request.
   */
  readonly retryAfterMs?: number | undefined;
}

/**
 * Something went wrong between this extension and the model. The texts are written for
 * the user: `title` says what is wrong, `detail` says more, and `message` has both.
 */
export class GatewayError extends Error {
  readonly detail: string | undefined;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(
    readonly title: string,
    options: GatewayErrorOptions = {},
  ) {
    super(options.detail === undefined ? title : `${title} ${options.detail}`);
    this.name = "GatewayError";
    this.detail = options.detail;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/**
 * There is no address to connect to. `reason` says what is wrong with the one in the
 * settings, and is missing if none is set.
 */
export class GatewayUrlError extends GatewayError {
  constructor(reason?: string) {
    super(
      reason === undefined
        ? "No address of the OMP gateway is set."
        : "The address of the OMP gateway in the settings is not valid.",
      { detail: reason ?? 'Run "OMP Chat Provider: Configure Gateway Connection" to enter it.' },
    );
    this.name = "GatewayUrlError";
  }
}

/**
 * The gateway refused our own token. This is different from a provider refusing OMP's
 * login: only this error can be fixed by entering another gateway token.
 */
export class GatewayTokenError extends GatewayError {
  constructor(url: string, hasToken: boolean) {
    super(`The OMP gateway at ${url} ${hasToken ? "rejected the token" : "needs a token"}.`, {
      detail: 'Run "OMP Chat Provider: Set Gateway Token" and paste the output of `omp auth-gateway token`.',
      status: 401,
    });
    this.name = "GatewayTokenError";
  }
}

/**
 * The gateway lets our token chat, but not read the quotas. Such tokens come from
 * `omp auth-gateway serve --clients`.
 */
export class QuotaAccessError extends GatewayError {
  declare readonly detail: string;

  constructor() {
    super("This gateway token can't read quotas.", {
      detail: "Chats work as usual. To see quotas, use the gateway's main token.",
      status: 403,
    });
    this.name = "QuotaAccessError";
  }
}

/**
 * Turns an error message of OMP into an error for the user. The message is mostly the provider's.
 * If it says how long to wait, that becomes a sentence with the time.
 *
 * OMP looks for the wait in the headers of every failed answer. Some of them only say
 * when a limit starts anew, which doesn't fix an invalid request or a crashed server.
 * It is therefore only shown if the provider has a limit or too much to do.
 */
export function modelRequestError(message: string | undefined, status: number | undefined): GatewayError {
  const milliseconds = Number(RETRY_AFTER.exec(message ?? "")?.[1]);
  const text = message?.replace(RETRY_AFTER, "").trim() || "The model request failed.";
  // Without a wait in the message, `milliseconds` is `NaN`, and this is false.
  const showsWait = BUSY_STATUSES.includes(status) && milliseconds <= MAX_RETRY_AFTER_MS;

  if (!showsWait) {
    return new GatewayError(text, { status: status });
  }

  // The text shows no seconds, so it names the next full minute, or it would be too early.
  const time = Math.ceil((Date.now() + milliseconds) / 60_000) * 60_000;
  return new GatewayError(/[.!?]$/.test(text) ? text : `${text}.`, {
    detail: `You can try again after ${moment(time, time)} (${timeZone(time)}).`,
    status: status,
    retryAfterMs: milliseconds,
  });
}

/**
 * There was no answer. `cause` is the error of the request.
 */
export class GatewayUnreachableError extends GatewayError {
  /**
   * Whether the computer has refused the connection, so no program listens there. Anything
   * else, such as a timeout, can also come from a server that hangs.
   */
  readonly refused: boolean;

  constructor(
    readonly url: string,
    cause: unknown,
  ) {
    super(`Cannot reach the OMP gateway at ${url}.`, {
      detail: `Is \`omp auth-gateway serve\` running? (${networkReason(cause)})`,
    });
    this.name = "GatewayUnreachableError";
    this.refused = isRecord(cause) && cause["code"] === "ECONNREFUSED";
  }
}

/**
 * The gateway isn't running, and starting it has failed.
 */
export class GatewayStartError extends GatewayError {
  constructor(title: string, detail: string) {
    super(title, { detail: detail });
    this.name = "GatewayStartError";
  }
}

/**
 * The connection to the gateway ended in the middle of an answer. `cause` is the error
 * that ended it, if there was one.
 */
export class GatewayConnectionLostError extends GatewayError {
  constructor(cause?: unknown) {
    super("The connection to the OMP gateway ended before the reply was complete.", {
      detail: cause === undefined ? undefined : `(${networkReason(cause)})`,
    });
    this.name = "GatewayConnectionLostError";
  }
}

/**
 * There was an answer, but not one this extension understands. Either the server isn't an
 * OMP gateway, or its version doesn't match.
 */
export class GatewayProtocolError extends GatewayError {
  constructor(title: string, detail?: string) {
    super(title, { detail: detail });
    this.name = "GatewayProtocolError";
  }
}

/**
 * Whether a failed request means that the connection to the gateway may be broken, and
 * not only this request.
 */
export function isConnectionError(error: unknown): boolean {
  return (
    error instanceof GatewayTokenError ||
    error instanceof GatewayUnreachableError ||
    error instanceof GatewayConnectionLostError
  );
}

/**
 * Says why a request failed.
 *
 * The error of an abort only says that there was one, and its cause tells the reason,
 * such as a timeout. Two of Node's errors need help: if the server closes the connection
 * in the middle of an answer, the message is only "aborted". And if a name such as
 * `localhost` stands for several addresses and none answers, there is only a code.
 */
function networkReason(error: unknown): string {
  const reason = error instanceof Error && error.cause !== undefined ? error.cause : error;
  const message = errorMessage(reason);

  if (message === "aborted") {
    return "other side closed";
  }

  return message || String((reason as NodeJS.ErrnoException).code);
}
