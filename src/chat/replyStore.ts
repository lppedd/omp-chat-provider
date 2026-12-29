/**
 * Keeps the state of finished replies on disk, for what VS Code loses.
 *
 * The Copilot harness has no place for the signatures that OpenAI and Gemini attach to text.
 * When it reopens a session, it also removes the reasoning of earlier turns, before the
 * request reaches this extension.
 * The Local harness leaves out markers in Ask mode, around a summary and for replies that
 * were stopped, see `restoreStates`.
 *
 * The state is therefore filed under the conversation's id and what the history always
 * shows: the reply's text and tool calls.
 */
import type { ExtensionContext, LogOutputChannel } from "vscode";
import type { ReplayState } from "./replay.ts";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { Inject } from "@lppedd/di-wise-neo";
import { IExtensionContext, ILog } from "../injectionTokens.ts";
import { describeError } from "../log.ts";
import { decodeState, encodeState } from "./replay.ts";

/**
 * How long the reasoning of an unused conversation is kept: 30 days.
 */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Files the state of finished replies on disk, and finds it again when VS Code sends the history.
 *
 * Each conversation has a folder and each reply a file. Their names are hashes: of the
 * conversation's id, and of what the history still shows of the reply. Replies that look
 * the same share a file, with one state per line. Disk errors are logged but never
 * thrown, because a chat works without this, only with less reasoning.
 * Only `clear` throws, because the user has asked for it.
 */
export class ReplyStore {
  private readonly root: string;

  constructor(
    @Inject(IExtensionContext) context: ExtensionContext,
    @Inject(ILog) private readonly log: LogOutputChannel,
  ) {
    this.root = join(context.globalStorageUri.fsPath, "replies");
  }

  /**
   * Saves the state of a reply, next to those of replies that look the same.
   * Every finished request does this once, so it also marks the conversation as used for `prune`.
   * `key` is that of `VisibleReply` in `savedStates.ts`.
   */
  async save(conversation: string, key: string, state: ReplayState): Promise<void> {
    try {
      const directory = this.directory(conversation);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await appendFile(join(directory, key), `${encodeState(state)}\n`, { mode: 0o600 });
      const now = new Date();
      await utimes(directory, now, now);
    } catch (error) {
      this.log.warn(`[chat] Could not save the reasoning of a reply: ${describeError(error)}`);
    }
  }

  /**
   * Finds the states of all replies that look the same, in the order in which they were written.
   * One that can't be read is left out.
   * `key` is that of `VisibleReply` in `savedStates.ts`.
   */
  async find(conversation: string, key: string): Promise<ReplayState[]> {
    try {
      const lines = await readFile(join(this.directory(conversation), key), "utf8");
      return lines
        .trimEnd()
        .split("\n")
        .flatMap((line) => decodeState(line) ?? []);
    } catch (error) {
      this.warnUnlessMissing("Could not read the saved reasoning of a reply", error);
      return [];
    }
  }

  /**
   * Deletes conversations that were not continued for 30 days. One that can't be deleted
   * doesn't keep the others, such as one that another window is deleting at the same time.
   */
  async prune(now: number = Date.now()): Promise<void> {
    let names: string[] = [];

    try {
      names = await readdir(this.root);
    } catch (error) {
      this.warnUnlessMissing("Could not look for old saved reasoning", error);
    }

    for (const name of names) {
      const directory = join(this.root, name);

      try {
        if (now - (await stat(directory)).mtimeMs > RETENTION_MS) {
          await rm(directory, { recursive: true, force: true });
        }
      } catch (error) {
        this.warnUnlessMissing("Could not delete old saved reasoning", error);
      }
    }
  }

  /**
   * Deletes everything that is saved. Chats that go on are saved again from their next reply.
   *
   * @throws {Error} if some of it could not be deleted. The message has no paths, so that
   * it can be shown to the user.
   */
  async clear(): Promise<void> {
    try {
      // Another window may be saving a reply just now, or a virus scanner may have a file
      // open on Windows. A moment later, it usually works.
      await rm(this.root, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      this.log.error(`[chat] Could not delete all saved reasoning: ${describeError(error)}`);
      throw new Error("Some of the saved thinking could not be deleted. Please try again.", { cause: error });
    }

    this.log.info("[chat] The user has deleted all saved reasoning.");
  }

  /**
   * How many bytes all saved replies have, or `undefined` if that can't be found out.
   * A missing file or folder means that nothing is saved. If another window has deleted
   * only some replies in the meantime, 0 is therefore wrong, but only this once.
   */
  async measure(): Promise<number | undefined> {
    try {
      const entries = await readdir(this.root, { recursive: true, withFileTypes: true });
      const files = entries.filter((entry) => entry.isFile());
      const stats = await Promise.all(files.map(async (file) => stat(join(file.parentPath, file.name))));
      return stats.reduce((total, file) => total + file.size, 0);
    } catch (error) {
      this.warnUnlessMissing("Could not measure the saved reasoning", error);
      return hasCode(error, "ENOENT") ? 0 : undefined;
    }
  }

  /**
   * Logs why something failed. A missing file or folder is normal here and not logged.
   */
  private warnUnlessMissing(message: string, error: unknown): void {
    if (!hasCode(error, "ENOENT")) {
      this.log.warn(`[chat] ${message}: ${describeError(error)}`);
    }
  }

  private directory(conversation: string): string {
    return join(this.root, digest(conversation));
  }
}

/**
 * A short name for any value, safe to use as a file name.
 */
export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 40);
}

/**
 * Whether an error is the given system error, such as `ENOENT` for a missing file.
 */
function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
