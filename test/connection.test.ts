import { beforeEach, describe, expect, it, vi } from "vitest";
import { window } from "vscode";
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

  const enterToken = async (token: string) => {
    vi.spyOn(window, "showInputBox").mockResolvedValueOnce(token);
    await connection.promptToken();
  };

  describe("the token", () => {
    it("is only for the gateway it was entered for", async () => {
      await enterToken(" secret ");
      expect(await connection.token(connection.url)).toBe("secret");
      settings.set("ompChatProvider.gatewayUrl", NEW);
      expect(await connection.token(connection.url)).toBeUndefined();
      settings.set("ompChatProvider.gatewayUrl", `${OLD}/v1/`);
      expect(await connection.token(connection.url)).toBe("secret");
    });

    it("from an earlier version belongs to the gateway in use", async () => {
      stored.set("omp.gatewayToken", "secret");
      expect(await connection.token(OLD)).toBe("secret");
      expect(await connection.token(NEW)).toBeUndefined();
      expect(await connection.token(OLD)).toBe("secret");
    });

    it("is removed by an empty answer", async () => {
      await enterToken("secret");
      await enterToken("");
      expect(stored.size).toBe(0);
    });
  });
});
