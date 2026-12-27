import type { ExtensionContext, LogOutputChannel } from "vscode";
import type { LaunchedProcess, ProcessKind } from "./launchedProcesses.ts";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { Inject } from "@lppedd/di-wise-neo";
import { ExtensionSettings } from "../extension/settings.ts";
import { StoredGatewayEndpoint } from "../extension/storedGatewayEndpoint.ts";
import { GatewayStartError, GatewayTokenError, GatewayUnreachableError } from "../gateway/errors.ts";
import { sendRequest } from "../gateway/http.ts";
import { IExtensionContext, ILog } from "../injectionTokens.ts";
import { describeError } from "../log.ts";
import { isRecord } from "../shared.ts";
import { LaunchedProcesses } from "./launchedProcesses.ts";
import { findOmp, ompEnvironment, runOmp } from "./omp.ts";

/**
 * How long a server on this computer may take to say that it is there: 3 seconds.
 */
const PROBE_TIMEOUT_MS = 3_000;

/**
 * How long OMP may take to start: 1 minute. It usually needs a second, but on its first start
 * it unpacks files, and many windows can start it at the same time.
 */
const START_TIMEOUT_MS = 60_000;

/**
 * Where `omp auth-broker serve` listens unless it is told otherwise.
 */
const BROKER_BIND = "127.0.0.1:8765";

/**
 * Starts the OMP gateway of this computer if the user wants that and none is running.
 *
 * It starts `omp auth-gateway serve` at the address in the settings, and before that
 * `omp auth-broker serve`, unless the user has configured a broker or one is running already. Both
 * go on when the window and VS Code are closed, and all windows use the same ones.
 *
 * Windows don't agree on who starts them. If several do it at the same moment, only one
 * gateway gets the port. The others end by themselves, and all windows find the one that
 * is left. So the port is the lock, and it can't be left behind by a crash.
 */
export class GatewayLauncher {
  private readonly processes: LaunchedProcesses;

  /**
   * The start in progress. It goes on if the attempt to connect that wanted it is given up.
   */
  private starting: Promise<boolean> | undefined;

  /**
   * Where the broker listens. Only tests use another address.
   */
  brokerBind = BROKER_BIND;

  /**
   * Calls the listener when it may be possible now to start the gateway, or no longer.
   */
  readonly onDidChange: ExtensionSettings["onDidChangeStartGateway"];

  constructor(
    @Inject(IExtensionContext) context: ExtensionContext,
    @Inject(ExtensionSettings) private readonly settings: ExtensionSettings,
    @Inject(StoredGatewayEndpoint) private readonly endpoint: StoredGatewayEndpoint,
    @Inject(ILog) private readonly log: LogOutputChannel,
  ) {
    this.processes = new LaunchedProcesses(join(context.globalStorageUri.fsPath, "gateway"));
    this.onDidChange = settings.onDidChangeStartGateway;
  }

  /**
   * Tries to remove the reason why connecting to `url` has failed: starts the gateway if
   * nothing answers there, or reads the token if the gateway wants another one. Returns
   * whether it is worth trying again.
   *
   * @throws {GatewayStartError} if the gateway should have been started, but wasn't.
   */
  async recover(url: string, error: unknown): Promise<boolean> {
    const bind = localBind(url);

    if (bind === undefined || !this.settings.startsGateway()) {
      return false;
    }

    if (error instanceof GatewayTokenError) {
      try {
        return await this.endpoint.useToken(url, await this.readToken(await this.findOmp()));
      } catch (reason) {
        // The gateway runs, so the user only has to know that the token is wrong.
        this.log.warn(`[launcher] The gateway's token can't be read: ${describeError(reason)}`);
        return false;
      }
    }

    if (!(error instanceof GatewayUnreachableError) || !error.refused) {
      return false;
    }

    this.starting ??= this.start(url, bind).finally(() => (this.starting = undefined));
    return this.starting;
  }

  /**
   * Whether starting the gateway would help against this error, but is turned off.
   */
  async canOffer(error: unknown): Promise<boolean> {
    return (
      !this.settings.startsGateway() &&
      error instanceof GatewayUnreachableError &&
      error.refused &&
      localBind(error.url) !== undefined &&
      (await findOmp(this.settings.getOmpPath())) !== undefined
    );
  }

  /**
   * Stops the processes that this extension has started, in any window, and nothing else.
   * It also turns the setting off, or the next window would start them again. Returns which
   * have ended, and which are still running.
   */
  async stop(): Promise<{ stopped: ProcessKind[]; left: ProcessKind[] }> {
    await this.settings.setStartsGateway(false);
    return this.stopProcesses();
  }

  private async stopProcesses(): Promise<{ stopped: ProcessKind[]; left: ProcessKind[] }> {
    const running = await this.processes.running();
    const stopped: ProcessKind[] = [];
    const left: ProcessKind[] = [];

    // The gateway comes first, because it needs the broker.
    for (const kind of ["gateway", "broker"] as const) {
      const ended = await Promise.all(
        running.filter((process) => process.kind === kind).map((process) => this.processes.stop(process)),
      );
      ended.forEach((hasEnded) => (hasEnded ? stopped : left).push(kind));
    }

    this.log.info(
      `[launcher] Stopped: ${stopped.join(", ") || "nothing"}. Still running: ${left.join(", ") || "nothing"}.`,
    );
    return { stopped: stopped, left: left };
  }

  private async start(url: string, bind: string): Promise<boolean> {
    const began = Date.now();
    const omp = await this.findOmp();
    this.log.info("[launcher] Nothing answers at the gateway's address, so OMP is started.");

    try {
      const broker = await this.provideBroker(omp);

      // Another window may have been faster.
      if ((await probe(`${url}/healthz`)) === "free") {
        const env = ompEnvironment(omp, broker === undefined ? undefined : `http://${broker}`);
        const args = ["auth-gateway", "serve", `--bind=${bind}`];
        const launched = await this.processes.launch(omp, env, args, { kind: "gateway", bind: bind });
        await this.waitFor(`${url}/healthz`, launched, "gateway", bind);
      }

      // The user may have stopped the gateway meanwhile, before it was running. This can be in
      // another window, which doesn't know about processes that are started after that.
      if (!this.settings.startsGateway()) {
        await this.stopProcesses();
        return false;
      }

      await this.endpoint.useToken(url, await this.readToken(omp));
      this.log.info(`[launcher] The OMP gateway is running, after ${Date.now() - began} ms.`);
      return true;
    } catch (error) {
      if (error instanceof GatewayStartError) {
        throw error;
      }

      // Such as a file that isn't a program, or a full disk.
      this.log.error(`[launcher] ${describeError(error)}`);
      throw new GatewayStartError("OMP could not be started.", "The log says more.");
    }
  }

  private async findOmp(): Promise<string> {
    const omp = await findOmp(this.settings.getOmpPath());

    if (omp === undefined) {
      throw new GatewayStartError(
        "The OMP gateway can't be started, because `omp` was not found.",
        "Install OMP, or enter the path of its program in the setting `ompChatProvider.ompPath`.",
      );
    }

    return omp;
  }

  /**
   * Makes sure that there is a broker. Returns the address of the one on this computer, or
   * `undefined` if OMP's configuration names one, which the gateway then finds itself.
   */
  private async provideBroker(omp: string): Promise<string | undefined> {
    const status = await brokerStatus(omp);

    if (status.brokerConfigured) {
      if (!status.brokerAuthenticated) {
        throw new GatewayStartError(
          "The auth broker in your OMP configuration doesn't answer or refuses the token.",
          "Start it, or remove `auth.broker.url` to use the logins of this computer.",
        );
      }

      return undefined;
    }

    const bind = this.brokerBind;

    // If a broker is there already, or that of another window was faster, it can belong to
    // another user of this computer.
    if (!(await this.startBroker(omp, bind)) && !(await brokerStatus(omp, `http://${bind}`)).brokerAuthenticated) {
      throw new GatewayStartError(
        `The auth broker at ${bind} belongs to someone else.`,
        "Start the gateway yourself, with a broker on another port.",
      );
    }

    return bind;
  }

  /**
   * Starts a broker unless there is one. Returns whether it is the one from here.
   */
  private async startBroker(omp: string, bind: string): Promise<boolean> {
    const url = `http://${bind}/v1/healthz`;
    const found = await probe(url);

    if (found === "omp") {
      return false;
    }

    if (found !== "free") {
      throw portTaken("auth broker", bind);
    }

    const args = ["auth-broker", "serve", `--bind=${bind}`];
    const launched = await this.processes.launch(omp, ompEnvironment(omp), args, { kind: "broker", bind: bind });
    await this.waitFor(url, launched, "auth broker", bind);
    return launched.exitCode === undefined;
  }

  /**
   * Waits until a server answers, whoever has started it. If our process ends, it can only
   * be another one, which must then have the port already.
   */
  private async waitFor(url: string, launched: LaunchedProcess, name: string, bind: string): Promise<void> {
    const deadline = Date.now() + START_TIMEOUT_MS;

    while (Date.now() < deadline) {
      const ended = launched.exitCode !== undefined;
      const found = await probe(url);

      if (found === "omp") {
        return;
      }

      if (ended && found !== "silent") {
        this.log.error(`[launcher] The ${name} ended with code ${launched.exitCode}.`);
        throw found === "other"
          ? portTaken(name, bind)
          : new GatewayStartError(
              `The OMP ${name} ended right after its start.`,
              `Run \`omp ${name === "gateway" ? "auth-gateway status" : "auth-broker list"}\` in a terminal to see why.`,
            );
      }

      await sleep(100);
    }

    throw new GatewayStartError(`The OMP ${name} takes too long to start.`, "It is looked for again later.");
  }

  /**
   * Asks OMP for the gateway's token. OMP creates it if there is none yet.
   */
  private async readToken(omp: string): Promise<string> {
    const { succeeded, output } = await runOmp(omp, ["auth-gateway", "token"], ompEnvironment(omp));

    if (!succeeded || !/^\S+$/.test(output)) {
      throw new GatewayStartError(
        "OMP did not tell the gateway's token.",
        "Run `omp auth-gateway token` in a terminal to see why.",
      );
    }

    return output;
  }
}

/**
 * Where the gateway has to listen for this address, or `undefined` if it can't be started
 * from here: on another computer, or behind a server that adds a path or encryption.
 */
export function localBind(url: string): string | undefined {
  const { protocol, hostname, port, pathname } = new URL(url);

  if (protocol !== "http:" || port === "" || pathname !== "/") {
    return undefined;
  }

  switch (hostname) {
    // OMP would only use one of the addresses that this name can stand for.
    case "localhost":
    case "127.0.0.1":
      return `127.0.0.1:${port}`;
    case "[::1]":
      return `[::1]:${port}`;
    default:
      return undefined;
  }
}

/**
 * Asks OMP which broker the gateway would use, with its own rules: environment, profile,
 * configuration and token file.
 */
async function brokerStatus(
  omp: string,
  brokerUrl?: string,
): Promise<{ brokerConfigured: boolean; brokerAuthenticated: boolean }> {
  const { output } = await runOmp(omp, ["auth-gateway", "status", "--json"], ompEnvironment(omp, brokerUrl));

  try {
    const status: unknown = JSON.parse(output);

    if (isRecord(status) && typeof status["brokerConfigured"] === "boolean") {
      return {
        brokerConfigured: status["brokerConfigured"],
        brokerAuthenticated: status["brokerAuthenticated"] === true,
      };
    }
  } catch {}

  if (brokerUrl !== undefined) {
    // Without any token for a broker, OMP only prints an error.
    return { brokerConfigured: true, brokerAuthenticated: false };
  }

  throw new GatewayStartError(
    "The OMP gateway can't be started, because OMP doesn't tell its state.",
    "It may be too old. Update it, or run `omp auth-gateway status` in a terminal to see why.",
  );
}

/**
 * Finds out who listens at an address of this computer: OMP, nobody, another program, or
 * one that is silent, which can also be an OMP that is still busy with its start.
 */
async function probe(url: string): Promise<"omp" | "free" | "other" | "silent"> {
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);

  try {
    const response = await sendRequest(url, { signal: signal });
    const body: unknown = JSON.parse(await text(response));
    return isRecord(body) && body["ok"] === true && typeof body["version"] === "string" ? "omp" : "other";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ECONNREFUSED" ? "free" : signal.aborted ? "silent" : "other";
  }
}

function portTaken(name: string, bind: string): GatewayStartError {
  return new GatewayStartError(
    `The OMP ${name} can't be started, because another program uses ${bind}.`,
    "Stop that program, or start the gateway yourself with other ports.",
  );
}
