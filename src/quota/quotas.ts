import type { Disposable, LogOutputChannel } from "vscode";
import type { Connection } from "../chat/registry.ts";
import type { AccountQuota } from "../gateway/protocol.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { EventEmitter } from "vscode";
import { ModelRegistry } from "../chat/registry.ts";
import { GatewayClient } from "../gateway/client.ts";
import { errorMessage } from "../shared.ts";
import { IConnection, ILog } from "../tokens.ts";

/**
 * How long quotas count as current: 5 minutes. OMP itself asks the providers no more
 * often than this.
 */
const FRESH_MS = 5 * 60_000;

/**
 * How long to wait after a failure, unless the user asks: 1 minute. A gateway that can't
 * report quotas would otherwise be asked after every reply.
 */
const RETRY_MS = 60_000;

/**
 * Keeps the quotas of all accounts behind the gateway.
 *
 * They are read when the gateway connects, after a chat reply and when the user opens the
 * list. The first two wait until the last numbers are 5 minutes old, or the last failure
 * 1 minute.
 */
export class Quotas {
  private readonly changed = new EventEmitter<void>();
  private readonly subscriptions: Disposable[];
  private known: readonly AccountQuota[] = [];
  private fetchedAt = 0;

  /**
   * From when on `requestUpdate` may read the quotas again, in milliseconds since 1970.
   */
  private dueAt = 0;

  private lastError: unknown;
  private lastLogged = "";
  private pending: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;

  /**
   * Belongs to the request that is running, or to the next one. It is aborted and
   * replaced when the gateway changes.
   */
  private current = new AbortController();

  /**
   * Fires when the quotas, or the reason why they are missing, may have changed.
   */
  readonly onDidChange = this.changed.event;

  constructor(
    @Inject(IConnection) private readonly connection: Connection,
    @Inject(ModelRegistry) private readonly registry: ModelRegistry,
    @Inject(ILog) private readonly log: LogOutputChannel,
  ) {
    this.subscriptions = [
      registry.onDidReset(() => this.clear()),
      registry.onDidRefresh(() => {
        if (registry.error === undefined) {
          this.requestUpdate();
        } else {
          this.changed.fire();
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
   * Why the quotas could not be read, or `undefined` if they are current. A failed
   * connection comes first, because it is the cause of everything else.
   */
  get error(): unknown {
    return this.registry.error ?? this.lastError;
  }

  /**
   * Reads the quotas now. It never throws. After a failure the last known quotas stay,
   * and `error` says what went wrong.
   */
  async refresh(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;

    this.pending ??= this.fetch(this.current.signal);
    await this.pending;
  }

  /**
   * Asks for new numbers without hurry. If it is too early, they are read as soon as `dueAt`
   * is reached. That way, the numbers also catch up after the last of several quick replies.
   */
  requestUpdate(): void {
    if (this.timer !== undefined || this.pending !== undefined) {
      return;
    }

    const wait = this.dueAt - Date.now();

    if (wait <= 0) {
      void this.refresh();
      return;
    }

    this.timer = setTimeout(() => void this.refresh(), wait);
    this.timer.unref?.();
  }

  dispose(): void {
    this.abandon();
    clearTimeout(this.timer);

    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }

    this.changed.dispose();
  }

  /**
   * Cancels the request that is running, if any. Whatever it still brings is ignored.
   */
  private abandon(): void {
    this.current.abort();
    this.current = new AbortController();
    this.pending = undefined;
  }

  /**
   * Forgets everything about the gateway.
   */
  private clear(): void {
    this.abandon();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.known = [];
    this.fetchedAt = 0;
    this.dueAt = 0;
    this.lastError = undefined;
    this.changed.fire();
  }

  /**
   * Reads the quotas once and records the outcome, unless `signal` was aborted in the
   * meantime. If the gateway was unreachable before, it is tried again first, so that a
   * click also helps right after starting it.
   */
  private async fetch(signal: AbortSignal): Promise<void> {
    try {
      if (this.registry.error !== undefined) {
        await this.registry.refresh(true);

        if (this.registry.error !== undefined) {
          return;
        }
      }

      const url = this.connection.url;
      const client = new GatewayClient(url, await this.connection.token(url));
      const { accounts, malformed } = await client.usage(signal);

      if (signal.aborted) {
        return;
      }

      this.known = [...accounts].sort((a, b) => a.provider.localeCompare(b.provider));
      this.fetchedAt = Date.now();
      this.dueAt = this.fetchedAt + FRESH_MS;
      this.lastError = undefined;

      if (malformed > 0) {
        this.logOnce(`Skipped ${malformed} quotas because their format is unknown.`);
      }
    } catch (error) {
      if (signal.aborted) {
        return;
      }

      this.lastError = error;
      this.dueAt = Date.now() + RETRY_MS;
      this.logOnce(`Cannot read the quotas: ${errorMessage(error)}`);
    } finally {
      if (!signal.aborted) {
        this.pending = undefined;
      }
    }

    this.changed.fire();
  }

  /**
   * Logs a warning unless it is the same as the last one.
   */
  private logOnce(message: string): void {
    if (message !== this.lastLogged) {
      this.lastLogged = message;
      this.log.warn(message);
    }
  }
}
