import type { LogOutputChannel } from "vscode";
import type { OmpModel } from "./models.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { EventEmitter } from "vscode";
import { GatewayClient } from "../gateway/client.ts";
import { TESTED_GATEWAY_MAJOR } from "../gateway/protocol.ts";
import { errorMessage } from "../shared.ts";
import { IConnection, ILog } from "../tokens.ts";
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
 * Where the gateway is and how to sign in to it. Both can change while VS Code runs, so
 * they are read anew for every request.
 */
export interface Connection {
  readonly url: string;

  /**
   * The token for the gateway at `url`, or `undefined` if none was entered for it.
   */
  readonly token: (url: string) => Promise<string | undefined>;
}

/**
 * Keeps the list of chat models that the gateway offers.
 *
 * VS Code asks for the models often and at any time, so the list is cached for 15
 * seconds. If the gateway can't be reached, the last known models stay, and it is tried
 * again after 10 seconds, then at growing intervals of up to 5 minutes.
 */
export class ModelRegistry {
  private readonly changed = new EventEmitter<void>();
  private readonly refreshed = new EventEmitter<void>();
  private readonly wasReset = new EventEmitter<void>();
  private known: OmpModel[] = [];

  /**
   * The current models as text, to notice whether a refresh changed anything.
   */
  private fingerprint = "";

  private refreshedAt = 0;

  /**
   * The refresh that is running. Everyone who asks in the meantime waits for this one.
   */
  private pending: Promise<void> | undefined;

  /**
   * Belongs to the refresh that is running, or to the next one. It is aborted and
   * replaced when that refresh is no longer wanted.
   */
  private current = new AbortController();

  private lastError: unknown;
  private lastLogged = "";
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

  constructor(
    @Inject(IConnection) private readonly connection: Connection,
    @Inject(ILog) private readonly log: LogOutputChannel,
  ) {}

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
   * Returns the models, and reads them from the gateway first if they are older than 15
   * seconds.
   *
   * It never throws. After a failure it returns the last known models, and `error` says
   * what went wrong. `force` always asks the gateway. It replaces a refresh that is
   * already running, because that one may use an old address or token.
   */
  async refresh(force = false): Promise<readonly OmpModel[]> {
    if (force) {
      this.abandon();
    }

    if (force || this.pending !== undefined || Date.now() - this.refreshedAt >= FRESH_MS) {
      this.pending ??= this.discover(this.current.signal);

      // Another caller may replace the refresh while this one waits for it.
      while (this.pending !== undefined) {
        await this.pending;
      }
    }

    return this.models;
  }

  /**
   * Forgets the models, for when another gateway is configured or the token is removed.
   */
  reset(): void {
    this.abandon();
    this.refreshedAt = 0;
    this.retryDelay = FIRST_RETRY_MS;
    this.lastError = undefined;
    this.update([]);
    this.wasReset.fire();
  }

  dispose(): void {
    this.disposed = true;
    this.abandon();
    clearTimeout(this.retry);
    this.changed.dispose();
    this.refreshed.dispose();
    this.wasReset.dispose();
  }

  /**
   * Cancels the refresh that is running, if any. Whatever it still brings is ignored.
   */
  private abandon(): void {
    this.current.abort();
    this.current = new AbortController();
    this.pending = undefined;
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
      const untested = Number.parseInt(version, 10) > TESTED_GATEWAY_MAJOR;
      this.logOnce(
        `Connected to OMP gateway ${version} at ${url}: ${models.length} chat models, ${otherKinds} other models hidden` +
          `${malformed > 0 ? `, ${malformed} skipped because their format is unknown` : ""}.` +
          `${untested ? ` This extension was tested with version ${TESTED_GATEWAY_MAJOR}, so some features may not work.` : ""}`,
        untested || malformed > 0,
      );
      this.update(toOmpModels(models));
    } catch (error) {
      if (signal.aborted) {
        return;
      }

      this.lastError = error;
      this.logOnce(errorMessage(error), true);
      this.scheduleRetry();
    } finally {
      if (!signal.aborted) {
        this.pending = undefined;
        this.refreshedAt = Date.now();
        this.refreshed.fire();
      }
    }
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

  /**
   * Logs a message unless it is the same as the last one. Otherwise the retries would
   * fill the log.
   */
  private logOnce(message: string, warning: boolean): void {
    if (message === this.lastLogged) {
      return;
    }

    this.lastLogged = message;

    if (warning) {
      this.log.warn(message);
    } else {
      this.log.info(message);
    }
  }
}
