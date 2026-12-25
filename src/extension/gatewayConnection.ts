import type { Disposable, LogOutputChannel } from "vscode";
import type { Discovery } from "../gateway/client.ts";
import type { GatewayEndpoint } from "../gateway/endpoint.ts";
import type { Notice, NoticeSource } from "../notices.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { EventEmitter } from "vscode";
import { GatewayClient } from "../gateway/client.ts";
import { GatewayError, GatewayTokenError, GatewayUrlError, isConnectionError } from "../gateway/errors.ts";
import { TESTED_GATEWAY_MAJOR } from "../gateway/protocol.ts";
import { LatestRun } from "../latestRun.ts";
import { describeError, OutcomeLog } from "../log.ts";
import { errorMessage, withoutUndefined } from "../shared.ts";
import { IGatewayEndpoint, ILog } from "../injectionTokens.ts";

/**
 * How long the last answer counts as current: 15 seconds.
 */
const FRESH_MS = 15_000;

/**
 * How long to wait after the first failure: 10 seconds. The wait doubles with every
 * automatic attempt.
 */
const FIRST_RETRY_MS = 10_000;

/**
 * The longest wait between two attempts: 5 minutes.
 */
const MAX_RETRY_MS = 5 * 60_000;

/**
 * `connecting` lasts until the first attempt to reach the current gateway has ended. Later
 * attempts change nothing until they succeed or fail.
 */
export type ConnectionState = "connecting" | "connected" | "failed";

/**
 * Keeps in touch with the gateway: connects, notices when that stops working, and tries
 * again.
 *
 * Connecting means reading the models, because only that request shows whether the gateway
 * accepts the token. The answer is kept in `discovery`, and `ModelRegistry` makes VS Code's
 * models of it. VS Code asks for them often and at any time, so an answer is good for 15
 * seconds. If the gateway can't be reached, the last answer stays, and it is tried again
 * after 10 seconds, then at growing intervals of up to 5 minutes.
 */
export class GatewayConnection implements NoticeSource {
  private readonly stateChanged = new EventEmitter<ConnectionState>();
  private readonly noticesChanged = new EventEmitter<void>();
  private readonly latest = new LatestRun();
  private readonly log: OutcomeLog;
  private readonly subscription: Disposable;
  private lastDiscovery: Discovery | undefined;

  /**
   * When the last attempt ended, in milliseconds since 1970. Failed ones count too, so
   * that a gateway that is away isn't asked every time VS Code wants the models.
   */
  private refreshedAt = 0;

  private lastError: unknown;

  /**
   * What is unusual about the gateway, as far as the last successful attempt has shown.
   */
  private remarks: readonly Notice[] = [];

  private retry: NodeJS.Timeout | undefined;
  private retryDelay = FIRST_RETRY_MS;
  private disposed = false;

  /**
   * Fires after every attempt, even if the state is still the same, and with `connecting`
   * when the address or the token has changed. Everything known about the gateway is then
   * out of date.
   */
  readonly onDidChangeState = this.stateChanged.event;

  readonly onDidChangeNotices = this.noticesChanged.event;

  constructor(
    @Inject(IGatewayEndpoint) private readonly endpoint: GatewayEndpoint,
    @Inject(ILog) log: LogOutputChannel,
  ) {
    this.log = new OutcomeLog(log, "connection");
    this.subscription = endpoint.onDidChange(() => {
      this.reset();
      void this.refresh(true);
    });
  }

  get state(): ConnectionState {
    if (this.refreshedAt === 0) {
      return "connecting";
    }

    return this.lastError === undefined ? "connected" : "failed";
  }

  /**
   * What the gateway offers, from the last attempt that worked.
   */
  get discovery(): Discovery | undefined {
    return this.lastDiscovery;
  }

  /**
   * Why the last refresh failed, or `undefined` if it worked.
   */
  get error(): unknown {
    return this.lastError;
  }

  /**
   * Tells the user why there is no connection, or what is unusual about it. While the first
   * attempt is still running, there is nothing to tell.
   */
  get notices(): readonly Notice[] {
    return this.lastError === undefined ? this.remarks : [connectionNotice(this.lastError)];
  }

  /**
   * Connects, unless the last attempt is less than 15 seconds old.
   *
   * It never throws. After a failure, `error` says what went wrong. `force` always asks
   * the gateway. It replaces an attempt that is already running, because that one may use an
   * old address or token.
   */
  async refresh(force = false): Promise<void> {
    if (force) {
      this.latest.abandon();
    }

    if (force || this.latest.isRunning || Date.now() - this.refreshedAt >= FRESH_MS) {
      await this.latest.run((signal) => this.discover(signal));
    }
  }

  /**
   * Tells that a request to the gateway failed. If the reason may be the connection, it is
   * checked again. Everyone who sends requests should report errors here, or they would only
   * be noticed the next time the models are read.
   */
  async reportFailure(error: unknown): Promise<void> {
    if (isConnectionError(error)) {
      await this.refresh(true);
    }
  }

  /**
   * Tells that the gateway has begun to answer a request. If the last attempt to connect had
   * failed, the gateway is back, and it is connected now instead of at the next attempt, which
   * can be minutes away.
   */
  async reportSuccess(): Promise<void> {
    if (this.state === "failed") {
      await this.refresh(true);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    this.latest.abandon();
    clearTimeout(this.retry);
    this.stateChanged.dispose();
    this.noticesChanged.dispose();
  }

  /**
   * Forgets the answer, because it came from another gateway or with another token.
   */
  private reset(): void {
    this.latest.abandon();
    this.log.reset("The address or the token has changed.");
    this.refreshedAt = 0;
    this.retryDelay = FIRST_RETRY_MS;
    this.lastError = undefined;
    this.remarks = [];
    this.lastDiscovery = undefined;
    this.stateChanged.fire(this.state);
    this.noticesChanged.fire();
  }

  /**
   * Connects once and records the outcome, unless `signal` was aborted in the
   * meantime.
   */
  private async discover(signal: AbortSignal): Promise<void> {
    clearTimeout(this.retry);

    try {
      const url = this.endpoint.getUrl();
      const client = new GatewayClient(url, await this.endpoint.getToken(url));
      const discovery = await client.discover(signal);

      if (signal.aborted) {
        return;
      }

      this.lastError = undefined;
      this.retryDelay = FIRST_RETRY_MS;
      this.lastDiscovery = discovery;
      const { version, models, otherKinds, malformed } = discovery;
      this.remarks = remarksAbout(version, malformed.length);
      const message = [
        `Connected to OMP gateway ${version} at ${url}: ${models.length} chat models, ${otherKinds} other models hidden.`,
        ...this.remarks.map(({ title, detail }) => `${title} ${detail}`),
        ...(malformed.length > 0 ? [`Missing or invalid: ${shortList(malformed)}.`] : []),
      ].join(" ");

      this.log.succeeded(this.remarks.some(({ severity }) => severity === "warning") ? "warn" : "info", message);
    } catch (error) {
      if (signal.aborted) {
        return;
      }

      this.lastError = error;
      // Only a change of the settings can help here, and that is noticed anyway.
      const retry = !(error instanceof GatewayUrlError);
      this.log.failed("error", describeError(error), retry ? this.retryDelay : undefined);

      if (retry) {
        this.scheduleRetry();
      }
    }

    this.refreshedAt = Date.now();
    this.stateChanged.fire(this.state);
    this.noticesChanged.fire();
  }

  /**
   * Tries again later. Only these attempts make the next wait longer. Others, such as those
   * after a failed chat, can come many at a time and say nothing about how long the gateway
   * has been away.
   */
  private scheduleRetry(): void {
    if (this.disposed) {
      return;
    }

    this.retry = setTimeout(() => {
      this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_MS);
      void this.refresh(true);
    }, this.retryDelay);
    this.retry.unref?.();
  }
}

/**
 * Words a connection error for the tooltip of the status bar item, which opens the menu when
 * it is clicked.
 */
function connectionNotice(error: unknown): Notice {
  if (!(error instanceof GatewayError)) {
    return {
      severity: "error",
      title: "Cannot connect to the OMP gateway.",
      detail: errorMessage(error),
    };
  }

  return withoutUndefined<Notice>({
    severity: "error",
    title: error.title,
    detail:
      error instanceof GatewayTokenError ? "Click to open the menu, then choose Set Gateway Token." : error.detail,
  });
}

/**
 * Joins the first five texts, because a new format could concern every model.
 */
function shortList(texts: readonly string[]): string {
  const rest = texts.length - 5;
  return texts.slice(0, 5).join(", ") + (rest > 0 ? ` and ${rest} more` : "");
}

/**
 * Tells what may not work with this gateway, although it is connected.
 */
function remarksAbout(version: string, malformed: number): Notice[] {
  const remarks: Notice[] = [];

  if (malformed > 0) {
    remarks.push({
      severity: "warning",
      title: malformed === 1 ? "1 model was skipped." : `${malformed} models were skipped.`,
      detail: `The OMP gateway describes ${malformed === 1 ? "it" : "them"} in an unknown format.`,
    });
  }

  if (Number.parseInt(version, 10) > TESTED_GATEWAY_MAJOR) {
    remarks.push({
      severity: "information",
      title: `OMP gateway ${version} is newer than the tested version.`,
      detail: `This extension was tested with version ${TESTED_GATEWAY_MAJOR}, so some features may not work.`,
    });
  }

  return remarks;
}
