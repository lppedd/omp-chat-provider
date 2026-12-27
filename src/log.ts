import type { LogOutputChannel } from "vscode";
import { LogLevel } from "vscode";
import { GatewayError } from "./gateway/errors.ts";
import { errorMessage } from "./shared.ts";

/**
 * The parts of the extension that a log message can come from. They stand in brackets
 * before the message, so that the filter of VS Code's log view finds them.
 */
export type LogSection = "extension" | "connection" | "launcher" | "quotas" | "chat";

/**
 * Whether debug messages are shown. Ask before working out something that only they need.
 */
export function isDebugging(log: LogOutputChannel): boolean {
  return log.logLevel !== LogLevel.Off && log.logLevel <= LogLevel.Debug;
}

/**
 * Logs how something went that is done again and again, such as connecting.
 *
 * Failures in a row are numbered and always keep their level. That everything is still
 * fine is only a debug message.
 */
export class OutcomeLog {
  private failures = 0;
  private lastSuccess: string | undefined;

  constructor(
    private readonly log: LogOutputChannel,
    private readonly section: LogSection,
  ) {}

  /**
   * Logs that it worked. A `warn` says that something is missing nevertheless.
   */
  succeeded(level: "debug" | "info" | "warn", message: string): void {
    const repeated = level === "info" && message === this.lastSuccess;
    this.log[repeated ? "debug" : level](`[${this.section}] ${message}`);
    this.lastSuccess = message;
    this.failures = 0;
  }

  /**
   * Logs that it failed, and how many times in a row. `retryMs` is the time until the
   * next attempt, if there will be one.
   */
  failed(level: "warn" | "error", message: string, retryMs?: number): void {
    const next = retryMs === undefined ? "" : `, next in ${retryMs / 1000} s`;
    this.log[level](`[${this.section}] Attempt ${++this.failures} failed${next}: ${message}`);
    this.lastSuccess = undefined;
  }

  /**
   * Logs why everything so far no longer counts, and starts anew.
   */
  reset(reason: string): void {
    this.log.debug(`[${this.section}] ${reason}`);
    this.failures = 0;
    this.lastSuccess = undefined;
  }
}

/**
 * Describes an error for the log, without the user's folders, whose names often contain
 * the name of the user.
 *
 * An error that isn't a `GatewayError` was not expected, so the places in the code follow.
 */
export function describeError(error: unknown): string {
  if (error instanceof GatewayError) {
    return error.status === undefined ? error.message : `${error.message} (HTTP ${error.status})`;
  }

  // The message of a file system error contains the whole path.
  if (error instanceof Error && "path" in error && "code" in error) {
    return `${String(error.code)} (${String((error as NodeJS.ErrnoException).syscall)})`;
  }

  const frames = (error instanceof Error ? (error.stack ?? "") : "")
    .split("\n")
    .flatMap((line) => {
      const [, name, place] = /^\s+at (?:(.+?) \()?.*?([^\\/(]+:\d+:\d+)\)?$/.exec(line) ?? [];
      return place === undefined ? [] : [`\n    at ${name === undefined ? place : `${name} (${place})`}`];
    })
    .slice(0, 5);
  return errorMessage(error) + frames.join("");
}
