import type { Disposable, LogOutputChannel } from "vscode";
import type { Connection } from "../gateway/connection.ts";
import type { Notice, NoticeSource } from "../notices.ts";
import type { OmpModel } from "./models.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { EventEmitter } from "vscode";
import { GatewayClient } from "../gateway/client.ts";
import { GatewayError, GatewayTokenError, isConnectionError } from "../gateway/errors.ts";
import { TESTED_GATEWAY_MAJOR } from "../gateway/protocol.ts";
import { LatestRun } from "../latestRun.ts";
import { errorMessage, withoutUndefined } from "../shared.ts";
import { IConnection, ILog } from "../injectionTokens.ts";
import { toOmpModels } from "./models.ts";

/**
 * How long the list of models counts as current: 15 seconds.
 */
const FRESH_MS = 15_000;

/**
 * How long to wait after the first failure: 10 seconds. The wait doubles with every
 * further failure.
 */
const FIRST_RETRY_MS = 10_000;

/**
 * The longest wait between two attempts: 5 minutes.
 */
const MAX_RETRY_MS = 5 * 60_000;

/**
 * Keeps the list of chat models that the gateway offers.
 *
 * VS Code asks for the models often and at any time, so the list is cached for 15
 * seconds. If the gateway can't be reached, the last known models stay, and it is tried
 * again after 10 seconds, then at growing intervals of up to 5 minutes.
 */
export class ModelRegistry implements NoticeSource {
  private readonly changed = new EventEmitter<void>();
  private readonly refreshed = new EventEmitter<void>();
  private readonly wasReset = new EventEmitter<void>();
  private readonly noticesChanged = new EventEmitter<void>();
  private readonly latest = new LatestRun();
  private readonly subscription: Disposable;
  private known: OmpModel[] = [];

  /**
   * The current models as text, to notice whether a refresh changed anything.
   */
  private fingerprint = "";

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
   * Fires when the list of models is no longer the same.
   */
  readonly onDidChange = this.changed.event;

  /**
   * Fires after every attempt to read the models, also after a failed one.
   */
  readonly onDidRefresh = this.refreshed.event;

  /**
   * Fires when the gateway or its token is no longer the same, so that everything known
   * about it is out of date.
   */
  readonly onDidReset = this.wasReset.event;

  readonly onDidChangeNotices = this.noticesChanged.event;

  constructor(
    @Inject(IConnection) private readonly connection: Connection,
    @Inject(ILog) private readonly log: LogOutputChannel,
  ) {
    this.subscription = connection.onDidChange(() => {
      this.reset();
      void this.refresh(true);
    });
  }

  get models(): readonly OmpModel[] {
    return this.known;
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
   * Whether the first attempt to reach the current gateway has not ended yet. Until then,
   * having no models says nothing.
   */
  get isConnecting(): boolean {
    return this.refreshedAt === 0;
  }

  /**
   * Returns the models, and reads them from the gateway first if they are older than 15
   * seconds.
   *
   * It never throws. After a failure it returns the last known models, and `error` says
   * what went wrong. `force` always asks the gateway. It replaces a refresh that is
   * already running, because that one may use an old address or token.
   */
  async refresh(force = false): Promise<readonly OmpModel[]> {
    if (force) {
      this.latest.abandon();
    }

    if (force || this.latest.isRunning || Date.now() - this.refreshedAt >= FRESH_MS) {
      await this.latest.run((signal) => this.discover(signal));
    }

    return this.models;
  }

  /**
   * Checks the connection again if a request to the gateway failed in a way that points to
   * it. Everyone who sends requests should report errors here, or they would only be noticed
   * the next time the models are read.
   */
  async checkAfter(error: unknown): Promise<void> {
    if (isConnectionError(error)) {
      await this.refresh(true);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    this.latest.abandon();
    clearTimeout(this.retry);
    this.changed.dispose();
    this.refreshed.dispose();
    this.wasReset.dispose();
    this.noticesChanged.dispose();
  }

  /**
   * Forgets the models, because they came from another gateway or with another token.
   */
  private reset(): void {
    this.latest.abandon();
    this.refreshedAt = 0;
    this.retryDelay = FIRST_RETRY_MS;
    this.lastError = undefined;
    this.remarks = [];
    this.update([]);
    this.wasReset.fire();
    this.noticesChanged.fire();
  }

  /**
   * Reads the models once and records the outcome, unless `signal` was aborted in the
   * meantime.
   */
  private async discover(signal: AbortSignal): Promise<void> {
    clearTimeout(this.retry);
    const url = this.connection.url;

    try {
      const client = new GatewayClient(url, await this.connection.token(url));
      const { version, models, otherKinds, malformed } = await client.discover(signal);

      if (signal.aborted) {
        return;
      }

      this.lastError = undefined;
      this.retryDelay = FIRST_RETRY_MS;
      this.remarks = remarksAbout(version, malformed);
      const message = [
        `Connected to OMP gateway ${version} at ${url}: ${models.length} chat models, ${otherKinds} other models hidden.`,
        ...this.remarks.map(({ title, detail }) => `${title} ${detail}`),
      ].join(" ");

      if (this.remarks.some(({ severity }) => severity === "warning")) {
        this.log.warn(message);
      } else {
        this.log.info(message);
      }

      this.update(toOmpModels(models));
    } catch (error) {
      if (signal.aborted) {
        return;
      }

      this.lastError = error;
      this.log.error(errorMessage(error));
      this.scheduleRetry();
    }

    this.refreshedAt = Date.now();
    this.refreshed.fire();
    this.noticesChanged.fire();
  }

  /**
   * Tries again later, and waits twice as long after each failure.
   */
  private scheduleRetry(): void {
    if (this.disposed) {
      return;
    }

    this.retry = setTimeout(() => void this.refresh(true), this.retryDelay);
    this.retry.unref?.();
    this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_MS);
  }

  /**
   * Stores the models and tells VS Code about them, but only if they changed.
   */
  private update(models: OmpModel[]): void {
    const fingerprint = JSON.stringify(models);

    if (this.disposed || fingerprint === this.fingerprint) {
      return;
    }

    this.fingerprint = fingerprint;
    this.known = models;
    this.changed.fire();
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
