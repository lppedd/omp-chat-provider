import type { MockGateway } from "./support/gateway.ts";
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands } from "vscode";
import { GatewayTokenError } from "../src/gateway/errors.ts";
import { createClient } from "./support/client.ts";
import { listen, MODEL, startGateway, TOKEN } from "./support/gateway.ts";

describe("the model registry", () => {
  let gateway: MockGateway;
  let client: ReturnType<typeof createClient>;
  let release: () => void;

  beforeEach(async () => {
    gateway = await startGateway();
    gateway.hold = new Promise((resolve) => (release = resolve));
    client = createClient(gateway.url, TOKEN);
  });

  afterEach(async () => {
    release();
    client.dispose();
    await gateway.stop();
  });

  const reached = async () => {
    while (gateway.requests.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  it("tells a lost connection from an answer it does not understand", async () => {
    const server = createServer((_request, response) => {
      response
        .writeHead(200, {
          "content-type": "application/json",
          "content-length": 100,
        })
        .write('{"ok":');
      setTimeout(() => response.destroy(), 20);
    });
    client.endpoint.url = await listen(server);
    await client.connection.refresh();
    expect(client.connection.error).toMatchObject({ name: "GatewayConnectionLostError" });
    server.close();
  });

  it("gives VS Code the family without the maker and the region", async () => {
    const families = {
      "claude-opus-5-5": "claude-opus-5-5",
      "anthropic/claude-opus-5-5": "claude-opus-5-5",
      "anthropic.claude-opus-5-5": "claude-opus-5-5",
      "us.anthropic.claude-opus-5-5": "claude-opus-5-5",
      "us-gov.openai.gpt-oss-20b-1:0": "gpt-oss-20b-1:0",
      "global.xai.grok-4.6": "grok-4.6",
      "openai-gpt-5.1": "gpt-5.1",
      "gpt-6.1-sol": "gpt-6.1-sol",
      "qwen3.5-coder": "qwen3.5-coder",
    };
    gateway.models = Object.keys(families).map((id) => ({ ...MODEL, id: id }));
    release();
    const models = await client.models();
    expect(Object.fromEntries(models.map((model) => [model.version, model.family]))).toEqual(families);
  });

  describe("a refresh that is running", () => {
    it("ends before VS Code's request to add the provider asks for an address", async () => {
      const run = vi.spyOn(commands, "executeCommand");
      void client.connection.refresh();
      await reached();
      const adding = client.provider.provideLanguageModelChatInformation({ silent: false }, {} as never);
      release();
      expect(await adding).toHaveLength(1);
      expect(run).not.toHaveBeenCalled();
      gateway.models = [];
      await client.connection.reconnect();
      await client.provider.provideLanguageModelChatInformation({ silent: false }, {} as never);
      expect(run).toHaveBeenCalledOnce();
    });

    it("doesn't hold up the connection to another gateway", async () => {
      const other = await startGateway();
      other.models = [{ ...MODEL, id: "other" }];
      const first = client.models();
      await reached();
      client.endpoint.url = other.url;
      client.reconnect();
      const second = client.models();

      // Everyone gets the new models, also who asked before the change.
      for (const models of await Promise.all([first, second])) {
        expect(models).toMatchObject([{ gatewayId: "anthropic/other" }]);
      }

      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(client.registry.models).toMatchObject([{ gatewayId: "anthropic/other" }]);
      expect(client.logs).toHaveLength(1);
      await other.stop();
    });

    it("brings no models back once the token is gone", async () => {
      const running = client.models();
      await reached();
      client.endpoint.token = undefined;
      client.reconnect();
      release();
      expect(await running).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(client.registry.models).toEqual([]);
      expect(client.connection.error).toBeInstanceOf(GatewayTokenError);
    });
  });
});
