import type { AddressInfo } from "node:net";
import type { MockGateway } from "./support/gateway.ts";
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient } from "./support/client.ts";
import { MODEL, startGateway, TOKEN } from "./support/gateway.ts";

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
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    client.connection.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await client.registry.refresh();
    expect(client.registry.error).toMatchObject({ name: "GatewayConnectionLostError" });
    server.close();
  });

  describe("a refresh that is running", () => {
    it("doesn't hold up the connection to another gateway", async () => {
      const other = await startGateway();
      other.models = [{ ...MODEL, id: "other" }];
      const first = client.registry.refresh();
      await reached();
      client.connection.url = other.url;
      client.registry.reset();
      const second = client.registry.refresh(true);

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

    it("brings no models back after a reset", async () => {
      const running = client.registry.refresh();
      await reached();
      client.registry.reset();
      release();
      expect(await running).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(client.registry.models).toEqual([]);
      expect(client.registry.error).toBeUndefined();
    });
  });
});
