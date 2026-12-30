/**
 * The extension's provider against the real OMP gateway. Run with
 * `OMP_BIN=... npm run test:gateway`.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LanguageModelDataPart } from "vscode";
import { markerState, thinkingState } from "../../src/chat/replay.ts";
import { createClient } from "../support/client.ts";
import { calls, copilotHistory, localHistory, system, text, toolResult, user } from "../support/harness.ts";
import {
  ANSWER,
  CUT_OFF_REQUEST,
  DROPPED_THINKING_REQUEST,
  PARALLEL_INPUTS,
  reasoningProblems,
  replyProblems,
  startStack,
} from "./stack.ts";

describe("the extension with a real gateway", () => {
  let stack: Awaited<ReturnType<typeof startStack>>;

  beforeAll(async () => {
    stack = await startStack();
  }, 60_000);

  afterAll(async () => stack?.stop());

  /**
   * Connects to the gateway and picks a model.
   */
  const connect = async (id: string, storage?: string) => {
    const client = createClient(stack.url, stack.token, storage);
    const model = (await client.models()).find((candidate) => candidate.id === id)!;
    return { client: client, model: model };
  };

  const TOOLS = [
    {
      name: "get_weather",
      description: "Weather",
      inputSchema: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    },
  ];

  for (const [harness, toHistory] of Object.entries({ Local: localHistory, Copilot: copilotHistory })) {
    for (const id of ["anthropic/claude-opus-5-6", "anthropic/claude-sonnet-4-5"]) {
      it(`keeps ${id} reasoning over a tool chat in the ${harness} harness`, async () => {
        const { client, model } = await connect(id);
        const before = stack.requests.length;
        const messages = [system("Be helpful"), user(`Weather, ${harness} ${id}`)];

        for (const question of ["And tomorrow?", undefined]) {
          while (true) {
            const parts = await client.chat(model, messages, { tools: TOOLS });
            messages.push(toHistory(parts), ...calls(parts).map((call) => toolResult(call.callId, "Sunny")));

            if (calls(parts).length === 0) {
              expect(text(parts)).toBe(ANSWER);
              break;
            }
          }

          if (question !== undefined) {
            messages.push(user(question));
          }
        }

        const requests = stack.requests.slice(before);
        expect(requests).toHaveLength(6);
        expect(requests.at(-1)!.messages.filter((message) => message.role === "assistant")).toHaveLength(5);
        expect(reasoningProblems(requests)).toEqual([]);
        client.dispose();
      });
    }
  }

  for (const [harness, toHistory] of Object.entries({ Local: localHistory, Copilot: copilotHistory })) {
    it(`returns the replies of an OpenAI model unchanged in the ${harness} harness`, async () => {
      const storage = await mkdtemp(join(tmpdir(), "omp-replies-"));
      const { client, model } = await connect("stencil/openai/gpt-6.1-terra", storage);
      const before = stack.openAiRequests.length;
      const messages = [system("Be helpful"), user(`Weather, ${harness}`)];
      const options = {
        tools: TOOLS,
        ...(harness === "Copilot" ? { modelOptions: { _conversationId: "chat" } } : {}),
      };

      for (let request = 0; request < 6; request++) {
        const parts = await client.chat(model, messages, options);
        messages.push(toHistory(parts), ...calls(parts).map((call) => toolResult(call.callId, "Sunny")));

        if (calls(parts).length === 0) {
          messages.push(user("And tomorrow?"));
        }
      }

      const requests = stack.openAiRequests.slice(before);
      expect(requests.at(-1)!.input.filter((item) => item.role === "assistant")).toHaveLength(5);
      expect(replyProblems(requests)).toEqual([]);
      client.dispose();
      await rm(storage, { recursive: true, force: true });
    });
  }

  it("gives each chat in the Local harness its own name at the provider", async () => {
    const { client, model } = await connect("stencil/openai/gpt-6.1-terra");
    const before = stack.openAiRequests.length;

    for (let chat = 0; chat < 2; chat++) {
      const messages = [system("Be helpful"), user("The same question")];

      for (let request = 0; request < 3; request++) {
        messages.push(localHistory(await client.chat(model, messages)), user("And tomorrow?"));
      }
    }

    const names = stack.openAiRequests.slice(before).map((request) => request.prompt_cache_key);
    expect(names[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(names).toEqual([0, 0, 0, 3, 3, 3].map((index) => names[index]));
    expect(names[0]).not.toBe(names[3]);
    client.dispose();
  });

  it("passes on parallel tool calls with their whole input", async () => {
    const { client, model } = await connect("stencil/deepseek/deepseek-v4.1-flash");
    const parts = await client.chat(model, [user("Weather?")], { tools: TOOLS });
    expect(calls(parts).map((call) => call.input)).toEqual(PARALLEL_INPUTS);
    // These calls have no signatures, so any other field is one that OMP left there.
    const blocks = parts.flatMap((part) => markerState(part)?.entries.map((entry) => entry.block) ?? []);
    expect(blocks).toEqual(calls(parts).map((call) => ({ type: "toolCall", id: call.callId })));
    expect(parts.flatMap((part) => thinkingState(part) ?? [])).toEqual([]);
    client.dispose();
  });

  it("runs no tool call that was cut off at the output limit", async () => {
    const { client, model } = await connect("anthropic/claude-opus-5-6");
    const parts = await client.chat(model, [user(CUT_OFF_REQUEST)], { tools: TOOLS });
    expect(calls(parts)).toEqual([]);
    expect(text(parts)).toContain("in the middle of a tool call");
    client.dispose();
  });

  it.each([
    ["anthropic/claude-opus-5-6", "prefix_binding_mismatch"],
    ["stencil/openai/gpt-6.1-terra", "model_mismatch"],
  ])("logs how much thinking %s reports as dropped", async (id, reason) => {
    const { client, model } = await connect(id);
    client.log.logLevel = 2;
    await client.chat(model, [user("Hello")]);
    await client.chat(model, [user(DROPPED_THINKING_REQUEST)]);
    const replies = client.logs.filter((entry) => entry.includes("] Reply: "));
    expect(replies.map((entry) => /dropped thinking (.*), tool calls/.exec(entry)?.[1])).toEqual([
      "none reported",
      `1 (${reason} 1)`,
    ]);
    client.dispose();
  });

  it("answers although an attached image has a format that OMP refuses", async () => {
    const { client, model } = await connect("anthropic/claude-opus-5-6");
    const bmp = new LanguageModelDataPart(Buffer.from("BM"), "image/bmp");
    const svg = new LanguageModelDataPart(Buffer.from("<svg/>"), "image/svg+xml");
    const parts = await client.chat(model, [user("Look", bmp, svg)]);
    expect(text(parts)).not.toBe("");
    expect(JSON.stringify(stack.requests.at(-1)!.messages)).toContain("<svg/>");
    client.dispose();
  });

  it("reads the quotas that OMP got from a provider", async () => {
    const client = createClient(stack.url, stack.token);
    await client.quotas.refresh();
    expect(client.quotas.state).toBe("current");
    expect(client.quotas.accounts.toSorted((a, b) => a.provider.localeCompare(b.provider))).toMatchObject([
      {
        provider: "kimi-code",
        limits: [
          {
            label: "Weekly limit",
            usedFraction: 0.62,
            resetsAt: expect.any(Number),
          },
          {
            label: "5h limit",
            usedFraction: 0.97,
            resetsAt: expect.any(Number),
          },
        ],
        savedResets: undefined,
      },
      {
        provider: "stencil",
        limits: [{ usedFraction: 1 }, { usedFraction: 0.41 }],
        savedResets: {
          count: 2,
          usable: 1,
          expiries: [expect.any(Number), expect.any(Number)],
        },
      },
    ]);
    client.dispose();
  });
});
