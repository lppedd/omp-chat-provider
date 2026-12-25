import { errorMessage } from "../shared.ts";

/**
 * Something went wrong between this extension and the model. The message is written for
 * the user.
 *
 * `status` is the HTTP status, if there was one. It can come from the gateway or from the
 * provider behind it. `retryAfterMs` is how long the provider asks to wait.
 */
export class GatewayError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

/**
 * The gateway refused our own token. This is different from a provider refusing OMP's
 * login: only this error can be fixed by entering another gateway token.
 */
export class GatewayTokenError extends GatewayError {
  constructor(hasToken: boolean) {
    super(
      `The OMP gateway ${hasToken ? "rejected the token" : "needs a token"}. ` +
        'Run "OMP Chat Provider: Set Gateway Token" and paste the output of `omp auth-gateway token`.',
      401,
    );
    this.name = "GatewayTokenError";
  }
}

/**
 * The connection to the gateway ended in the middle of an answer. `cause` is the error
 * that ended it, if there was one.
 */
export class GatewayConnectionLostError extends GatewayError {
  constructor(cause?: unknown) {
    const reason = cause === undefined ? "" : ` (${networkReason(cause)})`;
    super(`The connection to the OMP gateway ended before the reply was complete.${reason}`);
    this.name = "GatewayConnectionLostError";
  }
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

/**
 * There was an answer, but not one this extension understands. Either the server isn't an
 * OMP gateway, or its version doesn't match.
 */
export class GatewayProtocolError extends GatewayError {
  constructor(message: string) {
    super(message);
    this.name = "GatewayProtocolError";
  }
}
