/**
 * Keeps the state of finished replies on disk, for what the Copilot harness loses.
 *
 * It has no place for the signatures that OpenAI and Gemini attach to text. When it reopens
 * a session, it also removes the reasoning of earlier turns, before the request reaches
 * this extension. The state is therefore filed under the conversation's id and what the
 * history always shows: the reply's text and tool calls, or the tool call before it.
 */
import type { ExtensionContext, LogOutputChannel } from "vscode";
import type { WireBlock } from "../gateway/protocol.ts";
import type { ReplayState } from "./replay.ts";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { Inject } from "@lppedd/di-wise-neo";
import { errorMessage } from "../shared.ts";
import { IExtensionContext, ILog } from "../injectionTokens.ts";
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
   * Saves the state of a reply, next to those of replies that look the same. Every finished
   * request does this once, so it also marks the conversation as used for `prune`.
   */
  async save(conversation: string, reply: VisibleReply, state: ReplayState): Promise<void> {
    try {
      const directory = this.directory(conversation);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await appendFile(join(directory, replyKey(reply)), `${encodeState(state)}\n`, { mode: 0o600 });
      const now = new Date();
      await utimes(directory, now, now);
    } catch (error) {
      this.log.warn(`Could not save the reasoning of a reply: ${errorMessage(error)}`);
    }
  }

  /**
   * Finds the states of all replies that look the same, in the order in which they were
   * written. One that can't be read is `undefined`, so that their number stays right.
   * `key` comes from `replyKey`.
   */
  async find(conversation: string, key: string): Promise<Array<ReplayState | undefined>> {
    try {
      const lines = await readFile(join(this.directory(conversation), key), "utf8");
      return lines.trimEnd().split("\n").map(decodeState);
    } catch (error) {
      this.warnUnlessMissing("Could not read the saved reasoning of a reply", error);
      return [];
    }
  }

  /**
   * Deletes conversations that were not continued for 30 days. One that can't be deleted
   * doesn't keep the others, such as one that another window is deleting at the same time.
   */
  async prune(now = Date.now()): Promise<void> {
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
   * Logs why something failed. A missing file or folder is normal here and not logged.
   */
  private warnUnlessMissing(message: string, error: unknown): void {
    if (!hasCode(error, "ENOENT")) {
      this.log.warn(`${message}: ${errorMessage(error)}`);
    }
  }

  private directory(conversation: string): string {
    return join(this.root, digest(conversation));
  }
}

/**
 * What the history shows of each of these replies once their reasoning is gone. They must be
 * all replies of the chat so far, in order, because some are only recognized by the tool
 * call before them.
 *
 * Both `save` and `find` depend on this, once with the reply that OMP sent and once with
 * what VS Code made of it. If the two differ, the reasoning is not found.
 */
export function visibleReplies(replies: ReadonlyArray<readonly WireBlock[]>): VisibleReply[] {
  let previousCall: string | undefined;

  return replies.map((blocks) => {
    const calls = blocks
      .filter((block) => block.type === "toolCall")
      .map((block) => ({ id: String(block["id"]), name: String(block["name"]) }));
    const reply = {
      text: blocks
        .filter((block) => block.type === "text")
        .map((block) => String(block["text"]))
        .join(""),
      calls: calls,
      previousCall: previousCall,
    };
    previousCall = calls.at(-1)?.id ?? previousCall;
    return reply;
  });
}

/**
 * The name of the file for a reply and all that look the same. Whitespace is ignored,
 * because VS Code may trim or wrap the text, which doesn't make it another reply.
 */
export function replyKey({ text, calls, previousCall }: VisibleReply): string {
  return digest([
    text.replace(/\s+/g, ""),
    calls.length > 0 ? calls.map(({ id, name }) => [id, name]) : (previousCall ?? null),
  ]);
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
