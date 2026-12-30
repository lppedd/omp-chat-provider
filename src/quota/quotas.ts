import type { Disposable, LogOutputChannel } from "vscode";
import type { GatewayEndpoint } from "../gateway/endpoint.ts";
import type { AccountQuota } from "../gateway/protocol.ts";
import type { Notice, NoticeSource } from "../notices.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { EventEmitter } from "vscode";
import { BackgroundTask } from "../backgroundTask.ts";
import { GatewayConnection } from "../extension/gatewayConnection.ts";
import { GatewayClient } from "../gateway/client.ts";
import { QuotaAccessError } from "../gateway/errors.ts";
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
 * 5 minutes old. After the last reply, they are read once more, because OMP may have sent
 * older numbers. After a failure, they are also read again by themselves, so that the
 * notice about it goes away once it's no longer true. This doesn't apply if the gateway
 * doesn't let our token read them, because that rarely changes, and nothing is broken.
 */
export class Quotas implements NoticeSource {
  private readonly changed = new EventEmitter<void>();
  private readonly subscription: Disposable;
  private readonly task = new BackgroundTask((signal, scheduled) => this.fetch(signal, scheduled));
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

  /**
   * When the last chat reply ended, in milliseconds since 1970, or 0 if there was none.
   */
  private repliedAt = 0;

  private lastError: unknown;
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
    this.subscription = connection.onDidChangeState((state) => {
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
    });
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
   * scheduled or already running, because a running one may hang, for example after the
   * computer slept.
   *
   * It never throws. After a failure the last known quotas stay, and the result is what
   * went wrong.
   */
  async refresh(): Promise<unknown> {
    await this.task.restart();
    return this.failure;
  }

  /**
   * Tells that a chat reply has ended, so there should be new numbers.
   */
  recordReply(): void {
    this.repliedAt = Date.now();
    this.requestUpdate();
  }

  /**
   * Asks for new numbers without hurry. If it is too early, they are read as soon as
   * `dueAt` is reached. That way, the numbers also catch up after the last of several
   * quick replies. Without a connection, this does nothing, because they are read anyway
   * once it is there.
   */
  private requestUpdate(): void {
    if (this.connection.state !== "connected" || this.task.isScheduled || this.task.isRunning) {
      return;
    }

    const wait = this.dueAt - Date.now();

    if (wait <= 0) {
      void this.task.run();
    } else {
      this.task.schedule(wait);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    this.task.stop();
    this.changed.dispose();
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
    const wasRunning = this.task.isRunning;
    this.task.stop();
    this.known = [];
    this.fetchedAt = 0;
    this.dueAt = 0;
    this.lastError = undefined;
    this.changed.fire();

    if (wasRunning) {
      void this.task.run();
    }
  }

  /**
   * Reads the quotas once and records the outcome, unless `signal` was aborted in the meantime.
   * It first waits until the gateway is connected. If that failed before, it is tried
   * again, so that opening the list also helps right after starting the gateway.
   */
  private async fetch(signal: AbortSignal, scheduled: boolean): Promise<void> {
    // If the extension stops while Refresh Models still connects, that asks for the quotas
    // afterwards. The log is closed by then, and nobody would stop another attempt.
    // A scheduled read doesn't connect, because that is the job of `GatewayConnection`.
    if (this.disposed || (scheduled && this.connection.state !== "connected")) {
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
      const startedAt = Date.now();
      const { accounts, malformed } = await client.usage(signal);

      if (signal.aborted) {
        return;
      }

      this.known = [...accounts].sort((a, b) => a.provider.localeCompare(b.provider));
      this.fetchedAt = Date.now();
      this.dueAt = this.fetchedAt + INTERVAL_MS;
      this.lastError = undefined;

      // OMP keeps the numbers for about 5 minutes, whoever has asked for them.
      // Until then, they can be from before the last reply, so they are read once more.
      if (startedAt - this.repliedAt < INTERVAL_MS) {
        this.task.schedule(INTERVAL_MS);
      }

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
        this.task.schedule(INTERVAL_MS);
        this.log.failed("warn", `${NOT_UPDATED} ${describeError(error)}`, INTERVAL_MS);
      }
    }

    this.changed.fire();
  }
}
