/**
 * Several windows that start the real OMP together. Run with `OMP_BIN=... npm run test:gateway`.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GatewayClient } from "../../src/gateway/client.ts";
import { GatewayConnection } from "../../src/extension/gatewayConnection.ts";
import { ExtensionSettings } from "../../src/extension/settings.ts";
import { StoredGatewayEndpoint } from "../../src/extension/storedGatewayEndpoint.ts";
import { GatewayLauncher } from "../../src/launch/gatewayLauncher.ts";
import { LaunchedProcesses } from "../../src/launch/launchedProcesses.ts";
import { createClient } from "../support/client.ts";
import { system, text, user } from "../support/harness.ts";
import { settings } from "../support/vscode.ts";
import { freePort, startStack, UTILITY_ANSWER } from "./stack.ts";

describe("the launcher with the real OMP", () => {
  let stack: Awaited<ReturnType<typeof startStack>>;
  let storage: string;
  let broker: string;

  beforeAll(async () => {
    stack = await startStack();
    storage = await mkdtemp(join(tmpdir(), "omp-launched-"));
    broker = `127.0.0.1:${await freePort()}`;

    for (const [name, value] of Object.entries(stack.env)) {
      vi.stubEnv(name, value);
    }

    settings.clear();
    settings.set("ompChatProvider.gatewayUrl", `http://127.0.0.1:${await freePort()}`);
    settings.set("ompChatProvider.ompPath", process.env["OMP_BIN"]);
    settings.set("ompChatProvider.startGateway", true);
  }, 60_000);

  afterAll(async () => {
    await openWindow().launcher.stop();
    await stack.stop();
    await rm(storage, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }, 60_000);

  function openWindow() {
    const context = {
      globalStorageUri: { fsPath: storage },
      secrets: {
        onDidChange: () => ({ dispose() {} }),
        get: async () => undefined,
      },
    } as never;
    const log = { debug() {}, info() {}, warn() {}, error() {} } as never;
    const extensionSettings = new ExtensionSettings();
    const endpoint = new StoredGatewayEndpoint(context, extensionSettings);
    const launcher = new GatewayLauncher(context, extensionSettings, endpoint, log);
    launcher.brokerBind = broker;
    return {
      endpoint: endpoint,
      launcher: launcher,
      connection: new GatewayConnection(endpoint, log, launcher),
    };
  }

  const running = async () => {
    const processes = await new LaunchedProcesses(join(storage, "gateway")).running();
    return processes.map((process) => process.kind).sort();
  };

  it("starts one gateway for windows that open together, which answers a chat", { timeout: 90_000 }, async () => {
    const windows = Array.from({ length: 5 }, openWindow);
    await Promise.all(windows.map((window) => window.connection.refresh()));
    expect(windows.map((window) => window.connection.error)).toEqual(windows.map(() => undefined));
    await vi.waitFor(async () => expect(await running()).toEqual(["broker", "gateway"]), 20_000);

    const { endpoint } = windows[0]!;
    const url = endpoint.getUrl();
    const token = await endpoint.getToken(url);
    expect(token).toBe((await readFile(join(stack.env.HOME!, ".omp", "auth-gateway.token"), "utf8")).trim());

    const client = createClient(url, token);
    const model = (await client.models()).find((candidate) => candidate.id === "anthropic/claude-opus-5-6")!;
    expect(text(await client.chat(model, [system("Be helpful"), user("Hello")]))).toBe(UTILITY_ANSWER);
    client.dispose();

    expect(await windows[1]!.launcher.stop()).toEqual({ stopped: ["gateway", "broker"], left: [] });
    await expect(new GatewayClient(url, token).discover(AbortSignal.timeout(5_000))).rejects.toThrow("Cannot reach");
    windows.forEach((window) => window.connection.dispose());
  });
});
