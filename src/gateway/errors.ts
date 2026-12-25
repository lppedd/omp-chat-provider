import { errorMessage } from "../shared.ts";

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
   * How long the provider asks to wait.
   */
  readonly retryAfterMs?: number | undefined;
}

/**
 * Something went wrong between this extension and the model. The texts are written for the
 * user: `title` says what is wrong, `detail` says more, and `message` has both.
 */
export class GatewayError extends Error {
  readonly detail: string | undefined;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(
    readonly title: string,
    { detail, status, retryAfterMs }: GatewayErrorOptions = {},
  ) {
    super(detail === undefined ? title : `${title} ${detail}`);
    this.name = "GatewayError";
    this.detail = detail;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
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
 * There was no answer. `cause` is the error of the request.
 */
export class GatewayUnreachableError extends GatewayError {
  constructor(url: string, cause: unknown) {
    super(`Cannot reach the OMP gateway at ${url}.`, {
      detail: `Is \`omp auth-gateway serve\` running? (${networkReason(cause)})`,
    });
    this.name = "GatewayUnreachableError";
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
 * Whether a failed request means that the connection to the gateway may be broken, and not
 * only this request.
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
 * The error of an abort only says that there was one, and its cause tells the reason, such
 * as a timeout. Two of Node's errors need help: if the server closes the connection in the
 * middle of an answer, the message is only "aborted". And if a name such as `localhost`
 * stands for several addresses and none answers, there is only a code.
 */
export function networkReason(error: unknown): string {
  const reason = error instanceof Error && error.cause !== undefined ? error.cause : error;
  const message = errorMessage(reason);

  if (message === "aborted") {
    return "other side closed";
  }

  return message || String((reason as NodeJS.ErrnoException).code);
}
