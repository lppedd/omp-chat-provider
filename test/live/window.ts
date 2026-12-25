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
 * How to start VS Code: its executable, the folder to open, and what to put into the new
 * profile.
 */
export interface WindowOptions {
  readonly binary: string;
  readonly vsix: string;
  readonly workspace: string;
  readonly settings: object;
  readonly modelGroups: object[];
}

type Truthy<Value> = Exclude<Value, false | null | undefined>;

export type Window = Awaited<ReturnType<typeof startWindow>>;

const DRIVER = join(import.meta.dirname, "driver");

/**
 * Installs the packaged extension into a new, empty profile and opens VS Code with it.
 * `run` runs a VS Code command and `page` controls the window. Call `stop` at the end.
 */
export async function startWindow({ binary, vsix, workspace, settings, modelGroups }: WindowOptions) {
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
  });

  const driverPort = 20000 + Math.floor(Math.random() * 20000);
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

  const stop = async () => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {}

    await sleep(500);
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  };

  // What comes back depends on the command.
  const run = async (command: string, ...args: unknown[]): Promise<any> => {
    const response = await fetch(`http://127.0.0.1:${driverPort}`, {
      method: "POST",
      body: JSON.stringify({ command: command, args: args }),
    });
    const { result, error } = (await response.json()) as { result?: unknown; error?: string };

    if (error) {
      throw new Error(`${command}: ${error}`);
    }

    return result;
  };

  try {
    await until(
      "the driver extension",
      async () =>
        run("models").then(
          () => true,
          () => false,
        ),
      60_000,
    );
    const page = await connectPage(debugPort);
    return {
      profile: profile,
      run: run,
      page: page,
      stop: stop,
      log: () => log,
    };
  } catch (error) {
    await stop();
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${log}`, { cause: error });
  }
}

/**
 * Connects to the workbench page over the Chrome DevTools protocol, for typing, clicking
 * and screenshots.
 */
async function connectPage(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/json`);
  const targets = (await response.json()) as Array<{ type: string; url: string; webSocketDebuggerUrl: string }>;
  const target = targets.find(({ type, url }) => type === "page" && url.includes("workbench"))!;
  const socket = new WebSocket(target.webSocketDebuggerUrl);

  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });

  const pending = new Map<number, (message: { result?: any; error?: { message: string } }) => void>();
  let id = 0;

  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };

  const send = (method: string, params: object = {}): Promise<any> =>
    new Promise((resolve, reject) => {
      pending.set(++id, ({ result, error }) => (error ? reject(new Error(error.message)) : resolve(result)));
      socket.send(JSON.stringify({ id: id, method: method, params: params }));
    });

  return {
    evaluate: async (expression: string): Promise<any> =>
      (
        await send("Runtime.evaluate", {
          expression: expression,
          returnByValue: true,
          awaitPromise: true,
        })
      ).result.value,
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
  timeout = 30_000,
): Promise<Truthy<Awaited<Result>>> {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(250)) {
    const result = await check();

    if (result) {
      return result as Truthy<Awaited<Result>>;
    }
  }

  throw new Error(`Timed out waiting for ${what}.`);
}
