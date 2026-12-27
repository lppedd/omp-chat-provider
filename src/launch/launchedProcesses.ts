import { execFile, spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { isRecord } from "../shared.ts";
import { ompCommand } from "./omp.ts";

/**
 * How long to wait for a process to end after it was asked to: 10 seconds.
 */
const STOP_TIMEOUT_MS = 10_000;

export type ProcessKind = "broker" | "gateway";

/**
 * What is saved about a process, so that it can be found again after VS Code has restarted.
 */
export interface ProcessRecord {
  readonly kind: ProcessKind;
  readonly pid: number;

  /**
   * Where it listens, such as `127.0.0.1:4000`.
   */
  readonly bind: string;

  /**
   * When the process has started, as `startOf` tells it. The system uses the numbers of
   * processes again, but no two processes have the same number and the same start.
   */
  readonly start: string;
}

/**
 * A process that was just started.
 */
export interface LaunchedProcess {
  /**
   * Its exit code once it has ended, or `null` if a signal ended it. `undefined` while it runs.
   */
  readonly exitCode: number | null | undefined;
}

/**
 * Starts OMP processes that go on when VS Code ends, and stops them again.
 *
 * All windows share the folder. It has one file per process, which says how to recognize
 * it. Files of processes that have ended are removed by `running`.
 */
export class LaunchedProcesses {
  constructor(readonly folder: string) {}

  /**
   * Starts OMP on its own: `detached` makes it the leader of a new session, or on Windows
   * a process without a console, so neither closing VS Code nor a terminal ends it.
   *
   * It is never killed if it is too slow or not needed. A broker could be saving a new login just
   * then, which would be lost. One that finds its port taken ends by itself.
   *
   * @throws if the program can't be started.
   */
  async launch(
    omp: string,
    env: NodeJS.ProcessEnv,
    args: readonly string[],
    about: Pick<ProcessRecord, "kind" | "bind">,
  ): Promise<LaunchedProcess> {
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    const [file, fileArgs, options] = ompCommand(omp, args);
    const child = spawn(file, fileArgs, {
      ...options,
      cwd: homedir(),
      env: env,
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    const launched: { exitCode: number | null | undefined } = { exitCode: undefined };
    child.on("exit", (code) => (launched.exitCode = code));
    await new Promise<void>((resolve, reject) => {
      child.on("spawn", resolve);
      // The message of the error contains the path of the program.
      child.on("error", (error: NodeJS.ErrnoException) => reject(new Error(`OMP can't be run (${error.code}).`)));
    });
    child.unref();
    const pid = child.pid!;
    const start = await startOf(pid);

    if (start !== undefined) {
      const record: ProcessRecord = { ...about, pid: pid, start: start };
      await writeFile(join(this.folder, `${about.kind}-${pid}.json`), JSON.stringify(record), { mode: 0o600 });
    }

    return launched;
  }

  /**
   * The processes that still run.
   */
  async running(): Promise<ProcessRecord[]> {
    const names: string[] = await readdir(this.folder).catch(() => []);
    const running: ProcessRecord[] = [];

    for (const name of names) {
      const path = join(this.folder, name);
      const record = await readRecord(path);

      if (record !== undefined && (await isRunning(record))) {
        running.push(record);
      } else {
        await rm(path, { force: true });
      }
    }

    return running;
  }

  /**
   * Asks a process to end, and waits up to 10 seconds. Returns whether it has ended.
   *
   * A gateway that takes longer hangs, so it is killed. A broker never is: it needs up to
   * 125 seconds if it is just renewing a login, which would be lost otherwise. Windows has
   * no such request, only the immediate end, so there that can happen.
   */
  async stop(record: ProcessRecord): Promise<boolean> {
    if (await end(record, "SIGTERM")) {
      return true;
    }

    return record.kind === "gateway" && process.platform !== "win32" && end(record, "SIGKILL");
  }
}

/**
 * Sends a signal to the process, and waits up to 10 seconds until it has ended.
 */
async function end(record: ProcessRecord, signal: NodeJS.Signals): Promise<boolean> {
  // The process may have ended long ago, and its number may belong to another one.
  if (await isRunning(record)) {
    try {
      if (process.platform === "win32") {
        // With a `.cmd` file, the process is `cmd.exe`, and OMP is its child.
        await promisify(execFile)("taskkill", ["/pid", String(record.pid), "/t", "/f"], { windowsHide: true });
      } else {
        process.kill(record.pid, signal);
      }
    } catch {}
  }

  const deadline = Date.now() + STOP_TIMEOUT_MS;

  while (await isRunning(record)) {
    if (Date.now() >= deadline) {
      return false;
    }

    await sleep(100);
  }

  return true;
}

/**
 * Whether the number of the process still belongs to the same one.
 */
async function isRunning(record: ProcessRecord): Promise<boolean> {
  return (await startOf(record.pid)) === record.start;
}

/**
 * When a process has started, in a form that only fits for comparing. `undefined` if there
 * is no such process.
 */
export async function startOf(pid: number): Promise<string | undefined> {
  try {
    switch (process.platform) {
      case "linux": {
        // The name of the program stands in parentheses and can contain anything. After it,
        // the state is the first field, and the start the 20th, in ticks since the system started.
        const stats = await readFile(`/proc/${pid}/stat`, "utf8");
        const fields = stats.slice(stats.lastIndexOf(")") + 2).split(" ");
        const system = await readFile("/proc/sys/kernel/random/boot_id", "utf8");
        // A process that has ended stays as a "zombie" until its parent asks for its exit code.
        return fields[0] === "Z" ? undefined : `${system.trim()} ${fields[19]}`;
      }

      case "win32": {
        const { stdout } = await promisify(execFile)(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`],
          { windowsHide: true },
        );
        return stdout.trim() || undefined;
      }

      default: {
        const { stdout } = await promisify(execFile)("ps", ["-p", String(pid), "-o", "lstart="], {
          env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        });
        return stdout.trim() || undefined;
      }
    }
  } catch {
    return undefined;
  }
}

async function readRecord(path: string): Promise<ProcessRecord | undefined> {
  try {
    const record: unknown = JSON.parse(await readFile(path, "utf8"));
    return isRecord(record) && Number.isInteger(record["pid"]) && typeof record["start"] === "string"
      ? (record as unknown as ProcessRecord)
      : undefined;
  } catch {
    return undefined;
  }
}
