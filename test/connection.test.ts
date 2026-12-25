import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Answer } from "./support/user.ts";
import { GatewaySetup } from "../src/extension/gatewaySetup.ts";
import { CommandId } from "../src/extension/commandId.ts";
import { GatewayTokenError } from "../src/gateway/errors.ts";
import { ConnectionSettings } from "../src/extension/settings.ts";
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
  let connection: ConnectionSettings;

  beforeEach(() => {
    settings.clear();
    stored = new Map();
    secretChanged = new EventEmitter();
    connection = new ConnectionSettings({
      secrets: {
        onDidChange: secretChanged.event,
        get: async (key: string) => stored.get(key),
        store: async (key: string, value: string) => void stored.set(key, value),
        delete: async (key: string) => void stored.delete(key),
      },
    } as never);
  });

  describe("a change of the settings", () => {
    it("is reported if it concerns the connection, also when another window made it", async () => {
      const changed = vi.fn();
      connection.onDidChange(changed);
      await connection.setUrl(NEW);
      secretChanged.fire({ key: "omp.gatewayToken" });
      expect(changed).toHaveBeenCalledTimes(2);
      secretChanged.fire({ key: "other" });
      await workspace.getConfiguration("chat").update("utilityModel", "omp/x");
      expect(changed).toHaveBeenCalledTimes(2);
      connection.dispose();
      await connection.setUrl(OLD);
      expect(changed).toHaveBeenCalledTimes(2);
    });

    it("makes VS Code ask for the models again if it concerns the utility models", async () => {
      const client = createClient(OLD, undefined);
      const changed = vi.fn();
      client.provider.onDidChangeLanguageModelChatInformation(changed);
      await workspace.getConfiguration("chat").update("utilitySmallModel", "omp/x");
      expect(changed).toHaveBeenCalledOnce();
      await connection.setUrl(NEW);
      client.dispose();
      await workspace.getConfiguration("chat").update("utilityModel", "omp/x");
      expect(changed).toHaveBeenCalledOnce();
    });
  });

  describe("the token", () => {
    it("is only for the gateway it was entered for", async () => {
      await connection.setToken(" secret ");
      expect(await connection.token(connection.url)).toBe("secret");
      settings.set("ompChatProvider.gatewayUrl", NEW);
      expect(await connection.token(connection.url)).toBeUndefined();
      settings.set("ompChatProvider.gatewayUrl", `${OLD}/v1/`);
      expect(await connection.token(connection.url)).toBe("secret");
    });

    it("doesn't count if it was stored without an address", async () => {
      stored.set("omp.gatewayToken", "secret");
      expect(await connection.token(OLD)).toBeUndefined();
    });

    it("is removed by an empty one", async () => {
      await connection.setToken("secret");
      await connection.setToken("");
      expect(stored.size).toBe(0);
    });
  });

  describe("the setup", () => {
    const refresh = vi.fn(async () => []);

    const createSetup = () => new GatewaySetup({} as never, connection, { refresh: refresh } as never);

    /**
     * Runs the setup with these answers, and returns its steps.
     */
    const configure = async (...answers: Answer[]) => {
      refresh.mockClear();
      const user = scriptedUser();
      user.answers.push(...answers);
      const none = {} as never;
      await new ManagementWizard(new Panel(), connection, createSetup(), none, none, none, none).configure();
      return user;
    };

    it("saves the address and the token, and connects", async () => {
      await configure(`${NEW}/v1`, "secret");
      expect(connection.url).toBe(NEW);
      expect(await connection.token(NEW)).toBe("secret");
      expect(refresh).toHaveBeenCalledOnce();
    });

    it("changes nothing if it is cancelled at the token", async () => {
      await connection.setToken("old");
      await configure(NEW, undefined);
      expect(connection.url).toBe(OLD);
      expect(await connection.token(OLD)).toBe("old");
      expect(refresh).not.toHaveBeenCalled();
    });

    it("keeps the token on Enter, but only offers it for its own gateway", async () => {
      await connection.setToken("old");
      const { values, shown } = await configure(`${OLD}/v1`, GO_BACK, NEW, undefined);
      expect(values).toEqual([OLD, "old", `${OLD}/v1`, ""]);
      expect(shown[1]!.password).toBe(true);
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
          const gateway = { refresh: refresh, error: error };
          await new GatewaySetup({ globalState: globalState } as never, connection, gateway as never).welcome();
          messages.push(show.mock.calls.length);
        }

        return messages;
      };

      const away = new Error("away");
      expect(await start(away, away)).toEqual([1, 0]);
      expect(await start(undefined, away)).toEqual([0, 0]);
    });

    it("tells whether there was a token to remove", async () => {
      await connection.setToken("secret");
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
