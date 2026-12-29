import type { OmpModel } from "../src/chat/models.ts";
import type { MockGateway } from "./support/gateway.ts";
import type { Message, Part } from "./support/harness.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { LanguageModelDataPart } from "vscode";
import { GatewayUnreachableError } from "../src/gateway/errors.ts";
import { describeError } from "../src/log.ts";
import { createClient } from "./support/client.ts";
import { replyEvents, startGateway, TOKEN } from "./support/gateway.ts";
import { assistant, calls, copilotHistory, localHistory, text, toolResult, user } from "./support/harness.ts";
// The stable types have no thinking part yet.
import { LanguageModelThinkingPart, settings } from "./support/vscode.ts";

describe("the log", () => {
  let gateway: MockGateway;
  let client: ReturnType<typeof createClient>;
  let model: OmpModel;
  let storage: string;

  beforeEach(async () => {
    gateway = await startGateway();
    storage = await mkdtemp(join(tmpdir(), "omp-log-"));
    client = createClient(gateway.url, TOKEN, storage);
    client.log.logLevel = 2;
    model = (await client.models())[0]!;
  });

  afterEach(async () => {
    settings.clear();
    client.dispose();
    await gateway.stop();
    await rm(storage, { recursive: true, force: true });
  });

  const THINKING = {
    type: "thinking",
    thinking: "SECRET thought",
    thinkingSignature: "SECRET signature",
  };
  const TEXT = { type: "text", text: "SECRET text" };
  const CALL = {
    type: "toolCall",
    id: "call_1",
    name: "SECRET_tool",
    arguments: { path: "SECRET path" },
  };
  const CHAT = { modelOptions: { _conversationId: "SECRET chat" } };

  /**
   * The first message of a request that contains the text.
   */
  const line = (request: number, text: string): string =>
    client.logs.find((entry) => entry.startsWith(`[chat request#${request}] ${text}`)) ?? "";

  const fingerprint = (request: number): string => /fingerprint (\w+)/.exec(line(request, "Reply"))![1]!;

  const ask = async (content: Array<Record<string, unknown>>, history: Message[], options: object = CHAT) => {
    gateway.replies = [{ events: replyEvents(content, { credentialId: 7 }) }];
    return client.chat(model, history, options);
  };

  /**
   * The Copilot harness after it has reopened a chat.
   */
  const reopened = (parts: readonly Part[]): Message => {
    const message = copilotHistory(parts);
    return {
      ...message,
      content: message.content.filter((part) => !(part instanceof LanguageModelThinkingPart)),
    };
  };

  describe("the debug messages of a chat", () => {
    const harnesses: Record<string, [(parts: readonly Part[]) => Message, string]> = {
      "Local": [(parts) => localHistory(parts, false), "from VS Code 1, from disk 0, missing 0"],
      "Copilot": [copilotHistory, "from VS Code 1, from disk 0, missing 0"],
      "reopened Copilot": [reopened, "from VS Code 0, from disk 1, missing 0"],
    };

    const replies: Record<string, Array<Record<string, unknown>>> = {
      Claude: [THINKING, { type: "redactedThinking", data: "x" }, TEXT, { ...THINKING, thinkingSignature: "2" }, CALL],
      OpenAI: [THINKING, { ...TEXT, textSignature: "msg_1" }, CALL],
      Gemini: [THINKING, { ...CALL, thoughtSignature: "g" }],
    };

    for (const [harness, [toHistory, origin]] of Object.entries(harnesses)) {
      for (const [name, content] of Object.entries(replies)) {
        it(`show that thinking of ${name} returns in a ${harness} chat, without its text`, async () => {
          const first = await ask(content, [user("SECRET question")]);
          const results = calls(first).map((call) => toolResult(call.callId, "SECRET result"));
          await ask([TEXT], [user("SECRET question"), toHistory(first), ...results]);
          expect(gateway.requests.at(-1)!.body.context.messages[1].content).toEqual(content);
          expect(line(1, "Reply")).toContain("account 7");
          expect(line(2, "Earlier")).toContain(`1 (${origin}), fingerprints: ${fingerprint(1)}`);
          expect(client.logs.join("\n")).not.toMatch(new RegExp(`SECRET|${TOKEN}`));
        });
      }
    }

    it("show a changed signature", async () => {
      await ask([THINKING, TEXT], [user("Go")]);
      await ask([{ ...THINKING, thinkingSignature: "other" }, TEXT], [user("Go")]);
      expect(fingerprint(1)).not.toBe(fingerprint(2));
    });

    it("show thinking that is missing or not certain", async () => {
      const reply = reopened(await ask([THINKING, TEXT], [user("Go")]));
      await ask([TEXT], [user("Go"), reply, user("Go")], { modelOptions: { _conversationId: "another chat" } });
      expect(line(2, "Earlier")).toMatch(/missing 1\), fingerprints: missing$/);
      await ask([THINKING, TEXT], [user("Go")]);
      await ask([TEXT], [user("Go"), reply, user("Go")]);
      expect(line(4, "Earlier")).toContain("missing 1, no certain match on disk for 1)");
    });

    it("say when the first answer arrives, once and not for OMP's own start event", async () => {
      await ask([THINKING, TEXT], [user("Go")]);
      const answers = client.logs.filter((entry) => entry.includes("First answer"));
      expect(answers).toEqual([expect.stringMatching(/^\[chat request#1\] First answer after [\d.]+ s$/)]);
      gateway.replies = [{ events: replyEvents([TEXT]).slice(0, 1), drop: true }];
      await expect(client.chat(model, [user("Go")])).rejects.toThrow("before the reply was complete");
      expect(line(2, "First answer")).toBe("");
    });

    describe("about a reply that was stopped", () => {
      const stop = async (options: object): Promise<Part[]> => {
        gateway.replies = [
          {
            events: replyEvents([THINKING, TEXT]).slice(0, -2),
            hang: true,
          },
        ];
        let cancel = (): void => {};
        const token = {
          isCancellationRequested: false,
          onCancellationRequested: (listener: () => void) => ((cancel = listener), { dispose() {} }),
        };
        const parts: Part[] = [];
        const chat = client.provider.provideLanguageModelChatResponse(
          model,
          [user("Go")],
          { toolMode: 1, ...options } as never,
          { report: (part) => void parts.push(part as Part) },
          token as never,
        );
        await expect.poll(() => text(parts)).toBe(TEXT.text);
        token.isCancellationRequested = true;
        cancel();
        await chat;
        return parts;
      };

      it("show whether its thinking returns", async () => {
        const parts = await stop(CHAT);
        await ask([TEXT], [user("Go"), reopened(parts), user("Next")]);
        const shown = /fingerprint (\w+)$/.exec(line(1, "Cancelled"))![1]!;
        expect(shown).not.toBe("none");
        expect(line(2, "Earlier")).toContain(`from disk 1, missing 0), fingerprints: ${shown}`);
      });

      it("show no fingerprint if nothing was saved", async () => {
        await stop({});
        expect(line(1, "Cancelled")).toMatch(/ s$/);
      });
    });

    it("say when a request was cancelled", async () => {
      gateway.replies = [{ hang: true }];
      let cancel = (): void => {};
      const token = {
        isCancellationRequested: false,
        onCancellationRequested: (listener: () => void) => ((cancel = listener), { dispose() {} }),
      };
      const chat = client.chat(model, [user("Go")], CHAT, token);
      await expect.poll(() => gateway.requests.at(-1)?.path).toBe("/v1/pi/stream");
      token.isCancellationRequested = true;
      cancel();
      await chat;
      expect(client.logs.at(-1)).toMatch(/^\[chat request#1\] Cancelled after/);
    });

    it("are not written at the usual level", async () => {
      client.log.logLevel = 3;
      const before = client.logs.length;
      await ask([THINKING, TEXT], [user("Go")]);
      expect(client.logs).toHaveLength(before);
    });
  });

  describe("models that are missing", () => {
    const warnings = () => client.logs.filter((_, index) => client.levels[index] === "warn");

    it("are named if the settings use one as utility model, once until that changes", async () => {
      const warning = expect.stringMatching(/^\[extension\] .* settings: anthropic\/gone$/);
      settings.set("chat.utilityModel", "omp-chat-provider/anthropic/gone");
      settings.set("chat.utilitySmallModel", "omp-chat-provider/anthropic/claude-test:utility-low");
      await client.models();
      await client.models();
      expect(warnings()).toEqual([warning]);
      settings.set("chat.utilityModel", "copilot/other");
      await client.models();
      settings.set("chat.utilityModel", "omp-chat-provider/anthropic/gone");
      await client.models();
      expect(warnings()).toEqual([warning, warning]);
    });

    it("are named if the gateway describes them wrongly, but not all of them", async () => {
      gateway.models = Array.from({ length: 7 }, (_, index) => ({ provider: "p", id: `m${index}`, name: "M" }));
      await client.connection.reconnect();
      expect(warnings()[0]).toMatch(/Missing or invalid: p\/m0 \(api, input\), .*p\/m4 \(api, input\) and 2 more\.$/);
    });
  });

  describe("attempts to connect", () => {
    it("are numbered until one works, which is only news once", async () => {
      const last = () => [client.levels.at(-1), client.logs.at(-1)];
      const refresh = () => client.connection.reconnect();
      const connected = expect.stringMatching(/^\[connection\] Connected/);
      const failure = (start: string) => [
        "error",
        expect.stringContaining(`[connection] ${start}: The OMP gateway at`),
      ];
      await client.quotas.refresh();
      client.logs.length = 0;
      await refresh();
      expect(client.logs).toContainEqual(connected);
      expect(client.levels.at(-1)).toBe("debug");

      client.endpoint.token = undefined;
      await refresh();
      expect(last()).toEqual(failure("Attempt 1 failed, next in 10 s"));
      await refresh();
      expect(last()).toEqual(failure("Attempt 2 failed, next in 10 s"));

      client.log.logLevel = 3;
      client.endpoint.token = TOKEN;
      await refresh();
      expect(last()).toEqual(["info", connected]);
      client.endpoint.token = undefined;
      await refresh();
      expect(last()).toEqual(failure("Attempt 1 failed, next in 10 s"));
    });

    it("wait longer only after automatic ones, not after failed chats or when the user tries", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => void vi.useRealTimers());
      client.endpoint.token = undefined;

      for (let attempt = 1; attempt <= 3; attempt++) {
        await expect(client.chat(model, [user("Go")])).rejects.toThrow("needs a token");
        // Waits for the attempt that the failed chat has started.
        await client.connection.refresh();
        expect(client.logs.at(-1)).toContain(`Attempt ${attempt} failed, next in 10 s`);
      }

      vi.advanceTimersByTime(10_000);
      await client.connection.refresh();
      expect(client.logs.at(-1)).toContain("Attempt 4 failed, next in 20 s");
      await client.connection.reconnect();
      expect(client.logs.at(-1)).toContain("Attempt 5 failed, next in 20 s");

      // Once it has worked, the next failure starts anew.
      client.endpoint.token = TOKEN;
      await client.connection.reconnect();
      client.endpoint.token = undefined;
      await client.connection.reconnect();
      expect(client.logs.at(-1)).toContain("Attempt 1 failed, next in 10 s");
    });

    it("end with the extension, even if a chat fails afterwards", async () => {
      client.dispose();
      client.logs.length = 0;
      await client.connection.reportFailure(new GatewayUnreachableError(gateway.url, new Error("refused")));
      expect(client.logs).toEqual([]);
    });
  });

  describe("errors in the log", () => {
    it("name the model, the request and the HTTP status", async () => {
      gateway.replies = [{ status: 429, body: '{"error":{"message":"Slow down."}}' }];
      await expect(client.chat(model, [user("Go")])).rejects.toThrow("Slow down.");
      expect(client.logs.at(-1)).toMatch(
        /^\[chat request#1\] Failed after [\d.]+ s, anthropic\/claude-test: Slow down\. \(HTTP 429\)$/,
      );
    });

    it("include a chat that arrives without its earlier messages", async () => {
      const marker = LanguageModelDataPart.text("x\\y", "stateful_marker");
      await expect(client.chat(model, [assistant(marker), user("Go")])).rejects.toThrow("earlier messages");
      expect(client.logs.at(-1)).toMatch(/earlier messages.*Start a new chat\.$/);
    });

    it("don't contain the user's folders", async () => {
      const file = join(storage, "file");
      await writeFile(file, "");
      const broken = createClient(gateway.url, TOKEN, file);
      gateway.replies = [{ events: replyEvents([TEXT]) }];
      await broken.chat(model, [user("Go")], CHAT);
      broken.dispose();
      expect(broken.logs.at(-1)).toMatch(/^\[chat\] Could not save the reasoning of a reply: \w+ \(mkdir\)$/);
      const error = new TypeError("Broken");
      error.stack = [
        "TypeError: Broken",
        "    at Writer.handle (C:\\Users\\Jane Doe\\.vscode\\extensions\\omp\\dist\\extension.cjs:12:3)",
        "    at async file:///home/jane/omp/dist/extension.cjs:4:5",
      ].join("\n");
      expect(describeError(error)).toBe("Broken\n    at Writer.handle (extension.cjs:12:3)\n    at extension.cjs:4:5");
    });
  });
});
