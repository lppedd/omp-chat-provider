/**
 * Keeps the state of replies on disk, for what VS Code loses.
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
import { createHash, randomUUID } from "node:crypto";
import { appendFile, cp, mkdir, readdir, readFile, rename, rm, stat, utimes } from "node:fs/promises";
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
 * Files the state of replies on disk, and finds it again when VS Code sends the history.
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
   * Requests do this when they end, so it also marks the conversation as used for `prune`.
   * `file` is that of `ShownReply` in `history.ts`.
   */
  async save(conversation: string, file: string, state: ReplayState): Promise<void> {
    try {
      const directory = this.directory(conversation);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await appendFile(join(directory, file), `${encodeState(state)}\n`, { mode: 0o600 });
      const now = new Date();
      await utimes(directory, now, now);
    } catch (error) {
      this.log.warn(`[chat] Could not save the reasoning of a reply: ${describeError(error)}`);
    }
  }

  /**
   * Finds the states of all replies that look the same, in the order in which they were written.
   * One that can't be read is left out.
   * `file` is that of `ShownReply` in `history.ts`.
   */
  async find(conversation: string, file: string): Promise<ReplayState[]> {
    return this.read(join(this.directory(conversation), file));
  }

  /**
   * Whether anything is saved for a conversation.
   */
  async has(conversation: string): Promise<boolean> {
    return (await this.list()).includes(digest(conversation));
  }

  /**
   * Copies everything that is saved for another conversation to this one.
   * It is the first in which `file` has a state that `isSame` accepts. Returns whether there
   * was one.
   */
  async copy(conversation: string, file: string, isSame: (state: ReplayState) => boolean): Promise<boolean> {
    for (const name of await this.list()) {
      const directory = join(this.root, name);

      // An incomplete copy may lack some of the replies.
      if (!isTemporary(name) && (await this.read(join(directory, file))).some(isSame)) {
        try {
          await copyAtOnce(directory, this.directory(conversation));
        } catch (error) {
          this.log.warn(`[chat] Could not copy the saved reasoning for a forked chat: ${describeError(error)}`);
        }

        return true;
      }
    }

    return false;
  }

  /**
   * The names of the conversations' folders.
   */
  private async list(): Promise<string[]> {
    try {
      return await readdir(this.root);
    } catch (error) {
      this.warnUnlessMissing("Could not look for saved reasoning", error);
      return [];
    }
  }

  private async read(path: string): Promise<ReplayState[]> {
    try {
      const lines = await readFile(path, "utf8");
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
    for (const name of await this.list()) {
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
 * Copies a folder under another name first, so that it only appears once it is complete.
 * Otherwise, another request could read it too early.
 * And if VS Code was closed meanwhile, the rest would never be copied, because `has` finds
 * the folder. Now only the incomplete copy stays, until `prune` deletes it.
 */
async function copyAtOnce(source: string, target: string): Promise<void> {
  const temporary = `${target}.${randomUUID()}`;

  try {
    await cp(source, temporary, { recursive: true });
    await rename(temporary, target);
  } catch {
    // This comes first, because the disk may be full.
    await rm(temporary, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    // If another request was faster, nothing is left to copy.
    // Otherwise, a file can't be copied, or Windows doesn't rename the folder while a virus
    // scanner has one of its files open. Then a part is better than nothing.
    await cp(source, target, { recursive: true, force: false });
  }
}

/**
 * Whether a folder is one that `copyAtOnce` is still filling, or couldn't finish.
 * Its name has a dot, which `copyAtOnce` puts between the name of the conversation's folder
 * and a random id.
 * The conversations' own folders have none, because `digest` returns only letters and digits.
 */
function isTemporary(name: string): boolean {
  return name.includes(".");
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
