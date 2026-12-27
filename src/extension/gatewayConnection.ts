import type { Disposable, LogOutputChannel } from "vscode";
import type { Discovery } from "../gateway/client.ts";
import type { GatewayEndpoint } from "../gateway/endpoint.ts";
import type { Notice, NoticeSource } from "../notices.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { EventEmitter } from "vscode";
import { BackgroundTask } from "../backgroundTask.ts";
import { GatewayClient } from "../gateway/client.ts";
import { GatewayError, GatewayTokenError, GatewayUrlError, isConnectionError } from "../gateway/errors.ts";
import { TESTED_GATEWAY_MAJOR } from "../gateway/protocol.ts";
import { describeError, OutcomeLog } from "../log.ts";
import { errorMessage, withoutUndefined } from "../shared.ts";
import { IGatewayEndpoint, ILog } from "../injectionTokens.ts";
import { GatewayLauncher } from "../launch/gatewayLauncher.ts";
import { RetryWait } from "./retryWait.ts";

/**
 * How long the last answer counts as current: 15 seconds.
 */
const FRESH_MS = 15_000;

/**
 * How long to wait after the first failure before trying again: 10 seconds.
 */
const FIRST_RETRY_MS = 10_000;

/**
 * The longest wait between two automatic attempts: 5 minutes.
 */
const MAX_RETRY_MS = 5 * 60_000;

/**
 * `connecting` lasts until the first attempt to reach the current gateway has ended.
 * Later attempts change nothing until they succeed or fail.
 */
export type ConnectionState = "connecting" | "connected" | "failed";

/**
 * Keeps in touch with the gateway: connects, notices when that stops working, and tries again.
 *
 * Connecting means reading the models, because only that request shows whether the
 * gateway accepts the token. The answer is kept in `discovery`, and `ModelRegistry` makes
 * VS Code's models of it. VS Code asks for them often and at any time, so an answer is
 * good for 15 seconds. If the gateway can't be reached, the last answer stays, and it is
 * tried again after a wait, which grows as long as the gateway is away.
 */
export class GatewayConnection implements NoticeSource {
  private readonly stateChanged = new EventEmitter<ConnectionState>();
  private readonly noticesChanged = new EventEmitter<void>();
  private readonly task = new BackgroundTask((signal, scheduled) => this.discover(signal, scheduled));
  private readonly retryWait = new RetryWait(FIRST_RETRY_MS, MAX_RETRY_MS);
  private readonly log: OutcomeLog;
  private readonly subscriptions: readonly Disposable[];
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
    @Inject(GatewayLauncher) private readonly launcher: GatewayLauncher,
  ) {
    this.log = new OutcomeLog(log, "connection");
    this.subscriptions = [
      endpoint.onDidChange(() => {
        this.reset();
        void this.reconnect();
      }),
      launcher.onDidChange(() => {
        if (this.canRetry) {
          void this.reconnect();
        }
      }),
    ];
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
   * Whether there is no connection, and trying again can help. A rejected token or an
   * address that isn't valid has to be corrected instead.
   */
  get canRetry(): boolean {
    const error = this.lastError;
    return error !== undefined && !(error instanceof GatewayTokenError) && !(error instanceof GatewayUrlError);
  }

  /**
   * Tells the user why there is no connection, or what is unusual about it. While the
   * first attempt is still running, there is nothing to tell.
   */
  get notices(): readonly Notice[] {
    return this.lastError === undefined ? this.remarks : [connectionNotice(this.lastError)];
  }

  /**
   * Makes sure that the models are up to date, because VS Code wants them. This only asks
   * the gateway if the last attempt is at least 15 seconds old, and joins an attempt that
   * is already running.
   *
   * Like `reconnect`, it never throws. After a failure, `error` says what went wrong.
   */
  async refresh(): Promise<void> {
    if (this.task.isRunning || Date.now() - this.refreshedAt >= FRESH_MS) {
      await this.task.run();
    }
  }

  /**
   * Asks the gateway in any case. This replaces an attempt that is already running,
   * because that one may use an old address or token, or have begun before the gateway
   * went away.
   */
  async reconnect(): Promise<void> {
    await this.task.restart();
  }

  /**
   * Tells that a request to the gateway failed. If the reason may be the connection, it
   * is checked again. Everyone who sends requests should report errors here, or they
   * would only be noticed the next time the models are read.
   */
  async reportFailure(error: unknown): Promise<void> {
    if (isConnectionError(error)) {
      await this.reconnect();
    }
  }

  /**
   * Tells that the gateway has begun to answer a request. If the last attempt to connect
   * had failed, the gateway is back, and it is connected now instead of at the next
   * attempt, which can be minutes away.
   */
  async reportSuccess(): Promise<void> {
    if (this.state === "failed") {
      await this.reconnect();
    }
  }

  dispose(): void {
    this.disposed = true;

    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }

    this.task.stop();
    this.stateChanged.dispose();
    this.noticesChanged.dispose();
  }

  /**
   * Forgets the answer, because it came from another gateway or with another token.
   */
  private reset(): void {
    this.task.stop();
    this.log.reset("The address or the token has changed.");
    this.refreshedAt = 0;
    this.retryWait.reset();
    this.lastError = undefined;
    this.remarks = [];
    this.lastDiscovery = undefined;
    this.stateChanged.fire(this.state);
    this.noticesChanged.fire();
  }

  /**
   * Connects once and records the outcome, unless `signal` was aborted in the meantime.
   *
   * Only automatic attempts, which are `scheduled`, make the next wait longer.
   * Others, such as those after a failed chat, can come many at a time and say nothing
   * about how long the gateway has been away.
   */
  private async discover(signal: AbortSignal, scheduled: boolean): Promise<void> {
    // A chat that is cut off when the extension stops still reports its failure. The log
    // is closed by then, and nobody would stop another attempt.
    if (this.disposed) {
      return;
    }

    if (scheduled) {
      this.retryWait.increase();
    }

    try {
      const url = this.endpoint.getUrl();
      const discovery = await this.connect(url, signal);

      if (signal.aborted) {
        return;
      }

      this.lastError = undefined;
      this.retryWait.reset();
      this.lastDiscovery = discovery;
      this.remarks = remarksAbout(discovery);
      this.log.succeeded(
        this.remarks.some((remark) => remark.severity === "warning") ? "warn" : "info",
        successMessage(url, discovery, this.remarks),
      );
    } catch (error) {
      if (signal.aborted) {
        return;
      }

      this.lastError = error;

      if (error instanceof GatewayUrlError) {
        // Only a change of the settings can help here, and that is noticed anyway.
        this.log.failed("error", describeError(error));
      } else {
        this.task.schedule(this.retryWait.ms);
        this.log.failed("error", describeError(error), this.retryWait.ms);
      }
    }

    this.refreshedAt = Date.now();
    this.stateChanged.fire(this.state);
    this.noticesChanged.fire();
  }

  /**
   * Reads the models. If that fails, it is tried a second time if the launcher could do
   * something about the reason, such as starting the gateway. Meanwhile, nobody is told
   * about a failure, and whoever waits for the models waits for the start too.
   */
  private async connect(url: string, signal: AbortSignal): Promise<Discovery> {
    const discover = async (): Promise<Discovery> =>
      new GatewayClient(url, await this.endpoint.getToken(url)).discover(signal);

    try {
      return await discover();
    } catch (error) {
      if (signal.aborted || !(await this.launcher.recover(url, error))) {
        throw error;
      }

      return discover();
    }
  }
}

/**
 * Words a connection error for the tooltip of the status bar item, which opens the menu
 * when it is clicked.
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
 * Words a successful attempt for the log.
 */
function successMessage(url: string, discovery: Discovery, remarks: readonly Notice[]): string {
  const { version, models, otherKinds, malformed } = discovery;
  return [
    `Connected to OMP gateway ${version} at ${url}: ${models.length} chat models, ${otherKinds} other models hidden.`,
    ...remarks.map((remark) => `${remark.title} ${remark.detail}`),
    ...(malformed.length > 0 ? [`Missing or invalid: ${shortList(malformed)}.`] : []),
  ].join(" ");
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
function remarksAbout(discovery: Discovery): Notice[] {
  const { version, malformed } = discovery;
  const remarks: Notice[] = [];
  const skipped = malformed.length;

  if (skipped === 0 && discovery.models.length === 0) {
    remarks.push({
      severity: "warning",
      title: "The OMP gateway offers no chat models.",
      detail: "Run `omp auth-broker login` in a terminal to sign in to a provider.",
    });
  }

  if (skipped > 0) {
    remarks.push({
      severity: "warning",
      title: skipped === 1 ? "1 model was skipped." : `${skipped} models were skipped.`,
      detail: `The OMP gateway describes ${skipped === 1 ? "it" : "them"} in an unknown format.`,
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
