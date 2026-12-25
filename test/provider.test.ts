import type { OmpModel } from "../src/chat/models.ts";
import type { MockGateway } from "./support/gateway.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient } from "./support/client.ts";
import { MODEL, startGateway, TOKEN } from "./support/gateway.ts";

describe("the chat provider", () => {
  let gateway: MockGateway;
  let client: ReturnType<typeof createClient>;
  let model: OmpModel;

  beforeEach(async () => {
    gateway = await startGateway();
    client = createClient(gateway.url, TOKEN);
    model = (await client.models())[0]!;
  });

  afterEach(async () => {
    client.registry.dispose();
    await gateway.stop();
  });

  describe("models", () => {
    const list = async (...models: unknown[]) => {
      gateway.models = models;
      await client.registry.refresh(true);
      return client.models();
    };

    it("maps OMP details", () => {
      expect(model).toMatchObject({
        id: "anthropic/claude-test",
        name: "Claude Test",
        detail: "anthropic",
        maxInputTokens: 136_000,
        maxOutputTokens: 64_000,
        maxContextWindowTokens: 200_000,
        capabilities: { imageInput: true, toolCalling: true },
        pricing: "$3 in / $15 out per 1M tokens",
        configurationSchema: {
          properties: { reasoningEffort: { enum: ["none", "low", "high", "max"], default: "high" } },
        },
      });
    });

    it("shows only chat models and skips malformed rows", async () => {
      const models = await list(
        MODEL,
        { ...MODEL, id: "img", kind: "image" },
        { ...MODEL, id: "chat", kind: "chat" },
        { ...MODEL, id: 5 },
        null,
      );
      expect(models.map(({ id }) => id).sort()).toEqual(["anthropic/chat", "anthropic/claude-test"]);
      expect(client.logs.at(-1)).toContain("1 other models hidden, 2 skipped");
    });

    it("adds the id to names that occur twice, and offers a larger context window", async () => {
      const models = await list(
        MODEL,
        {
          ...MODEL,
          id: "claude-test-2",
          maxContextWindow: 1_000_000,
        },
        { ...MODEL, provider: "openrouter" },
      );
      expect(models.map(({ name }) => name)).toEqual([
        "Claude Test",
        "Claude Test (claude-test-2)",
        "Claude Test (claude-test)",
      ]);
      expect(models[1]).toMatchObject({
        maxInputTokens: 936_000,
        configurationSchema: { properties: { contextSize: { enum: [136_000, 936_000], default: 136_000 } } },
      });
    });

    it("copes with missing limits, no thinking and no tools", async () => {
      const [bare] = await list({
        ...MODEL,
        thinking: undefined,
        contextWindow: null,
        maxTokens: null,
        supportsTools: false,
        cost: { input: 0, output: 0 },
        pricingStatus: "included",
      });
      expect(bare).toMatchObject({
        efforts: [],
        capabilities: { toolCalling: false },
        pricing: "Included in plan",
        maxInputTokens: 112_000,
      });
      expect(bare).not.toHaveProperty("configurationSchema");
    });

    it('leaves out "none" for models that must think', async () => {
      const [strict] = await list({
        ...MODEL,
        thinking: {
          efforts: ["low", "medium"],
          requiresEffort: true,
          defaultLevel: "low",
        },
      });
      expect(strict).toMatchObject({ efforts: ["low", "medium"], defaultEffort: "low" });
    });
  });

  describe("connection", () => {
    it("reports a rejected token", async () => {
      const other = createClient(gateway.url, "wrong");
      expect(await other.models()).toEqual([]);
      expect(other.registry.error).toMatchObject({ name: "GatewayTokenError" });
      other.registry.dispose();
    });

    it("keeps the known models while the gateway is away", async () => {
      await gateway.stop();
      expect(await client.registry.refresh(true)).toHaveLength(1);
      expect(String(client.registry.error)).toContain("omp auth-gateway serve");
    });

    it.each([
      ["18.22.2", "19.1.1 or newer is required"],
      ["nonsense", "not an OMP gateway"],
    ])("rejects gateway version %s", async (version, message) => {
      gateway.version = version;
      await client.registry.refresh(true);
      expect(String(client.registry.error)).toContain(message);
    });

    it("accepts a newer major version with a warning", async () => {
      gateway.version = "20.0.0";
      await client.registry.refresh(true);
      expect(client.registry.error).toBeUndefined();
      expect(client.logs.at(-1)).toContain("tested with version 19");
    });
  });
});
