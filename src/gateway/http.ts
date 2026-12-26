import type { IncomingMessage, RequestOptions } from "node:http";
import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import { addAbortSignal } from "node:stream";
import { withoutUndefined } from "../shared.ts";

/**
 * How long the gateway may be silent before the connection counts as dead: 5 minutes.
 * While a model thinks, OMP sends a comment every 15 seconds, so only a dead connection
 * is silent for that long.
 */
const SILENCE_TIMEOUT_MS = 300_000;

/**
 * What to send.
 */
export interface HttpRequest {
  readonly headers?: Record<string, string>;

  /**
   * Without it, this is a GET request, otherwise a POST request.
   */
  readonly body?: string;

  /**
   * Ends the request when it is aborted. The request then fails with the signal's reason.
   */
  readonly signal: AbortSignal;
}

/**
 * Sends a request and returns the answer once its headers have arrived. Aborting the
 * signal ends the request at any time, and reading the answer then fails.
 *
 * This doesn't use `fetch`, because VS Code replaces it for extensions. With the setting
 * `http.systemCertificates`, which is on by default, that version loads the system's
 * certificates before every request, even if the address starts with `http://`.
 * If loading them never ends, neither does the request, and it doesn't react to its
 * signal either.
 *
 * VS Code also extends Node's modules, so proxies and the system's certificates still work.
 * But there it loads the certificates only for `https://`. The signal is watched here and
 * not by Node, which wouldn't report an abort before there is a connection.
 *
 * Redirects are not followed. They could carry the token to another host.
 */
export async function sendRequest(url: string, options: HttpRequest): Promise<IncomingMessage> {
  const { headers, body, signal } = options;
  signal.throwIfAborted();
  const send = url.toLowerCase().startsWith("https:") ? requestHttps : requestHttp;

  return new Promise((resolve, reject) => {
    const request = send(
      url,
      withoutUndefined<RequestOptions>({
        method: body === undefined ? "GET" : "POST",
        headers: headers,
      }),
    );

    const fail = (error: Error): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(error);
      request.destroy();
    };

    const abort = (): void => fail(signal.reason as Error);
    const silent = (): Error => new Error("no answer for 5 minutes");
    const timer = setTimeout(() => fail(silent()), SILENCE_TIMEOUT_MS);
    signal.addEventListener("abort", abort);

    // Errors can still come after the promise is settled. Without a listener, Node would
    // report them as uncaught.
    request.on("error", fail);
    request.on("response", (response) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      response.on("error", () => {});
      addAbortSignal(signal, response);
      response.setTimeout(SILENCE_TIMEOUT_MS, () => response.destroy(silent()));
      resolve(response);
    });
    request.end(body);
  });
}
