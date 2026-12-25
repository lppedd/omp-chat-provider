/**
 * Keeps the state of finished replies on disk, for what the Copilot harness loses.
 *
 * It has no place for the signatures that OpenAI and Gemini attach to text. When it reopens
 * a session, it also removes the reasoning of earlier turns, before the request reaches
 * this extension. The state is therefore filed under the conversation's id and what the
 * history always shows: the reply's text and tool calls, or the tool call before it.
 */
import type { ExtensionContext, LogOutputChannel } from "vscode";
import type { ReplayState } from "./replay.ts";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rm, stat, utimes } from "node:fs/promises";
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
 * Files the state of finished replies on disk, and finds it again when Copilot sends the
 * history.
 *
 * Each conversation has a folder and each reply a file. Their names are hashes: of the
 * conversation's id, and of what the history still shows of the reply. Replies that look
 * the same share a file, with one state per line. Disk errors are logged but never
 * thrown, because a chat works without this, only with less reasoning.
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
   */
  async save(conversation: string, reply: VisibleReply, state: ReplayState): Promise<void> {
    try {
      await mkdir(this.directory(conversation), { recursive: true, mode: 0o700 });
      await appendFile(this.path(conversation, reply), `${encodeState(state)}\n`, { mode: 0o600 });
    } catch (error) {
      this.log.warn(`Could not save the reasoning of a reply: ${errorMessage(error)}`);
    }
  }

  /**
   * Finds the state of a reply, or returns `undefined` if there is none or it isn't clear
   * which one belongs to it. Marks the conversation as used, so that `prune` keeps it.
   *
   * While a chat is open, its thinking parts carry the `id` of their reply
   * (`ReplayState.reply`), and only the state with that id is returned. Without an id,
   * there must be no other reply that looks the same, because wrong reasoning would be
   * worse than none.
   */
  async find(conversation: string, reply: VisibleReply, id: string | undefined): Promise<ReplayState | undefined> {
    try {
      const lines = (await readFile(this.path(conversation, reply), "utf8")).trimEnd().split("\n");
      const states = lines.map(decodeState);
      const state =
        id !== undefined
          ? states.find((candidate) => candidate?.reply === id)
          : states.length === 1
            ? states[0]
            : undefined;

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
