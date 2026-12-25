import { beforeEach, describe, expect, it, vi } from "vitest";
import { window } from "vscode";
import { GatewaySetup } from "../src/extension/gatewaySetup.ts";
import { ConnectionSettings } from "../src/extension/settings.ts";
import { settings } from "./support/vscode.ts";

const OLD = "http://127.0.0.1:4000";
const NEW = "http://example.com:4000";

describe("the connection to the gateway", () => {
  let stored: Map<string, string>;
  let connection: ConnectionSettings;

  beforeEach(() => {
    settings.clear();
    stored = new Map();
    connection = new ConnectionSettings({
      secrets: {
        get: async (key: string) => stored.get(key),
        store: async (key: string, value: string) => void stored.set(key, value),
        delete: async (key: string) => void stored.delete(key),
      },
    } as never);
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

    /**
     * Runs the setup with these answers. `undefined` stands for Escape.
     */
    const configure = async (...answers: Array<string | undefined>) => {
      refresh.mockClear();
      const ask = vi.spyOn(window, "showInputBox");
      answers.forEach((answer) => ask.mockResolvedValueOnce(answer));
      await new GatewaySetup({} as never, connection, { refresh: refresh } as never).configure();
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
  });
});
