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
 * Keeps the quotas of all accounts behind the gateway.
 *
 * They are read when the gateway connects, after a chat reply and when the user opens the
 * list. The first two wait until the last numbers are 5 minutes old.
 */
export class Quotas {
  private readonly changed = new EventEmitter<void>();
  private readonly subscriptions: Disposable[];
  private current: readonly AccountQuota[] = [];
  private fetchedAt = 0;
  private lastError: unknown;
  private lastLogged = "";
  private pending: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;

  /**
   * Counts up when the gateway changes. An answer that was requested before that belongs
   * to the old gateway and is ignored.
   */
  private generation = 0;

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
    return this.current;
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

    if (this.pending === undefined) {
      const pending = this.fetch(this.generation).finally(() => {
        if (this.pending === pending) {
          this.pending = undefined;
        }
      });
      this.pending = pending;
    }

    await this.pending;
  }

  /**
   * Asks for new numbers without hurry. If the last ones are still current, they are read
   * once those have aged. That way, the numbers also catch up after the last of several
   * quick replies.
   */
  requestUpdate(): void {
    if (this.timer !== undefined || this.pending !== undefined) {
      return;
    }

    const wait = this.fetchedAt + FRESH_MS - Date.now();

    if (wait <= 0) {
      void this.refresh();
      return;
    }

    this.timer = setTimeout(() => void this.refresh(), wait);
    this.timer.unref?.();
  }

  dispose(): void {
    this.generation++;
    clearTimeout(this.timer);

    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }

    this.changed.dispose();
  }

  /**
   * Forgets everything about the gateway, including a request that is still running.
   */
  private clear(): void {
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
    this.current = [];
    this.fetchedAt = 0;
    this.lastError = undefined;
    this.changed.fire();
  }

  /**
   * Reads the quotas once and records the outcome. If the gateway was unreachable before,
   * it is tried again first, so that a click also helps right after starting it.
   */
  private async fetch(generation: number): Promise<void> {
    try {
      if (this.registry.error !== undefined) {
        await this.registry.refresh(true);

        if (this.registry.error !== undefined) {
          return;
        }
      }

      const url = this.connection.url;
      const client = new GatewayClient(url, await this.connection.token(url));
      const { accounts, malformed } = await client.usage();

      if (generation !== this.generation) {
        return;
      }

      this.current = [...accounts].sort((a, b) => a.provider.localeCompare(b.provider));
      this.fetchedAt = Date.now();
      this.lastError = undefined;

      if (malformed > 0) {
        this.logOnce(`Skipped ${malformed} quotas because their format is unknown.`);
      }
    } catch (error) {
      if (generation !== this.generation) {
        return;
      }

      this.lastError = error;
      this.logOnce(`Cannot read the quotas: ${errorMessage(error)}`);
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
