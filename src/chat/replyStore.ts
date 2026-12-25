/**
 * Keeps finished replies' reasoning state on disk, for when the host loses it.
 *
 * The Copilot harness removes the reasoning of earlier turns whenever it reopens a
 * session, before the request reaches this extension. The state is therefore also filed
 * under the conversation's id and what the history still shows: the reply's text and tool
 * calls, or the tool call before it.
 */
import type { ExtensionContext, LogOutputChannel } from "vscode";
import type { ReplayState } from "./replay.ts";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Inject } from "@lppedd/di-wise-neo";
import { errorMessage } from "../shared.ts";
import { IExtensionContext, ILog } from "../tokens.ts";
import { decodeState, encodeState } from "./replay.ts";

/**
 * How long the reasoning of an unused conversation is kept: 30 days.
 */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Replaces a state when a second reply looks the same. It is then unclear which of the
 * two a history means, and wrong reasoning would be worse than none.
 */
const AMBIGUOUS = "ambiguous";

/**
 * What is left of a reply in a history without reasoning. A reply is recognized by this.
 */
export interface VisibleReply {
  readonly text: string;
  readonly calls: ReadonlyArray<{ readonly id: string; readonly name: string }>;

  /**
   * The id of the last tool call before the reply. It tells short answers such as "Done."
   * apart, which have no id of their own.
   */
  readonly previousCall: string | undefined;
}

/**
 * Files the reasoning of finished replies on disk, and finds it again when Copilot sends
 * a history without it.
 *
 * Each conversation has a folder and each reply a file. Their names are hashes: of the
 * conversation's id, and of what the history still shows of the reply. Disk errors are
 * logged but never thrown, because a chat works without this, only with less reasoning.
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
   * Saves the state of a reply. If the conversation already has a reply that looks the
   * same, neither can be restored from then on.
   */
  async save(conversation: string, reply: VisibleReply, state: ReplayState): Promise<void> {
    const file = this.path(conversation, reply);

    try {
      await mkdir(this.directory(conversation), { recursive: true, mode: 0o700 });

      try {
        await writeFile(file, encodeState(state), { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (!hasCode(error, "EEXIST")) {
          throw error;
        }

        await writeFile(file, AMBIGUOUS);
      }
    } catch (error) {
      this.log.warn(`Could not save the reasoning of a reply: ${errorMessage(error)}`);
    }
  }

  /**
   * Finds the state of a reply, or returns `undefined` if there is none or it isn't clear
   * which one belongs to it. Marks the conversation as used, so that `prune` keeps it.
   */
  async find(conversation: string, reply: VisibleReply): Promise<ReplayState | undefined> {
    try {
      const state = decodeState(await readFile(this.path(conversation, reply), "utf8"));

      if (state !== undefined) {
        const now = new Date();
        await utimes(this.directory(conversation), now, now);
      }

      return state;
    } catch (error) {
      if (!hasCode(error, "ENOENT")) {
        this.log.warn(`Could not read the saved reasoning of a reply: ${errorMessage(error)}`);
      }

      return undefined;
    }
  }

  /**
   * Deletes conversations that were neither continued nor restored for 30 days.
   */
  async prune(now = Date.now()): Promise<void> {
    try {
      for (const name of await readdir(this.root)) {
        const directory = join(this.root, name);

        if (now - (await stat(directory)).mtimeMs > RETENTION_MS) {
          await rm(directory, { recursive: true, force: true });
        }
      }
    } catch (error) {
      if (!hasCode(error, "ENOENT")) {
        this.log.warn(`Could not delete old saved reasoning: ${errorMessage(error)}`);
      }
    }
  }

  private directory(conversation: string): string {
    return join(this.root, digest(conversation));
  }

  /**
   * The file of a reply. Whitespace is ignored, because VS Code may trim or wrap the
   * text, which doesn't make it another reply.
   */
  private path(conversation: string, { text, calls, previousCall }: VisibleReply): string {
    // Hosts may trim or reflow text, which does not make it another reply.
    return join(
      this.directory(conversation),
      digest([
        text.replace(/\s+/g, ""),
        calls.length > 0 ? calls.map(({ id, name }) => [id, name]) : (previousCall ?? null),
      ]),
    );
  }
}

/**
 * A short name for any value, safe to use as a file name.
 */
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 40);
}

/**
 * Whether an error is the given system error, such as `ENOENT` for a missing file.
 */
function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
