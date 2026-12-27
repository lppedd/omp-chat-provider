import type { SpawnOptions } from "node:child_process";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import process from "node:process";

/**
 * How long a short command, such as `omp auth-gateway token`, may take: 30 seconds.
 */
const COMMAND_TIMEOUT_MS = 30_000;

/**
 * What a short command has answered. OMP prints its JSON also when it fails.
 */
export interface OmpOutput {
  readonly succeeded: boolean;
  readonly output: string;
}

/**
 * Looks for the `omp` program: at the configured path, or in the folders of `PATH` and
 * those where OMP's installers put it. VS Code reads the `PATH` of the user's shell on
 * macOS and Linux, but it can fail, and on Windows a new `PATH` is only known after
 * signing in again.
 *
 * If a path is configured, nothing else is tried, because the user would not notice that
 * it is another OMP.
 */
export async function findOmp(configured: string | undefined): Promise<string | undefined> {
  if (configured !== undefined) {
    return (await isProgram(configured)) ? configured : undefined;
  }

  const names = process.platform === "win32" ? ["omp.exe", "omp.cmd"] : ["omp"];
  // A relative folder would depend on where VS Code was started.
  const folders = [...(process.env["PATH"] ?? "").split(delimiter), ...installFolders()].filter((path) =>
    isAbsolute(path),
  );

  for (const folder of folders) {
    for (const name of names) {
      if (await isProgram(join(folder, name))) {
        return join(folder, name);
      }
    }
  }

  return undefined;
}

/**
 * The environment for OMP: that of VS Code, without what only concerns VS Code itself.
 *
 * - An `omp` that was installed with npm or Bun is a script that needs `bun`, so the folders
 *   where both usually are come last in `PATH`.
 * - OMP sends its requests to the local broker through `HTTP_PROXY`, and then the gateway
 *   doesn't start (live). This computer is therefore added to `NO_PROXY`.
 */
export function ompEnvironment(omp: string, brokerUrl?: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(?:VSCODE_|ELECTRON_|NODE_OPTIONS$)/i.test(name)),
  );
  const pathName = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  env[pathName] = [env[pathName], dirname(omp), ...installFolders()].filter(Boolean).join(delimiter);

  if (brokerUrl !== undefined) {
    env["OMP_AUTH_BROKER_URL"] = brokerUrl;

    for (const name of ["NO_PROXY", "no_proxy"]) {
      env[name] = [env[name], "127.0.0.1"].filter(Boolean).join(",");
    }
  }

  return env;
}

/**
 * How to start OMP with these arguments. Node refuses to start a `.cmd` file directly, so
 * that takes `cmd.exe`. The arguments must not need quotes.
 */
export function ompCommand(omp: string, args: readonly string[]): [string, string[], SpawnOptions] {
  return /\.(?:cmd|bat)$/i.test(omp)
    ? [
        process.env["ComSpec"] ?? "cmd.exe",
        ["/d", "/s", "/c", `""${omp}" ${args.join(" ")}"`],
        { windowsVerbatimArguments: true },
      ]
    : [omp, [...args], {}];
}

/**
 * Runs a short command and returns what it prints. The output can contain the gateway's token,
 * so never log it.
 *
 * It runs in the user's home folder, because OMP also reads settings from the current one.
 *
 * @throws if OMP can't be started at all.
 */
export async function runOmp(omp: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<OmpOutput> {
  const [file, fileArgs, options] = ompCommand(omp, args);
  return new Promise((resolve, reject) => {
    execFile(
      file,
      fileArgs,
      {
        ...options,
        cwd: homedir(),
        env: env,
        encoding: "utf8",
        timeout: COMMAND_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, output) => {
        // If the program has run, `code` is its exit code. Otherwise it is a text.
        // The message of the error contains the path of the program.
        if (typeof error?.code === "string") {
          reject(new Error(`OMP can't be run (${error.code}).`));
        } else {
          resolve({ succeeded: error === null, output: output.trim() });
        }
      },
    );
  });
}

/**
 * Where OMP's installers, Bun, Homebrew and npm put programs.
 */
function installFolders(): string[] {
  const home = homedir();
  const { LOCALAPPDATA: local, APPDATA: roaming } = process.env;
  return process.platform === "win32"
    ? [
        ...(local === undefined ? [] : [join(local, "omp")]),
        join(home, ".bun", "bin"),
        ...(roaming === undefined ? [] : [join(roaming, "npm")]),
      ]
    : [join(home, ".local", "bin"), join(home, ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
}

async function isProgram(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
