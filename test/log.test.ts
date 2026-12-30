import type { OmpModel } from "../src/chat/models.ts";
import type { MockGateway } from "./support/gateway.ts";
import type { Message, Part } from "./support/harness.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { LanguageModelDataPart, LanguageModelTextPart, LanguageModelToolCallPart } from "vscode";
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

    describe("about thinking that the provider has dropped", () => {
      const dropped = async (inputTransformations?: unknown): Promise<string> => {
        gateway.replies = [{ events: replyEvents([TEXT], { inputTransformations: inputTransformations }) }];
        await client.chat(model, [user("Go")]);
        return /dropped thinking (.*), tool calls/.exec(client.logs.at(-1)!)![1]!;
      };

      it("count OpenAI's list by its reasons", async () => {
        const removed = (reason: string) => ({
          type: "reasoning",
          id: "rs_1",
          action: "removed",
          reason: reason,
        });
        const list = [removed("prefix_mismatch"), removed("model_mismatch"), removed("prefix_mismatch")];
        expect(await dropped(list)).toBe("3 (prefix_mismatch 2, model_mismatch 1)");
        expect(client.levels.at(-1)).toBe("debug");
      });

      it("count Anthropic's list without the thinking that Claude has read nevertheless", async () => {
        const reason = "prefix_binding_mismatch";
        const list = [
          {
            type: "thinking_dropped",
            path: "messages.1.content.0",
            reason: reason,
          },
          {
            type: "thinking_mismatch_allowed",
            path: "messages.3.content.0",
            reason: reason,
          },
        ];
        expect(await dropped(list)).toBe("1 (prefix_binding_mismatch 1)");
      });

      it("show a reason that isn't a text as unknown", async () => {
        const list = [{ type: "reasoning" }, { type: "reasoning", reason: { toString: null } }];
        expect(await dropped(list)).toBe("2 (unknown 2)");
      });

      it("say that none was reported if there is no list, or one without dropped thinking", async () => {
        expect(await dropped()).toBe("none reported");
        expect(await dropped([])).toBe("none reported");
        expect(await dropped([null, "other", { type: "other" }])).toBe("none reported");
        expect(await dropped({ type: "reasoning" })).toBe("none reported");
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

  describe("the status of ChatGPT's tool calls", () => {
    const LOGIN = {
      api: "openai-codex-responses",
      provider: "openai-codex",
      model: "gpt-6.2-sol",
    };

    /**
     * Lets ChatGPT answer with a tool call for each `status`. If they aren't
     * `copied`, OMP's own copy of the items is missing.
     */
    const reply = async (statuses: Array<string | undefined>, extra: object = LOGIN, copied: boolean = true) => {
      const content = statuses.map((_, index) => ({ ...CALL, id: `call_${index}|fc_${index}` }));
      const items = statuses.map((status, index) => ({
        type: "function_call",
        status: status,
        call_id: `call_${index}`,
      }));
      gateway.replies = [
        {
          events: replyEvents([TEXT, ...content], {
            ...extra,
            ...(copied ? { providerPayload: { items: items } } : {}),
          }),
        },
      ];
      await client.chat(model, [user("Go")]);
      return /tool calls (.*), input/.exec(client.logs.findLast((entry) => entry.includes("Reply: "))!)?.[1];
    };

    const warnings = () => client.logs.filter((_, index) => client.levels[index] === "warn");

    it("is only in the debug message if it is the usual one", async () => {
      expect(await reply(["completed", "completed"])).toBe("2 (completed)");
      expect(warnings()).toEqual([]);
    });

    it("is a warning if it is another one or missing, once for each", async () => {
      const warning = (number: number, status: string) =>
        `[chat request#${number}] Unexpected status of tool calls from openai-codex/gpt-6.2-sol: ${status} (expected completed). The model may lose its earlier thinking after such calls.`;
      expect(await reply(["completed", "incomplete", undefined])).toBe("3 (completed, incomplete, none)");
      expect(warnings()).toEqual([warning(1, "incomplete"), warning(1, "none")]);
      expect(await reply([undefined, "incomplete"])).toBe("2 (none, incomplete)");
      expect(warnings()).toHaveLength(2);
    });

    it("is a warning if nobody knows it, because OMP's own copy of the items is missing", async () => {
      expect(await reply(["completed"], LOGIN, false)).toBe("1 (unknown)");
      expect(warnings()).toEqual([expect.stringContaining(": unknown (expected completed).")]);
    });

    it("is a warning too if debug messages are hidden", async () => {
      client.log.logLevel = 3;
      await reply([undefined]);
      expect(warnings()).toHaveLength(1);
    });

    it("is no warning if the reply was cut off, because its tool calls are not run", async () => {
      expect(await reply(["incomplete"], { ...LOGIN, stopReason: "length" })).toBe("0");
      expect(warnings()).toEqual([]);
    });

    it("isn't mentioned without tool calls or for other logins", async () => {
      expect(await reply([])).toBe("0");
      expect(await reply([undefined], { api: "openai-responses", provider: "openai" })).toBe("1");
      expect(warnings()).toEqual([]);
    });
  });

  describe("thinking that can't be restored", () => {
    const NOT_SAVED =
      "no saved thinking found. Possible causes: written by another provider or VS Code itself, ended with an error, text changed, or saved thinking deleted or from an older version.";
    const NO_MATCH =
      "found a saved copy of an equal reply, but the messages before it are different or unknown. Possible causes: the copy belongs to a subagent or to a reply that is no longer in the chat, VS Code has changed or summarized the messages, or an older version saved it.";
    const AMBIGUOUS =
      "found a saved copy of an equal reply, but can't tell which reply it belongs to. Possible cause: the same message got the same answer twice.";
    const lost = (text: string = "SECRET lost text"): Message => assistant(new LanguageModelTextPart(text));

    /**
     * The warnings, each with the number of its request, but without the code of the chat.
     */
    const warnings = () =>
      client.logs.flatMap((entry, index) => {
        const [, request, message] = /^\[chat request#(\d+)\] (.*)$/s.exec(entry) ?? [];
        return client.levels[index] === "warn" ? [`${request}: ${message?.replace(/chat \w{6}, /, "")}`] : [];
      });

    const warning = (request: number, count: string, reasons: string): string =>
      `${request}: Thinking is missing for ${count} earlier replies (${model.gatewayId})\n    ${reasons}`;

    it("is a warning at the usual level, but only once for each reply", async () => {
      client.log.logLevel = 3;
      await ask([TEXT], [user("Go"), lost(), user("Next")]);
      await ask([TEXT], [user("Go"), lost(), user("Next")]);
      expect(warnings()).toEqual([warning(1, "1 of 1", `Reply 1: ${NOT_SAVED}`)]);
      await ask([TEXT], [user("Go"), lost(), user("Next"), lost("Another"), user("Last")]);
      expect(warnings().slice(1)).toEqual([warning(3, "2 of 2", `Replies 1, 2: ${NOT_SAVED}`)]);
      expect(client.logs.join("\n")).not.toContain("SECRET");
    });

    it("names a reply by its place among all earlier ones, also those with thinking", async () => {
      const first = await ask([THINKING, TEXT], [user("Go")]);
      await ask([TEXT], [user("Go"), reopened(first), user("Next"), lost(), user("Last")]);
      expect(line(2, "Earlier")).toContain("from disk 1, missing 1)");
      expect(warnings()).toEqual([warning(2, "1 of 2", `Reply 2: ${NOT_SAVED}`)]);
    });

    it("is a debug message in later requests, and a warning again in another chat", async () => {
      const history = [user("Go"), lost(), user("Next")];
      await ask([TEXT], history);
      await ask([TEXT], history);
      expect(line(2, "Earlier")).toMatch(/missing 1\), fingerprints: missing$/);
      expect(line(2, "Thinking is missing")).toContain(`Reply 1: ${NOT_SAVED}`);
      await ask([TEXT], history, { modelOptions: { _conversationId: "another chat" } });
      expect(warnings()).toEqual([
        warning(1, "1 of 1", `Reply 1: ${NOT_SAVED}`),
        warning(3, "1 of 1", `Reply 1: ${NOT_SAVED}`),
      ]);
      const chats = client.logs.flatMap((entry) => /earlier replies \(chat (\w+)/.exec(entry)?.[1] ?? []);
      expect(chats).toEqual([chats[0], chats[0], expect.not.stringMatching(chats[0]!)]);
      expect(line(1, "Sent to")).toContain(`chat ${chats[0]}`);
    });

    it("is no news if VS Code has left out the beginning of the chat, or the tool calls", async () => {
      const call = assistant(new LanguageModelToolCallPart("call_1", "tool", {}));
      const turn = [user("Go"), call, toolResult("call_1", "Result"), lost(), user("Next")];
      await ask([TEXT], [user("First"), lost("Another"), ...turn]);
      await ask([TEXT], turn);
      await ask([TEXT], [user("Go"), lost(), user("Next")]);
      expect(warnings()).toEqual([warning(1, "3 of 3", `Replies 1, 2, 3: ${NOT_SAVED}`)]);
    });

    it("is a warning again for the next step of the same turn", async () => {
      const step = (id: string): Message[] => [
        assistant(new LanguageModelToolCallPart(id, "tool", {})),
        toolResult(id, "Result"),
      ];
      await ask([TEXT], [user("Go"), ...step("call_1")]);
      await ask([TEXT], [user("Go"), ...step("call_1"), ...step("call_2")]);
      expect(warnings()).toEqual([
        warning(1, "1 of 1", `Reply 1: ${NOT_SAVED}`),
        warning(2, "2 of 2", `Replies 1, 2: ${NOT_SAVED}`),
      ]);
    });

    it("is explained if equal replies were saved", async () => {
      const go = [user("Go")];
      const reply = reopened(await ask([THINKING, TEXT], go));
      await ask([TEXT], [user("Other"), reply, user("Next")]);
      expect(warnings().at(-1)).toBe(warning(2, "1 of 1", `Reply 1: ${NO_MATCH}`));
      await ask([THINKING, TEXT], go);
      await ask([TEXT], [...go, reply, user("Next")]);
      expect(warnings().at(-1)).toBe(warning(4, "1 of 1", `Reply 1: ${AMBIGUOUS}`));
      const summary = user("<conversation-summary>Unknown</conversation-summary>");
      await ask([TEXT], [summary, reply, user("Next")], { ...CHAT, requestInitiator: "GitHub.copilot-chat" });
      expect(warnings().at(-1)).toBe(warning(5, "1 of 1", `Reply 1: ${NO_MATCH}`));
    });

    it("isn't explained by copies that belong to other replies", async () => {
      const go = [user("Go"), lost(TEXT.text), user("Go")];
      const reply = await ask([THINKING, TEXT], go);
      await ask([{ ...TEXT, text: "Another" }], [...go, reopened(reply), user("Next")]);
      expect(line(2, "Earlier")).toContain("from disk 1, missing 1)");
      expect(line(2, "Thinking is missing")).toContain(`Reply 1: ${NOT_SAVED}`);
      await ask([TEXT], [...go, localHistory(reply, false), user("Next")]);
      expect(line(3, "Earlier")).toContain("from VS Code 1, from disk 0, missing 1)");
      expect(line(3, "Thinking is missing")).toContain(`Reply 1: ${NOT_SAVED}`);
    });

    it("doesn't concern the tool calls with which Copilot reads what is done in the background", async () => {
      const ID = "64152b01-5791-4a40-ba7a-22f5e32b247f";
      const NOTIFICATION = '<system_notification>\nAgent "SECRET" has finished.\n</system_notification>';
      const copilot = { ...CHAT, requestInitiator: "core" };
      const call = (name: string, id: string = ID) => new LanguageModelToolCallPart(id, name, {});
      const read = (before: string, ...parts: Part[]): Message[] => [
        user(before),
        assistant(...parts),
        toolResult(ID, "Ten"),
      ];
      const first = copilotHistory(await ask([THINKING, TEXT], [user("Go")], copilot));
      const start = [user("Go"), first];
      await ask([TEXT], [...start, ...read(NOTIFICATION, call("read_agent"))], copilot);
      expect(line(2, "Earlier")).toContain(
        `missing 1, 1 of them by Copilot itself), fingerprints: ${fingerprint(1)} missing`,
      );
      expect(warnings()).toEqual([]);
      // Another reply in the same request is still reported, with its own place.
      const others = ["read_bash", "read_powershell"].flatMap((name) => read(NOTIFICATION, call(name)));
      await ask([TEXT], [...start, ...others, lost(), user("Next")], copilot);
      expect(line(3, "Earlier")).toContain("missing 3, 2 of them by Copilot itself)");
      expect(warnings()).toEqual([warning(3, "1 of 4", `Reply 4: ${NOT_SAVED}`)]);

      // Without one of the signs, a model can have written it.
      const typed = `<current_datetime>1</current_datetime>\n\nWhat is ${NOTIFICATION}`;

      for (const history of [
        read(NOTIFICATION, call("read_agent", `call_${ID}`)),
        read(NOTIFICATION, call("read_agent", `${ID}_1`)),
        read(NOTIFICATION, call("read_file")),
        read(NOTIFICATION, call("read_agent"), new LanguageModelTextPart("I look")),
        read(typed, call("read_agent")),
        read(`${NOTIFICATION}\n\nWhat is this?`, call("read_agent")),
      ]) {
        await ask([TEXT], [...start, ...history], copilot);
      }

      // Only the Copilot harness adds such calls.
      await ask([TEXT], [...start, ...read(NOTIFICATION, call("read_agent"))], {
        ...CHAT,
        requestInitiator: "GitHub.copilot-chat",
      });
      await ask([TEXT], [...start, ...read(NOTIFICATION, call("read_bash"))]);

      expect(warnings().slice(1)).toEqual(
        [4, 5, 6, 7, 8, 9, 10, 11].map((request) => warning(request, "1 of 2", `Reply 2: ${NOT_SAVED}`)),
      );
      expect(client.logs.join("\n")).not.toContain("SECRET");
    });

    it("concerns a tool call after Copilot's notification if a saved copy proves that a model wrote it", async () => {
      const ID = "64152b01-5791-4a40-ba7a-22f5e32b247f";
      const copilot = { ...CHAT, requestInitiator: "core" };
      const notification = user("<system_notification>Done</system_notification>");
      const reply = reopened(
        await ask([THINKING, { ...CALL, id: ID, name: "read_agent" }], [user("Go"), notification], copilot),
      );
      const again = [notification, reply, toolResult(ID, "Ten")];
      await ask([TEXT], [user("Go"), ...again], copilot);
      expect(line(2, "Earlier")).toContain("from disk 1, missing 0)");
      await ask([THINKING, { ...CALL, id: ID, name: "read_agent" }], [user("Go"), notification], copilot);
      await ask([TEXT], [user("Go"), ...again], copilot);
      expect(warnings()).toEqual([warning(4, "1 of 1", `Reply 1: ${AMBIGUOUS}`)]);
    });

    it("is not mentioned if nothing was looked up, or nothing is missing", async () => {
      const marker = LanguageModelDataPart.text("other\\state", "stateful_marker");
      await ask([TEXT], [user("Go"), assistant(marker, new LanguageModelTextPart("Hi")), user("Next")]);
      expect(line(1, "Earlier")).toContain("missing 1, 1 of them from another provider)");
      await ask([TEXT], [user("Go"), lost(), user("Next")], {});
      expect(line(2, "Earlier")).toContain("missing 1, can't be looked up without a chat id)");
      const parts = await ask([THINKING, TEXT], [user("Go")]);

      for (const reply of [localHistory(parts, false), copilotHistory(parts), reopened(parts)]) {
        await ask([TEXT], [user("Go"), reply, user("Next")]);
      }

      // Even without the saved copies, these have what VS Code has returned.
      await client.store.clear();
      await ask([TEXT], [user("Go"), copilotHistory(parts), user("Next")]);
      await ask([TEXT], [user("Go"), localHistory(parts, false), user("Next")], {});
      expect(client.logs.filter((entry) => entry.includes("missing 0)"))).toHaveLength(5);
      expect(client.logs.join("\n")).not.toContain("Thinking is missing");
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
