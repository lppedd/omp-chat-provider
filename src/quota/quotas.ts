import type { Disposable, LogOutputChannel } from "vscode";
import type { GatewayEndpoint } from "../gateway/endpoint.ts";
import type { AccountQuota } from "../gateway/protocol.ts";
import type { Notice, NoticeSource } from "../notices.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { EventEmitter } from "vscode";
import { GatewayConnection } from "../extension/gatewayConnection.ts";
import { GatewayClient } from "../gateway/client.ts";
import { QuotaAccessError } from "../gateway/errors.ts";
import { LatestRun } from "../latestRun.ts";
import { describeError, OutcomeLog } from "../log.ts";
import { errorMessage } from "../shared.ts";
import { IGatewayEndpoint, ILog } from "../injectionTokens.ts";

/**
 * How long to wait after reading the quotas, unless the user asks: 5 minutes. OMP itself
 * asks the providers no more often than this.
 */
const INTERVAL_MS = 5 * 60_000;

/**
 * The beginning of the notice and the log entry about a failure.
 */
const NOT_UPDATED = "The quotas could not be updated.";

/**
 * Keeps the quotas of all accounts behind the gateway.
 *
 * They are read when the gateway connects, after a chat reply, and when the user opens the
 * list, refreshes the models, retries the connection or enters the address or the token.
 * What the user asks for happens at once, and the rest waits until the last attempt is
 * 5 minutes old. After a failure, they are also read again by themselves, so that the
 * notice about it goes away once it's no longer true. This doesn't apply if the gateway
 * doesn't let our token read them, because that rarely changes, and nothing is broken.
 */
export class Quotas implements NoticeSource {
  private readonly changed = new EventEmitter<void>();
  private readonly subscriptions: Disposable[];
  private readonly latest = new LatestRun();
  private readonly log: OutcomeLog;
  private known: readonly AccountQuota[] = [];

  /**
   * When the quotas were last read successfully, in milliseconds since 1970, or 0 if never.
   */
  private fetchedAt = 0;

  /**
   * From when on `requestUpdate` may read the quotas again, in milliseconds since 1970.
   */
  private dueAt = 0;

  private lastError: unknown;

  /**
   * Set while a read is planned for later. Once that read starts, this is cleared and
   * `latest` takes over, so a read is either planned or running.
   */
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;

  /**
   * Fires when the quotas, or the reason why they are missing, may have changed. This is
   * more than `NoticeSource` asks for, but the status bar item shows both.
   */
  readonly onDidChangeNotices = this.changed.event;

  constructor(
    @Inject(IGatewayEndpoint) private readonly endpoint: GatewayEndpoint,
    @Inject(GatewayConnection) private readonly connection: GatewayConnection,
    @Inject(ILog) log: LogOutputChannel,
  ) {
    this.log = new OutcomeLog(log, "quotas");
    this.subscriptions = [
      connection.onDidChangeState((state) => {
        switch (state) {
          case "connecting":
            this.clear();
            break;
          case "connected":
            this.requestUpdate();
            break;
          case "failed":
            this.changed.fire();
            break;
        }
      }),
    ];
  }

  get accounts(): readonly AccountQuota[] {
    return this.known;
  }

  /**
   * When the quotas were last read, in milliseconds since 1970, or `undefined` if they
   * never were.
   */
  get updatedAt(): number | undefined {
    return this.fetchedAt === 0 ? undefined : this.fetchedAt;
  }

  /**
   * Whether the quotas are still being read for the first time (`pending`), are the
   * latest there are (`current`), or could not be updated (`outdated`).
   */
  get state(): "pending" | "current" | "outdated" {
    if (this.failure !== undefined) {
      return "outdated";
    }

    return this.updatedAt === undefined ? "pending" : "current";
  }

  /**
   * Tells the user if only the quotas can't be read. A failed connection is reported by
   * `GatewayConnection`.
   */
  get notices(): readonly Notice[] {
    if (this.lastError === undefined || this.connection.error !== undefined) {
      return [];
    }

    if (this.lastError instanceof QuotaAccessError) {
      const { title, detail } = this.lastError;
      return [{ severity: "information", title: title, detail: detail }];
    }

    return [
      {
        severity: "warning",
        title: NOT_UPDATED,
        detail: errorMessage(this.lastError),
      },
    ];
  }

  /**
   * Reads the quotas now, because the user asks for them. This replaces a read that is
   * planned or already running, because a running one may hang, for example after the
   * computer slept.
   *
   * It never throws. After a failure the last known quotas stay, and the result is what
   * went wrong.
   */
  async refresh(): Promise<unknown> {
    this.cancel();
    await this.read();
    return this.failure;
  }

  /**
   * Asks for new numbers without hurry. If it is too early, they are read as soon as
   * `dueAt` is reached. That way, the numbers also catch up after the last of several
   * quick replies. Without a connection, this does nothing, because they are read anyway
   * once it is there.
   */
  requestUpdate(): void {
    if (this.connection.state !== "connected" || this.timer !== undefined || this.latest.isRunning) {
      return;
    }

    const wait = this.dueAt - Date.now();

    if (wait <= 0) {
      void this.read();
      return;
    }

    this.schedule(wait);
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();

    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }

    this.changed.dispose();
  }

  /**
   * Reads the quotas, or joins a read that is already running.
   */
  private async read(): Promise<void> {
    await this.latest.run((signal) => this.fetch(signal));
  }

  /**
   * Drops the read that is planned and the one that is running, if any.
   */
  private cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.latest.abandon();
  }

  /**
   * Asks for new numbers again after `wait` milliseconds. If the connection has failed by
   * then, nothing is read, because trying it again is the job of `GatewayConnection`.
   */
  private schedule(wait: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.requestUpdate();
    }, wait);
    this.timer.unref?.();
  }

  /**
   * Why the quotas are not up to date. A failed connection comes first, because it is the
   * cause of everything else.
   */
  private get failure(): unknown {
    return this.connection.error ?? this.lastError;
  }

  /**
   * Forgets everything about the gateway. Whoever is waiting for the quotas gets those of
   * the new one.
   */
  private clear(): void {
    const wasRunning = this.latest.isRunning;
    this.cancel();
    this.known = [];
    this.fetchedAt = 0;
    this.dueAt = 0;
    this.lastError = undefined;
    this.changed.fire();

    if (wasRunning) {
      void this.read();
    }
  }

  /**
   * Reads the quotas once and records the outcome, unless `signal` was aborted in the meantime.
   * It first waits until the gateway is connected. If that failed before, it is tried
   * again, so that opening the list also helps right after starting the gateway.
   */
  private async fetch(signal: AbortSignal): Promise<void> {
    // If the extension stops while Refresh Models still connects, that asks for the quotas
    // afterwards. The log is closed by then, and nobody would stop another attempt.
    if (this.disposed) {
      return;
    }

    try {
      if (this.connection.state !== "connected") {
        await (this.connection.state === "failed" ? this.connection.reconnect() : this.connection.refresh());

        if (this.connection.error !== undefined) {
          return;
        }
      }

      const url = this.endpoint.getUrl();
      const client = new GatewayClient(url, await this.endpoint.getToken(url));
      const { accounts, malformed } = await client.usage(signal);

      if (signal.aborted) {
        return;
      }

      this.known = [...accounts].sort((a, b) => a.provider.localeCompare(b.provider));
      this.fetchedAt = Date.now();
      this.dueAt = this.fetchedAt + INTERVAL_MS;
      this.lastError = undefined;

      if (malformed > 0) {
        this.log.succeeded("warn", `Skipped ${malformed} quotas because their format is unknown.`);
      } else {
        this.log.succeeded("debug", `Updated: ${accounts.length} accounts.`);
      }
    } catch (error) {
      if (!signal.aborted) {
        await this.connection.reportFailure(error);
      }

      // Without a connection, `GatewayConnection` reports the problem. The quotas are
      // then read as soon as it is back.
      if (signal.aborted || this.connection.error !== undefined) {
        return;
      }

      this.lastError = error;
      this.dueAt = Date.now() + INTERVAL_MS;

      if (error instanceof QuotaAccessError) {
        this.log.succeeded("info", error.message);
      } else {
        this.schedule(INTERVAL_MS);
        this.log.failed("warn", `${NOT_UPDATED} ${describeError(error)}`, INTERVAL_MS);
      }
    }

    this.changed.fire();
  }
}
