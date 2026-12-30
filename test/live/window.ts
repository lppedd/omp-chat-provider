/**
 * Starts a real VS Code with the packaged extension in a throwaway profile, and drives it.
 */
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

/**
 * How to start VS Code: its executable, the folder to open, and what to put into the new profile.
 */
export interface WindowOptions {
  readonly binary: string;
  readonly vsix: string;
  readonly workspace: string;
  readonly settings: object;
  readonly modelGroups: object[];
}

/**
 * What it takes to start VS Code again with the same profile.
 */
interface LaunchOptions {
  readonly binary: string;
  readonly workspace: string;
  readonly directories: string[];
  readonly profile: string;
}

type Truthy<Value> = Exclude<Value, false | null | undefined>;

export type Window = Awaited<ReturnType<typeof startWindow>>;

const DRIVER = join(import.meta.dirname, "driver");

/**
 * How long VS Code may take to answer, in milliseconds: 60 seconds.
 * If it hangs, no answer ever comes. The time is that long because `prompts.ts` starts four
 * VS Codes at once, which can be slow.
 */
const ANSWER_TIMEOUT = 60_000;

/**
 * Installs the packaged extension into a new, empty profile and opens VS Code with it.
 * `run` runs a VS Code command and `page` controls the window. `page` changes after
 * `restart`, so don't keep it in a variable. Call `stop` at the end.
 */
export async function startWindow(options: WindowOptions) {
  const { binary, vsix, workspace, settings, modelGroups } = options;
  const profile = await mkdtemp(join(tmpdir(), "omp-vscode-"));
  const directories = [
    `--user-data-dir=${join(profile, "data")}`,
    `--extensions-dir=${join(profile, "extensions")}`,
    "--no-sandbox",
  ];
  await mkdir(join(profile, "data", "User"), { recursive: true });
  await writeFile(join(profile, "data", "User", "settings.json"), JSON.stringify(settings, null, 2));
  await writeFile(join(profile, "data", "User", "chatLanguageModels.json"), JSON.stringify(modelGroups));
  // The Electron binary runs its command line script when asked to act as Node, as
  // bin/code does.
  const cli = join(binary, "..", "resources", "app", "out", "cli.js");
  await promisify(execFile)(binary, [cli, ...directories, "--install-extension", vsix], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    timeout: ANSWER_TIMEOUT,
    killSignal: "SIGKILL",
  });

  const launchOptions = {
    binary: binary,
    workspace: workspace,
    directories: directories,
    profile: profile,
  };
  let current = await launch(launchOptions);
  return {
    profile: profile,
    run: (command: string, ...args: unknown[]) => current.run(command, ...args),
    get page() {
      return current.page;
    },
    log: () => current.log(),

    /**
     * Quits VS Code and starts it again with the same profile.
     */
    restart: async () => {
      await current.quit();
      current = await launch(launchOptions);
    },

    stop: async () => {
      await current.kill();
      await rm(profile, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

/**
 * Starts VS Code and waits until its window and the driver extension answer. The driver
 * listens on a local port and runs commands inside VS Code.
 */
async function launch(options: LaunchOptions) {
  const { binary, workspace, directories, profile } = options;
  // Linux gives ports from 32768 on to any program that opens a connection.
  const driverPort = 20000 + Math.floor(Math.random() * 10000);
  const debugPort = driverPort + 1;
  const child = spawn(
    binary,
    [
      workspace,
      ...directories,
      `--extensionDevelopmentPath=${DRIVER}`,
      `--remote-debugging-port=${debugPort}`,
      "--password-store=basic",
      "--disable-gpu",
      "--skip-welcome",
      "--skip-release-notes",
      "--disable-workspace-trust",
      "--disable-updates",
    ],
    {
      env: {
        ...process.env,
        DRIVER_PORT: String(driverPort),
        HOME: profile,
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  let log = "";
  child.stdout.on("data", (data) => (log += data));
  child.stderr.on("data", (data) => (log += data));

  const exited = new Promise<void>((resolve) =>
    child.on("exit", (code, signal) => {
      log += `\nVS Code ended with ${signal ?? `code ${code}`}.\n`;
      resolve();
    }),
  );

  const kill = async () => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {}

    await sleep(500);
  };

  // What comes back depends on the command.
  const run = async (command: string, ...args: unknown[]): Promise<any> => {
    const answer = fetch(`http://127.0.0.1:${driverPort}`, {
      method: "POST",
      body: JSON.stringify({ command: command, args: args }),
    })
      .then((response) => response.json() as Promise<{ result?: unknown; error?: string }>)
      .catch((cause) => {
        throw new Error(`${command}: VS Code can't be reached.`, { cause: cause });
      });
    const { result, error } = await deadline(command, answer, ANSWER_TIMEOUT);

    if (error) {
      throw new Error(`${command}: ${error}`);
    }

    return result;
  };

  try {
    await until(
      "the driver extension",
      async () => {
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error("VS Code ended while it was starting.");
        }

        return run("models").then(
          () => true,
          () => false,
        );
      },
      60_000,
    );
    const page = await deadline("The connection to VS Code's window", connectPage(debugPort), ANSWER_TIMEOUT);

    const quit = async () => {
      await run("workbench.action.quit").catch(() => {});
      await Promise.race([exited, sleep(10_000)]);
      await kill();
    };

    return {
      run: run,
      page: page,
      kill: kill,
      quit: quit,
      log: () => log,
    };
  } catch (error) {
    // Made before `kill`, after which the log says that VS Code was killed.
    const failure = new Error(`${error instanceof Error ? error.message : String(error)}\n${log}`, { cause: error });
    await kill();
    throw failure;
  }
}

/**
 * Connects to the workbench page over the Chrome DevTools protocol, for typing, clicking
 * and screenshots.
 */
async function connectPage(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/json`);
  const targets = (await response.json()) as Array<{ type: string; url: string; webSocketDebuggerUrl: string }>;
  const target = targets.find((candidate) => candidate.type === "page" && candidate.url.includes("workbench"))!;
  const socket = new WebSocket(target.webSocketDebuggerUrl);

  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("Can't connect to VS Code's window."));
  });

  const closed = new Promise((resolve) => (socket.onclose = resolve));
  const pending = new Map<number, (message: { result?: any; error?: { message: string } }) => void>();
  let id = 0;

  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };

  const send = (method: string, params: object = {}): Promise<any> => {
    const answered = new Promise((resolve, reject) => {
      pending.set(++id, (answer) => (answer.error ? reject(new Error(answer.error.message)) : resolve(answer.result)));
      socket.send(JSON.stringify({ id: id, method: method, params: params }));
    });
    // An error made here, and not in `onclose`, tells which line of the test was waiting.
    const lost = closed.then(() => {
      throw new Error(`${method}: VS Code closed the connection to its window.`);
    });
    return deadline(method, Promise.race([answered, lost]), ANSWER_TIMEOUT);
  };

  const evaluate = async (expression: string): Promise<any> =>
    (
      await send("Runtime.evaluate", {
        expression: expression,
        returnByValue: true,
        awaitPromise: true,
      })
    ).result.value;

  /**
   * Uses the mouse on the first visible element with exactly this text, which may have
   * icons next to it. Returns its position if there is one.
   */
  const mouse = async (text: string, types: string[]) => {
    const point: { x: number; y: number } | undefined = await evaluate(`(() => {
      const element = [...document.querySelectorAll('.monaco-workbench *')].find(node => [...node.children].every(child => child.matches('.codicon')) && node.textContent.trim() === ${JSON.stringify(text)} && node.getClientRects().length > 0)
      const box = element?.getBoundingClientRect()
      return box && { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    })()`);

    for (const type of point === undefined ? [] : types) {
      const pressed = type !== "mouseMoved";
      await send("Input.dispatchMouseEvent", {
        type: type,
        ...point,
        button: pressed ? "left" : "none",
        clickCount: pressed ? 1 : 0,
      });
    }

    return point;
  };

  return {
    evaluate: evaluate,
    type: async (text: string) => send("Input.insertText", { text: text }),
    press: async (key: string, code: number) => {
      for (const type of ["keyDown", "keyUp"]) {
        await send("Input.dispatchKeyEvent", {
          type: type,
          key: key,
          code: key,
          windowsVirtualKeyCode: code,
        });
      }
    },
    hover: async (text: string) => (await mouse(text, ["mouseMoved"])) !== undefined,
    click: async (text: string) => (await mouse(text, ["mouseMoved", "mousePressed", "mouseReleased"])) !== undefined,
    screenshot: async (path: string) =>
      writeFile(path, Buffer.from((await send("Page.captureScreenshot")).data, "base64")),
  };
}

/**
 * Repeats a check until it returns something truthy, and returns that. Throws when the
 * time is up.
 */
export async function until<Result>(
  what: string,
  check: () => Result | Promise<Result>,
  timeout: number = 30_000,
): Promise<Truthy<Awaited<Result>>> {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(250)) {
    const result = await check();

    if (result) {
      return result as Truthy<Awaited<Result>>;
    }
  }

  throw new Error(`Timed out waiting for ${what}.`);
}

/**
 * Waits for a promise, but not forever. Throws when the time is up.
 */
export async function deadline<Result>(
  what: string,
  promise: Promise<Result>,
  timeout: number = 30_000,
): Promise<Result> {
  let timer: NodeJS.Timeout | undefined;
  // An error made in `then`, and not in the timer, tells which line was waiting.
  const expired = new Promise((resolve) => (timer = setTimeout(resolve, timeout))).then(() => {
    throw new Error(`${what} did not finish.`);
  });

  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}
