import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayTokenError } from "../src/gateway/errors.ts";
import { GatewayConnection } from "../src/extension/gatewayConnection.ts";
import { ExtensionSettings } from "../src/extension/settings.ts";
import { StoredGatewayEndpoint } from "../src/extension/storedGatewayEndpoint.ts";
import { GatewayLauncher, localBind } from "../src/launch/gatewayLauncher.ts";
import { LaunchedProcesses } from "../src/launch/launchedProcesses.ts";
import { findOmp, ompCommand, ompEnvironment } from "../src/launch/omp.ts";
import { listen } from "./support/gateway.ts";
import { EventEmitter, settings } from "./support/vscode.ts";

/**
 * Behaves like `omp`, as far as the launcher needs it: the gateway wants a broker, only one
 * process gets a port, and the token is in a file.
 */
const FAKE_OMP = `#!${process.execPath}
const { createServer } = require("node:http");
const [group, action, option] = process.argv.slice(2);
const broker = process.env.OMP_AUTH_BROKER_URL;
if (action === "token") {
  console.log("the-token");
} else if (action === "status") {
  console.log(JSON.stringify({ brokerConfigured: broker !== undefined, brokerAuthenticated: broker !== undefined }));
  process.exitCode = 1;
} else {
  const [host, port] = option.replace("--bind=", "").split(":");
  const server = createServer((request, response) => {
    if (request.url.endsWith("/healthz")) {
      response.end(JSON.stringify({ ok: true, version: "19.8.14" }));
    } else if (request.headers.authorization !== "Bearer the-token") {
      response.writeHead(401).end('{"error":"unauthorized"}');
    } else {
      response.end('{"models":[{"id":"m","name":"M","api":"a","provider":"p","input":["text"]}]}');
    }
  });
  server.on("error", () => process.exit(1));
  setTimeout(() => (group === "auth-gateway" && !broker ? process.exit(1) : server.listen(Number(port), host)), 100);
}
`;

describe("the launcher", () => {
  let folder: string;
  let broker: string;
  let opened: GatewayConnection[];
  let logs: string[];

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "omp-launcher-"));
    await writeFile(join(folder, "omp"), FAKE_OMP);
    await chmod(join(folder, "omp"), 0o755);
    settings.clear();
    settings.set("ompChatProvider.gatewayUrl", `http://127.0.0.1:${await freePort()}`);
    broker = `127.0.0.1:${await freePort()}`;
    settings.set("ompChatProvider.ompPath", join(folder, "omp"));
    settings.set("ompChatProvider.startGateway", true);
    opened = [];
    logs = [];
  });

  afterEach(async () => {
    opened.forEach((connection) => connection.dispose());
    await openWindow().launcher.stop();
    await rm(folder, { recursive: true, force: true, maxRetries: 5 });
  });

  /**
   * What one VS Code window has of its own. All of them share the folder.
   */
  function openWindow() {
    const secrets = new Map<string, string>();
    const secretChanged = new EventEmitter<{ key: string }>();
    const context = {
      globalStorageUri: { fsPath: join(folder, "storage") },
      secrets: {
        onDidChange: secretChanged.event,
        get: async (key: string) => secrets.get(key),
        store: async (key: string, value: string) => {
          secrets.set(key, value);
          secretChanged.fire({ key: key });
        },
      },
    } as never;
    const write = (line: string) => logs.push(line);
    const log = { debug: write, info: write, warn: write, error: write } as never;
    const extensionSettings = new ExtensionSettings();
    const endpoint = new StoredGatewayEndpoint(context, extensionSettings);
    const launcher = new GatewayLauncher(context, extensionSettings, endpoint, log);
    launcher.brokerBind = broker;
    const window = {
      secrets: secrets,
      launcher: launcher,
      connection: new GatewayConnection(endpoint, log, launcher),
    };
    opened.push(window.connection);
    return window;
  }

  const processes = () => new LaunchedProcesses(join(folder, "storage", "gateway"));

  it("starts one broker and one gateway for windows that open together, and reads the token", async () => {
    const windows = [openWindow(), openWindow(), openWindow(), openWindow()];
    await Promise.all(windows.map((window) => window.connection.refresh()));
    expect(windows.map((window) => window.connection.error)).toEqual([undefined, undefined, undefined, undefined]);
    expect(windows.map((window) => window.connection.discovery?.models.length)).toEqual([1, 1, 1, 1]);
    await vi.waitFor(async () =>
      expect((await processes().running()).map((process) => process.kind).sort()).toEqual(["broker", "gateway"]),
    );
    expect(logs.join("\n")).not.toMatch(/the-token|omp-launcher-/);
  });

  it("starts a gateway again that has crashed, but not one that the user has stopped", async () => {
    const window = openWindow();
    await window.connection.refresh();
    const first = (await processes().running()).find((process) => process.kind === "gateway")!;
    process.kill(first.pid, "SIGKILL");
    await vi.waitFor(async () => expect(await processes().running()).toHaveLength(1));
    await window.connection.reconnect();
    expect(window.connection.state).toBe("connected");

    expect(await openWindow().launcher.stop()).toEqual({ stopped: ["gateway", "broker"], left: [] });
    await window.connection.reconnect();
    await openWindow().connection.refresh();
    expect(window.connection.state).toBe("failed");
    expect(await processes().running()).toEqual([]);
    settings.set("ompChatProvider.startGateway", true);
    await window.connection.reconnect();
    expect(window.connection.state).toBe("connected");
  });

  it("stops what it has started if the user turns it off during the start", async () => {
    const window = openWindow();
    const refreshed = window.connection.refresh();
    await vi.waitFor(async () => expect(await processes().running()).toHaveLength(1));
    settings.set("ompChatProvider.startGateway", false);
    await refreshed;
    expect(window.connection.state).toBe("failed");
    expect(await processes().running()).toEqual([]);
  });

  it("ends a gateway that hangs", { timeout: 30_000 }, async () => {
    const window = openWindow();
    await window.connection.refresh();
    const gateway = (await processes().running()).find((process) => process.kind === "gateway")!;
    process.kill(gateway.pid, "SIGSTOP");
    expect(await window.launcher.stop()).toEqual({ stopped: ["gateway", "broker"], left: [] });
  });

  it("reads the token if the gateway refuses the stored one, and doesn't store it", async () => {
    await openWindow().connection.refresh();
    const window = openWindow();
    const url = settings.get("ompChatProvider.gatewayUrl");
    window.secrets.set("omp.gatewayToken", JSON.stringify({ url: url, token: "from another computer" }));
    await window.connection.refresh();
    expect(window.connection.state).toBe("connected");
    expect(window.secrets.get("omp.gatewayToken")).toContain("from another computer");
  });

  it("only complains about the token if the gateway runs and OMP isn't found", async () => {
    await openWindow().connection.refresh();
    settings.set("ompChatProvider.ompPath", join(folder, "missing"));
    const window = openWindow();
    await window.connection.refresh();
    expect(window.connection.error).toBeInstanceOf(GatewayTokenError);
  });

  it("starts nothing if it is turned off, or if another program uses the address", async () => {
    settings.delete("ompChatProvider.startGateway");
    await openWindow().connection.refresh();
    settings.set("ompChatProvider.startGateway", true);
    const other = createServer((_request, response) => response.writeHead(404).end("something else"));
    settings.set("ompChatProvider.gatewayUrl", await listen(other));
    const window = openWindow();
    await window.connection.refresh();
    expect(window.connection.notices[0]?.title).toContain("is not an OMP gateway");
    expect(await readdir(folder)).toEqual(["omp"]);
    other.close();
  });

  it("says that the port of the broker is taken", async () => {
    const other = createServer((_request, response) => response.writeHead(404).end("something else"));
    broker = new URL(await listen(other)).host;
    const window = openWindow();
    await window.connection.refresh();
    expect(window.connection.notices[0]?.title).toContain("another program uses 127.0.0.1:");
    expect(await processes().running()).toEqual([]);
    other.close();
  });

  it("never stops a process that only has the number of an earlier one", async () => {
    const other: ChildProcess = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    const storage = join(folder, "storage", "gateway");
    await mkdir(storage, { recursive: true });
    const record = {
      kind: "gateway",
      bind: "127.0.0.1:1",
      pid: other.pid,
      start: "earlier",
    };
    await writeFile(join(storage, "gateway-1.json"), JSON.stringify(record));
    expect(await processes().stop(record as never)).toBe(true);
    expect(await openWindow().launcher.stop()).toEqual({ stopped: [], left: [] });
    expect(other.exitCode ?? other.signalCode).toBeNull();
    expect(await readdir(storage)).toEqual([]);
    other.kill();
  });

  it("only starts gateways on this computer, without a path or encryption", () => {
    expect(localBind("http://localhost:4000")).toBe("127.0.0.1:4000");
    expect(localBind("http://[::1]:4000")).toBe("[::1]:4000");

    for (const url of [
      "http://example.com:4000",
      "https://127.0.0.1:4000",
      "http://127.0.0.1:4000/omp",
      "http://localhost",
    ]) {
      expect(localBind(url)).toBeUndefined();
    }
  });

  it("finds OMP in absolute folders of PATH, and never replaces a configured path", async () => {
    vi.stubEnv("PATH", `.:${folder}`);
    expect(await findOmp(undefined)).toBe(join(folder, "omp"));
    expect(await findOmp(join(folder, "missing"))).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it("keeps VS Code's variables from OMP, and the local broker out of the proxy", () => {
    vi.stubEnv("VSCODE_PID", "1");
    vi.stubEnv("NO_PROXY", "example.com");
    const env = ompEnvironment("/opt/omp/omp", "http://127.0.0.1:1");
    expect(env["VSCODE_PID"]).toBeUndefined();
    expect(env["NO_PROXY"]).toBe("example.com,127.0.0.1");
    expect(env["PATH"]).toContain(":/opt/omp:");
    vi.unstubAllEnvs();
  });

  it("starts a .cmd file with cmd.exe", () => {
    expect(ompCommand("C:\\a b\\omp.cmd", ["auth-gateway", "token"])[1]).toEqual([
      "/d",
      "/s",
      "/c",
      '""C:\\a b\\omp.cmd" auth-gateway token"',
    ]);
  });
});

async function freePort(): Promise<number> {
  const server = createServer();
  const { port } = new URL(await listen(server));
  await new Promise((resolve) => server.close(resolve));
  return Number(port);
}
