import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Answer } from "./support/user.ts";
import type { EndpointChange } from "../src/gateway/endpoint.ts";
import { GatewayConnection } from "../src/extension/gatewayConnection.ts";
import { GatewaySetup } from "../src/extension/gatewaySetup.ts";
import { CommandId } from "../src/extension/commandId.ts";
import { GatewayClient } from "../src/gateway/client.ts";
import { GatewayTokenError } from "../src/gateway/errors.ts";
import { StoredGatewayEndpoint } from "../src/extension/storedGatewayEndpoint.ts";
import { ExtensionSettings } from "../src/extension/settings.ts";
import { Panel } from "../src/wizard/panel.ts";
import { ManagementWizard } from "../src/wizard/managementWizard.ts";
import { createClient } from "./support/client.ts";
import { GO_BACK, scriptedUser } from "./support/user.ts";
import { commands, EventEmitter, settings, window, workspace } from "./support/vscode.ts";

const OLD = "http://127.0.0.1:4000";
const NEW = "http://example.com:4000";

describe("the connection to the gateway", () => {
  let stored: Map<string, string>;
  let secretChanged: EventEmitter<{ key: string }>;
  let extensionSettings: ExtensionSettings;
  let endpoint: StoredGatewayEndpoint;

  beforeEach(() => {
    settings.clear();
    stored = new Map();
    secretChanged = new EventEmitter();
    extensionSettings = new ExtensionSettings();
    endpoint = new StoredGatewayEndpoint(
      {
        secrets: {
          onDidChange: secretChanged.event,
          get: async (key: string) => stored.get(key),
          store: async (key: string, value: string) => {
            stored.set(key, value);
            secretChanged.fire({ key: key });
          },
          delete: async (key: string) => {
            stored.delete(key);
            secretChanged.fire({ key: key });
          },
        },
      } as never,
      extensionSettings,
    );
  });

  describe("a change of the settings", () => {
    it("is reported if it concerns the connection, also when another window made it", async () => {
      const changed = vi.fn();
      endpoint.onDidChange(changed);
      await extensionSettings.setGatewayUrl(NEW);
      secretChanged.fire({ key: "omp.gatewayToken" });
      expect(changed).toHaveBeenCalledTimes(2);
      secretChanged.fire({ key: "other" });
      await workspace.getConfiguration("chat").update("utilityModel", "omp-chat-provider/x");
      await workspace.getConfiguration("ompChatProvider").update("removeCopilotMentions", true);
      expect(changed).toHaveBeenCalledTimes(2);
      endpoint.dispose();
      await extensionSettings.setGatewayUrl(OLD);
      expect(changed).toHaveBeenCalledTimes(2);
    });

    it.each([
      [undefined, OLD, []],
      [OLD, undefined, []],
      [undefined, `${OLD}/v1`, ["equivalent"]],
      [`${OLD}/v1`, undefined, ["equivalent"]],
      [undefined, 4000, ["different"]],
      [4000, 5000, ["different"]],
      [4000, OLD, ["different"]],
      [OLD, NEW, ["different"]],
    ])("of the address from %j to %j is reported as %j", async (before, after, reported) => {
      const configuration = workspace.getConfiguration("ompChatProvider");
      await configuration.update("gatewayUrl", before);
      const changed = vi.fn();
      endpoint.onDidChange(changed);
      await configuration.update("gatewayUrl", after);
      expect(changed.mock.calls.flat()).toEqual(reported);
    });

    it("is reported if an entry that hides the address is added or removed", async () => {
      const changed = vi.fn();
      endpoint.onDidChange(changed);
      // VS Code doesn't name `ompChatProvider.gatewayUrl` then, as with a change of another setting.
      const other = workspace.getConfiguration("chat");
      settings.set("ompChatProvider", 5);
      await other.update("utilityModel", "a");
      expect(changed).toHaveBeenCalledTimes(1);
      settings.delete("ompChatProvider");
      await other.update("utilityModel", "b");
      expect(changed).toHaveBeenCalledTimes(2);
    });

    it("is reported once if the address and the token are saved together, and not if they are the same", async () => {
      const tokens: Array<string | undefined> = [];
      endpoint.onDidChange(() => tokens.push(stored.get("omp.gatewayToken")));
      await endpoint.save(NEW, "secret");
      await endpoint.save(`${NEW} `, " secret ");
      expect(tokens).toEqual([JSON.stringify({ url: NEW, token: "secret" })]);
      await endpoint.save(NEW, "");
      await endpoint.save(NEW, "");
      expect(tokens).toHaveLength(2);
    });

    it("is not reported if the same address is saved in another form, because the setup connects anyway", async () => {
      const changed = vi.fn();
      endpoint.onDidChange(changed);
      await endpoint.save(`${OLD}/v1`, "");
      expect(changed).not.toHaveBeenCalled();
    });

    it("is reported again after the address and the token were saved, also if that failed", async () => {
      const changed = vi.fn();
      endpoint.onDidChange(changed);
      await endpoint.save(NEW, "secret");
      await extensionSettings.setGatewayUrl(OLD);
      expect(changed).toHaveBeenCalledTimes(2);

      vi.spyOn(stored, "set").mockImplementationOnce(() => {
        throw new Error("locked");
      });
      // This still changes the address.
      await expect(endpoint.save(NEW, "other")).rejects.toThrow("locked");
      await extensionSettings.setGatewayUrl(OLD);
      expect(changed).toHaveBeenCalledTimes(4);
    });

    it("makes VS Code ask for the models again if it concerns the utility models", async () => {
      const client = createClient(OLD, undefined);
      const changed = vi.fn();
      client.provider.onDidChangeLanguageModelChatInformation(changed);
      await workspace.getConfiguration("chat").update("utilitySmallModel", "omp-chat-provider/x");
      expect(changed).toHaveBeenCalledOnce();
      await extensionSettings.setGatewayUrl(NEW);
      client.dispose();
      await workspace.getConfiguration("chat").update("utilityModel", "omp-chat-provider/x");
      expect(changed).toHaveBeenCalledOnce();
    });
  });

  describe("the address", () => {
    /**
     * The error that everyone gets who wants to use the address.
     */
    const refusal = () => {
      try {
        return endpoint.getUrl();
      } catch (error) {
        return error;
      }
    };

    it.each([undefined, OLD, ` ${OLD}/v1/ `])("is valid if the settings have %j", (value) => {
      settings.set("ompChatProvider.gatewayUrl", value);
      expect(extensionSettings.getGatewayUrl()).toEqual({ status: "ok", entered: value ?? OLD, value: OLD });
      expect(endpoint.getUrl()).toBe(OLD);
    });

    it.each([null, "", "  "])("is missing if the settings have %j", (value) => {
      settings.set("ompChatProvider.gatewayUrl", value);
      expect(extensionSettings.getGatewayUrl()).toEqual({ status: "missing", entered: "" });
      expect(refusal()).toMatchObject({ title: "No address of the OMP gateway is set." });
    });

    it("is missing if VS Code finds nothing, not even the default", () => {
      settings.set("ompChatProvider", 5);
      expect(extensionSettings.getGatewayUrl()).toEqual({ status: "missing", entered: "" });
    });

    it.each([
      [4000, "4000", "Enter a valid URL."],
      [[OLD], `["${OLD}"]`, "Enter a valid URL."],
      ["localhost:4000", "localhost:4000", "Use an http:// or https:// URL."],
      [
        "http://me:hunter2@host",
        "http://me:hunter2@host",
        "Enter only the address. The token is asked for separately.",
      ],
      [`${OLD}/#`, `${OLD}/#`, "Enter only the address. The token is asked for separately."],
      [`${OLD}?`, `${OLD}?`, "Enter only the address. The token is asked for separately."],
    ])("is refused with the reason if the settings have %j", (value, entered, reason) => {
      settings.set("ompChatProvider.gatewayUrl", value);
      expect(extensionSettings.getGatewayUrl()).toEqual({ status: "error", entered: entered, reason: reason });
      const error = refusal();
      expect(error).toMatchObject({ detail: reason });
      expect(String(error)).not.toContain(entered);
    });
  });

  describe("the token", () => {
    it("is only for the gateway it was entered for", async () => {
      await endpoint.save(OLD, " secret ");
      expect(await endpoint.getToken(endpoint.getUrl())).toBe("secret");
      settings.set("ompChatProvider.gatewayUrl", NEW);
      expect(await endpoint.getToken(endpoint.getUrl())).toBeUndefined();
      settings.set("ompChatProvider.gatewayUrl", `${OLD}/v1/`);
      expect(await endpoint.getToken(endpoint.getUrl())).toBe("secret");
    });

    it("doesn't count if it was stored without an address", async () => {
      stored.set("omp.gatewayToken", "secret");
      expect(await endpoint.getToken(OLD)).toBeUndefined();
    });

    it("is removed by an empty one", async () => {
      await endpoint.save(OLD, "secret");
      await endpoint.save(OLD, "");
      expect(stored.size).toBe(0);
    });
  });

  describe("automatic attempts", () => {
    const start = Date.parse("2026-12-24T12:00:00Z");
    let connection: GatewayConnection;
    let changed: EventEmitter<EndpointChange>;

    /**
     * When the connection was tried, in seconds since the start.
     */
    let tried: number[];

    beforeEach(() => {
      vi.useFakeTimers({ now: start });
      tried = [];
      changed = new EventEmitter();
      vi.spyOn(GatewayClient.prototype, "discover").mockRejectedValue(new Error("away"));
      const gateway = {
        getUrl: () => OLD,
        getToken: async () => {
          tried.push((Date.now() - start) / 1000);
          return undefined;
        },
        onDidChange: changed.event,
      };
      connection = new GatewayConnection(gateway, { debug: () => {}, info: () => {}, error: () => {} } as never);
    });

    afterEach(() => {
      connection.dispose();
      vi.useRealTimers();
    });

    it("wait longer each time, up to 5 minutes, and end with the extension", async () => {
      await connection.refresh();
      await vi.advanceTimersByTimeAsync(1_000_000);
      expect(tried).toEqual([0, 10, 30, 70, 150, 310, 610, 910]);
      connection.dispose();
      await vi.advanceTimersByTimeAsync(1_000_000);
      await connection.reconnect();
      expect(tried).toHaveLength(8);
    });

    it("don't wait longer because someone else has tried in between", async () => {
      await connection.refresh();
      await vi.advanceTimersByTimeAsync(15_000);
      await connection.reconnect();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tried).toEqual([0, 10, 15, 35, 75]);
    });

    it("begin with a short wait again after a change of the address or the token", async () => {
      await connection.refresh();
      await vi.advanceTimersByTimeAsync(35_000);
      changed.fire("different");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(tried).toEqual([0, 10, 30, 35, 45, 65]);
    });

    it.each([new Error("away"), new GatewayTokenError(OLD, true)])(
      "don't have to be awaited after the same address was written in another form (%s)",
      async (error) => {
        vi.spyOn(GatewayClient.prototype, "discover").mockRejectedValue(error);
        await connection.refresh();
        await vi.advanceTimersByTimeAsync(5000);
        changed.fire("equivalent");
        await vi.advanceTimersByTimeAsync(1000);
        expect(tried).toEqual([0, 5]);
      },
    );

    it("are not made while the gateway is connected, even if the same address is written in another form", async () => {
      vi.spyOn(GatewayClient.prototype, "discover").mockResolvedValue({
        version: "19.8.14",
        models: [],
        otherKinds: 0,
        malformed: [],
      });
      await connection.refresh();
      expect(connection.state).toBe("connected");
      changed.fire("equivalent");
      await vi.advanceTimersByTimeAsync(1_000_000);
      expect(tried).toEqual([0]);
    });
  });

  describe("the setup", () => {
    const reconnect = vi.fn(async () => {});

    const quotas = { refresh: async () => undefined } as never;

    const createSetup = () => new GatewaySetup({} as never, endpoint, { reconnect: reconnect } as never, quotas);

    const createWizard = (connection: GatewayConnection = {} as GatewayConnection) => {
      const none = {} as never;
      return new ManagementWizard(
        new Panel(),
        extensionSettings,
        endpoint,
        createSetup(),
        connection,
        none,
        none,
        none,
        none,
      );
    };

    /**
     * Runs the setup with these answers, and returns its steps.
     */
    const configure = async (...answers: Answer[]) => {
      reconnect.mockClear();
      const user = scriptedUser();
      user.answers.push(...answers);
      await createWizard().openConnectionSetup();
      return user;
    };

    it("saves the address and the token, and connects", async () => {
      await configure(`${NEW}/v1`, "secret");
      expect(endpoint.getUrl()).toBe(NEW);
      expect(await endpoint.getToken(NEW)).toBe("secret");
      expect(reconnect).toHaveBeenCalledOnce();
    });

    it("changes nothing if it is cancelled at the token", async () => {
      await endpoint.save(OLD, "old");
      await configure(NEW, undefined);
      expect(endpoint.getUrl()).toBe(OLD);
      expect(await endpoint.getToken(OLD)).toBe("old");
      expect(reconnect).not.toHaveBeenCalled();
    });

    it("keeps the token on Enter, but only offers it for its own gateway", async () => {
      await endpoint.save(OLD, "old");
      const { values, shown } = await configure(`${OLD}/v1`, GO_BACK, NEW, undefined);
      expect(values).toEqual([OLD, "old", `${OLD}/v1`, ""]);
      expect(shown[1]!.password).toBe(true);
    });

    it("asks for the address first if there is no valid one", async () => {
      settings.set("ompChatProvider.gatewayUrl", 4000);
      const user = scriptedUser();
      user.answers.push(NEW, "secret");
      await createWizard().openTokenSetup();
      expect(user.values).toEqual(["4000", ""]);
      expect(await endpoint.getToken(NEW)).toBe("secret");
    });

    it("saves and shows the address as it was entered", async () => {
      await configure(`${OLD}/v1`, "secret");
      expect(settings.get("ompChatProvider.gatewayUrl")).toBe(`${OLD}/v1`);
      const { values } = await configure(OLD, "secret");
      expect(values).toEqual([`${OLD}/v1`, "secret"]);
      expect(settings.get("ompChatProvider.gatewayUrl")).toBe(OLD);
    });

    it("doesn't change the address if only the token is set", async () => {
      settings.set("ompChatProvider.gatewayUrl", `${OLD}/v1`);
      const user = scriptedUser();
      user.answers.push("secret");
      await createWizard().openTokenSetup();
      expect(settings.get("ompChatProvider.gatewayUrl")).toBe(`${OLD}/v1`);
      expect(await endpoint.getToken(OLD)).toBe("secret");
    });

    it("doesn't write an address that is already set", async () => {
      await configure(OLD, "secret");
      expect(settings.has("ompChatProvider.gatewayUrl")).toBe(false);
    });

    it("says in the menu that the address isn't valid, and doesn't try to connect again", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      settings.set("ompChatProvider.gatewayUrl", 4000);
      const log = { error: vi.fn() };
      const connection = new GatewayConnection(endpoint, log as never);
      await connection.refresh();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
      expect(connection.state).toBe("failed");
      expect(connection.notices).toMatchObject([{ severity: "error", detail: "Enter a valid URL." }]);
      expect(log.error).toHaveBeenCalledOnce();

      const { shown } = scriptedUser();
      await createWizard(connection).openMenu();
      expect(shown[0]!.placeholder).toBe(
        "Error: The address of the OMP gateway in the settings is not valid. Enter a valid URL.",
      );
      connection.dispose();
    });

    it("shows a connection error only if it happens at the very first start", async () => {
      const show = vi.spyOn(window, "showWarningMessage");

      /**
       * Starts VS Code several times. Returns how many messages each start has shown.
       */
      const start = async (...errors: Array<Error | undefined>) => {
        const state = new Map<string, unknown>();
        const globalState = {
          get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
          update: async (key: string, value: unknown) => void state.set(key, value),
        };
        const messages: number[] = [];

        for (const error of errors) {
          show.mockClear();
          const gateway = { refresh: async () => {}, error: error };
          await new GatewaySetup({ globalState: globalState } as never, endpoint, gateway as never, quotas).welcome();
          messages.push(show.mock.calls.length);
        }

        return messages;
      };

      const away = new Error("away");
      expect(await start(away, away)).toEqual([1, 0]);
      expect(await start(undefined, away)).toEqual([0, 0]);
    });

    it("tells whether there was a token to remove", async () => {
      await endpoint.save(OLD, "secret");
      const show = vi.spyOn(window, "showInformationMessage");
      const setup = createSetup();
      await setup.clearToken();
      await setup.clearToken();
      expect(stored.size).toBe(0);
      expect(show.mock.calls).toEqual([
        ["The OMP gateway token was removed."],
        ["There is no stored OMP gateway token."],
      ]);
    });

    it("runs a command from the button of an error message", async () => {
      const setup = createSetup();
      const run = vi.spyOn(commands, "executeCommand");
      const show = vi.spyOn(window, "showWarningMessage").mockImplementation(async (_message, button) => button);
      await setup.offerFix(new Error("away"));
      await setup.offerFix(new GatewayTokenError(NEW, true));
      expect(run.mock.calls).toEqual([[CommandId.Configure], [CommandId.SetToken]]);
      expect(show).toHaveBeenLastCalledWith(`The OMP gateway at ${NEW} rejected the token.`, "Set Token");
    });

    it("goes back from the token to the entered address, but not further", async () => {
      const { steps, values } = await configure(NEW, GO_BACK, undefined);
      expect(steps).toEqual(["OMP Gateway URL", "← OMP Gateway Token", "OMP Gateway URL"]);
      expect(values).toEqual([OLD, "", NEW]);
    });
  });
});
