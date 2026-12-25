import type { MockGateway } from "./support/gateway.ts";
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
