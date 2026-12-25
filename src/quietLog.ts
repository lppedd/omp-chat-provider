import type { LogOutputChannel } from "vscode";

/**
 * Logs a message unless it is the same as the last one. Otherwise, something that is
 * repeated in the background would fill the log.
 */
export class QuietLog {
  private last = "";

  constructor(private readonly log: LogOutputChannel) {}

  info(message: string): void {
    if (this.isNew(message)) {
      this.log.info(message);
    }
  }

  warn(message: string): void {
    if (this.isNew(message)) {
      this.log.warn(message);
    }
  }

  private isNew(message: string): boolean {
    const isNew = message !== this.last;
    this.last = message;
    return isNew;
  }
}
