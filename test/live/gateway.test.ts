/**
 * The extension's provider against the real OMP gateway. Run with
 * `OMP_BIN=... npm run test:gateway`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "../support/client.ts";
import { calls, copilotHistory, localHistory, system, text, toolResult, user } from "../support/harness.ts";
import { ANSWER, reasoningProblems, startStack } from "./stack.ts";

describe("the extension with a real gateway", () => {
  let stack: Awaited<ReturnType<typeof startStack>>;

  beforeAll(async () => {
    stack = await startStack();
  }, 60_000);

  afterAll(async () => stack?.stop());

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
        const client = createClient(stack.url, stack.token);
        const model = (await client.models()).find((candidate) => candidate.id === id)!;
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

  it("reads the quotas that OMP got from a provider", async () => {
    const client = createClient(stack.url, stack.token);
    await client.quotas.refresh();
    expect(client.quotas.error).toBeUndefined();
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
