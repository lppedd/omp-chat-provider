import type { OmpModel } from "../src/chat/models.ts";
import type { MockGateway } from "./support/gateway.ts";
import type { Message } from "./support/harness.ts";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  LanguageModelDataPart,
  LanguageModelTextPart,
  LanguageModelToolCallPart,
  LanguageModelToolResultPart,
} from "vscode";
import { markerState, thinkingState } from "../src/chat/replay.ts";
import { digest } from "../src/chat/replyStore.ts";
import { GatewayClient } from "../src/gateway/client.ts";
import { createClient } from "./support/client.ts";
import { listen, MODEL, replyEvents, startGateway, textReply, TOKEN } from "./support/gateway.ts";
import {
  assistant,
  calls,
  copilotHistory,
  localHistory,
  shownThinking,
  system,
  text,
  toolResult,
  user,
} from "./support/harness.ts";
import { QUOTES } from "./support/quotes.ts";
// The stable types have no thinking part yet.
import {
  LanguageModelThinkingPart,
  LanguageModelError as MockLanguageModelError,
  settings,
  workspaceSettings,
} from "./support/vscode.ts";

describe("the chat provider", () => {
  let gateway: MockGateway;
  let client: ReturnType<typeof createClient>;
  let model: OmpModel;
  let storage: string;

  beforeEach(async () => {
    gateway = await startGateway();
    storage = await mkdtemp(join(tmpdir(), "omp-replies-"));
    client = createClient(gateway.url, TOKEN, storage);
    model = (await client.models())[0]!;
  });

  afterEach(async () => {
    settings.clear();
    workspaceSettings.clear();
    client.dispose();
    await gateway.stop();
    await rm(storage, { recursive: true, force: true });
  });

  const sent = () =>
    gateway.requests.filter((request) => request.path === "/v1/pi/stream").map((request) => request.body);

  /**
   * A token for a request that the user stops after a moment.
   */
  const stopSoon = () => {
    const token = {
      isCancellationRequested: false,
      onCancellationRequested: (listener: () => void) => {
        setTimeout(() => {
          token.isCancellationRequested = true;
          listener();
        }, 100);

        return { dispose() {} };
      },
    };

    return token;
  };

  const TOOL = {
    name: "read",
    description: "Reads",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  };

  const THINKING = {
    type: "thinking",
    thinking: "Look first. ",
    thinkingSignature: "sig-1",
  };

  const REDACTED = { type: "redactedThinking", data: "secret" };

  const CALL = {
    type: "toolCall",
    id: "call_1|fc_1",
    name: "read",
    arguments: { path: 'a "quoted"\n' },
  };

  /**
   * Replies with every kind of reasoning state, as OMP sends them.
   */
  const rounds: Record<string, Array<Record<string, unknown>>> = {
    "signed and redacted thinking": [THINKING, REDACTED, { type: "text", text: "Reading." }, CALL],
    "thinking between texts": [
      THINKING,
      { type: "text", text: "One. " },
      {
        ...THINKING,
        thinking: "More",
        thinkingSignature: "sig-2",
      },
      { type: "text", text: "Two." },
      CALL,
    ],
    "unsigned thinking": [{ type: "thinking", thinking: "raw", summary: false }, CALL],
    "signature on the tool call": [
      { ...CALL, thoughtSignature: "gemini-sig" },
      { ...CALL, id: "call_2" },
    ],
    "redacted thinking only": [REDACTED, CALL],
  };

  describe("reasoning replay", () => {
    const history = { Local: localHistory, Copilot: copilotHistory };
    const initiators: Record<string, string> = { Local: "github.copilot-chat", Copilot: "core" };

    for (const [harness, toHistory] of Object.entries(history)) {
      for (const [name, content] of Object.entries(rounds)) {
        it(`returns ${name} unchanged in the ${harness} harness`, async () => {
          const requestControls = {
            messageIndex: 1,
            tools: { declared: ["read"], deferred: [], active: ["read"] },
          };
          const responsesToolControls = {
            messageIndex: 1,
            declared: ["read"],
            added: [],
          };
          gateway.replies = [
            {
              events: replyEvents(content, {
                requestControls: requestControls,
                responsesToolControls: responsesToolControls,
                credentialId: 7,
                providerPayload: { items: ["large"] },
              }),
            },
            textReply("Done"),
          ];
          const options = { tools: [TOOL], requestInitiator: initiators[harness] };
          const first = await client.chat(model, [system("Be brief"), user("Go")], options);
          expect(text(first)).toBe(content.map((block) => (block["type"] === "text" ? block["text"] : "")).join(""));
          await client.chat(
            model,
            [
              system("Be brief"),
              user("Go"),
              toHistory(first),
              ...calls(first).map((call) => toolResult(call.callId, "contents")),
            ],
            options,
          );
          const replayed = sent()[1].context.messages[1];
          expect(replayed).toMatchObject({
            role: "assistant",
            api: MODEL.api,
            provider: MODEL.provider,
            model: MODEL.id,
            stopReason: "toolUse",
            credentialId: 7,
            requestControls: requestControls,
            responsesToolControls: responsesToolControls,
          });
          expect(replayed.content).toEqual(content);
          expect(replayed).not.toHaveProperty("providerPayload");
          expect(sent()[1].context.messages[2]).toMatchObject({
            role: "toolResult",
            toolCallId: CALL.id,
            toolName: "read",
            content: [{ type: "text", text: "contents" }],
          });
        });
      }
    }

    it.each([
      ["a blank line in the Local harness, but only after other thinking", "github.copilot-chat", "\n\n"],
      ["an empty list in the Copilot harness", "core", []],
      ["an empty part for other extensions", "someone.else", ""],
    ])("ends a block of thinking with %s", async (_name, initiator, end) => {
      const signed = { ...CALL, thoughtSignature: "gemini-sig" };
      const content = [
        ...[REDACTED, THINKING, REDACTED, THINKING, { type: "text", text: "Reading." }],
        ...[REDACTED, THINKING, signed, { ...signed, id: "call_2" }],
      ];
      gateway.replies = [{ events: replyEvents(content) }];
      const parts = await client.chat(model, [user("Go")], { tools: [TOOL], requestInitiator: initiator });
      const ends = parts.flatMap((part) =>
        part instanceof LanguageModelThinkingPart && thinkingState(part) !== undefined ? [part.value] : [],
      );
      // In the Copilot harness, a state right after thinking replaces the one before it.
      // In the others, each block except the text has one, and the start of the tool call has
      // ended the thinking.
      expect(ends).toEqual(Array.isArray(end) ? [end, end, end, end, end, end] : ["", end, end, end, "", end, "", ""]);
    });

    it("joins what follows thinking with it in the Copilot harness, which otherwise loses the time", async () => {
      const calls = ["call_1", "call_2"].map((id) => ({ ...CALL, id: id, thoughtSignature: `signature of ${id}` }));
      const content = [THINKING, REDACTED, ...calls];
      gateway.replies = [{ events: replyEvents(content) }, textReply("Next")];
      const parts = await client.chat(model, [user("Go")], { tools: [TOOL], requestInitiator: "core" });
      const reply = copilotHistory(parts);
      const thinking = reply.content.filter((part) => part instanceof LanguageModelThinkingPart);
      expect(reply.content.map((part) => thinking.indexOf(part as LanguageModelThinkingPart))).toEqual([0, -1, 1, -1]);
      expect(thinking.map((part) => String(part.value))).toEqual([THINKING.thinking, ""]);
      await client.chat(model, [user("Go"), reply, ...calls.map((call) => toolResult(call.id, "x"))]);
      expect(sent()[1].context.messages[1].content).toEqual(content);
    });

    it.each(["finished", "failed", "stopped"])(
      "sends the states of hidden blocks in a row only once in the Copilot harness, also for a %s reply",
      async (ending) => {
        const hidden = ["1", "2", "3"].map((signature) => ({
          type: "thinking",
          thinking: "",
          thinkingSignature: signature,
        }));
        const content = [THINKING, ...hidden];
        const events = replyEvents(content).slice(0, -1);
        gateway.replies = [
          {
            finished: { events: replyEvents([...content, { type: "text", text: "Done." }]) },
            failed: {
              events: [
                ...events,
                {
                  type: "error",
                  reason: "error",
                  error: { errorMessage: "Overloaded" },
                },
              ],
            },
            stopped: { events: events, hang: true },
          }[ending]!,
        ];
        const parts: Parameters<typeof client.chat>[4] = [];
        const token = ending === "stopped" ? stopSoon() : undefined;
        const reply = client.chat(model, [user("Go")], { requestInitiator: "core" }, token, parts);
        await (ending === "failed" ? expect(reply).rejects.toThrow("Overloaded") : reply);
        const states = parts.flatMap((part) => thinkingState(part) ?? []);
        expect(states.map((state) => state.entries.map((entry) => entry.block))).toEqual([content]);
      },
    );

    it("keeps all joined states in the Copilot harness if the first block changes after an image", async () => {
      const changed = { ...THINKING, thinkingSignature: "new signature" };
      const image = { type: "image", data: "cG5n", mimeType: "image/png" };
      const answer = { type: "text", text: "Done." };
      const { message } = replyEvents([changed, REDACTED, image, answer]).at(-1) as any;
      const early = replyEvents([THINKING, REDACTED]).slice(0, -1);
      const late = [
        {
          type: "image_end",
          contentIndex: 2,
          partial: { ...message, content: [THINKING, REDACTED, image] },
        },
        { type: "thinking_end", contentIndex: 0, partial: message },
        { type: "done", message: message },
      ];
      gateway.replies = [{ events: [...early, ...late] }, textReply("Next")];
      const parts = await client.chat(model, [user("Go")], { requestInitiator: "core" });
      await client.chat(model, [user("Go"), copilotHistory(parts), user("Next")]);
      expect(sent()[1].context.messages[1].content).toEqual([changed, REDACTED, answer]);
    });

    it.each([
      ["ends the thinking in the Local harness", "Local", ["Look f", "irst. ", "\n\n", ""]],
      ["sends nothing else in the Copilot harness", "Copilot", ["Look f", "irst. ", []]],
    ])("%s as soon as a tool call starts", async (_name, harness, expected) => {
      // The second call has no thinking right before it, so nothing more is sent for it.
      const events = replyEvents([THINKING, CALL, { ...CALL, id: "call_2" }]);
      const start = events.findLastIndex((event) => (event as { type: string }).type === "toolcall_start");
      gateway.replies = [{ events: events.slice(0, start + 1), hang: true }];
      const options = { tools: [TOOL], requestInitiator: initiators[harness] };
      const parts = await client.chat(model, [user("Go")], options, stopSoon());
      expect(parts.map((part) => (part as LanguageModelThinkingPart).value)).toEqual(expected);
    });

    for (const [harness, toHistory] of Object.entries(history)) {
      it(`shows no line breaks as thinking after the answer, but sends them back, in the ${harness} harness`, async () => {
        const answer = { type: "text", text: "Reading." };

        for (const start of ["Look first.", "\n"]) {
          const thinking = { ...THINKING, thinking: `${start}\n\n` };
          const events: any[] = replyEvents([{ type: "thinking", thinking: start }, answer]);
          const partial = { ...events.at(-1).message, content: [thinking, answer] };
          const late = [
            {
              type: "thinking_delta",
              contentIndex: 0,
              delta: "\n\n",
              partial: partial,
            },
            { type: "thinking_end", contentIndex: 0, partial: partial },
            { type: "done", message: partial },
          ];
          // The end of the thinking comes only after that of the answer.
          const early = events.slice(0, -1).filter((event) => event.type !== "thinking_end");
          gateway.replies = [{ events: [...early, ...late] }, textReply("Next")];
          const options = { requestInitiator: initiators[harness] };
          const parts = await client.chat(model, [user("Go")], options);
          const values = parts.map((part) => (part instanceof LanguageModelThinkingPart ? String(part.value) : ""));
          // VS Code would show each of these as an empty group.
          const alone = values.filter((value, index) => /^\s+$/.test(value) && !values[index - 1]);
          expect(alone).toEqual([]);
          await client.chat(model, [user("Go"), toHistory(parts), user("Next")], options);
          expect(sent().at(-1).context.messages[1].content).toEqual([thinking, answer]);
        }
      });
    }

    it("shows no line breaks as thinking right after a state in the Copilot harness", async () => {
      const content = [THINKING, { type: "text", text: "Reading." }, { ...THINKING, thinking: "" }];
      const late = { type: "thinking_delta", contentIndex: 0, delta: "\n\n" };
      gateway.replies = [{ events: replyEvents(content).toSpliced(-1, 0, late) }];
      const parts = await client.chat(model, [user("Go")], { requestInitiator: "core" });
      expect(parts.map((part) => (part as LanguageModelThinkingPart).value)).not.toContain("\n\n");
    });

    it.each([
      ["in the Copilot harness", "core"],
      ["for other extensions", "someone.else"],
    ])("keeps line breaks between two thoughts %s", async (_name, initiator) => {
      const [blank, next] = [
        { ...THINKING, thinking: "\n\n" },
        { ...THINKING, thinking: "Then go." },
      ];
      const content = [THINKING, blank, next, { type: "text", text: "Going." }];
      gateway.replies = [{ events: replyEvents(content) }];
      const parts = await client.chat(model, [user("Go")], { requestInitiator: initiator });
      expect(shownThinking(parts)).toBe("Look first. \n\nThen go.");
    });

    it("keeps line breaks within a thought in the Copilot harness if a tool call starts before them", async () => {
      const whole = { ...THINKING, thinking: "Look first.\n\nThen go." };
      const [start, ...rest] = ["Look first.", "\n\n", "Then go."].map((delta) => ({
        type: "thinking_delta",
        contentIndex: 0,
        delta: delta,
      }));
      const begun = { ...THINKING, thinking: "Look first." };
      const call = replyEvents([begun, CALL]).filter((event: any) => event.contentIndex === 1);
      gateway.replies = [{ events: [start, ...call, ...rest, replyEvents([whole, CALL]).at(-1)] }];
      const parts = await client.chat(model, [user("Go")], { requestInitiator: "core" });
      expect(shownThinking(parts)).toBe(whole.thinking);
    });

    for (const [harness, toHistory] of Object.entries(history)) {
      it(`gives tool calls of a ChatGPT login the status that OMP leaves out, in the ${harness} harness`, async () => {
        const reasoning = {
          type: "reasoning",
          id: "rs_1",
          summary: [],
          encrypted_content: "secret",
        };
        const login = { api: "openai-codex-responses", provider: "openai-codex" };
        const content = [
          {
            ...THINKING,
            thinkingSignature: JSON.stringify(reasoning),
          },
          {
            type: "text",
            text: "Looking.",
            textSignature: '{"v":1,"id":"msg_1","phase":"commentary"}',
          },
          { ...CALL, namespace: "functions" },
          { ...CALL, id: "call_2|fc_2" },
        ];
        gateway.replies = [
          { events: replyEvents(content, login) },
          { events: replyEvents([{ type: "text", text: "Done." }], login) },
          textReply("Bye"),
        ];
        const chat = [user("Go")];
        const options = {
          tools: [TOOL],
          modelOptions: { _conversationId: "chat" },
          requestInitiator: initiators[harness],
        };
        const first = await client.chat(model, chat, options);
        chat.push(toHistory(first), ...calls(first).map((call) => toolResult(call.callId, "contents")));
        chat.push(toHistory(await client.chat(model, chat, options)), user("Again"));
        await client.chat(model, chat, options);
        const [reply, answer] = sent()[2].context.messages.filter(
          (message: { role: string }) => message.role === "assistant",
        );
        const call = {
          type: "function_call",
          status: "completed",
          call_id: "call_1",
          name: "read",
          arguments: JSON.stringify(CALL.arguments),
        };
        expect(reply.content).toEqual(content);
        expect(reply.providerPayload).toEqual({
          type: "openaiResponsesHistory",
          dt: true,
          items: [
            reasoning,
            {
              type: "message",
              role: "assistant",
              status: "completed",
              phase: "commentary",
              content: [{ type: "output_text", text: "Looking.", annotations: [] }],
            },
            { ...call, namespace: "functions" },
            { ...call, call_id: "call_2" },
          ],
        });
        // OMP builds a reply without tool calls correctly.
        expect(answer).not.toHaveProperty("providerPayload");
      });
    }

    for (const [harness, toHistory] of Object.entries(history)) {
      it(`returns an unusual status of ChatGPT's tool calls, or none, in the ${harness} harness`, async () => {
        const content = [CALL, { ...CALL, id: "call_2|fc_2" }, { ...CALL, id: "call_3|fc_3" }];
        const statuses = ["incomplete", undefined, "completed"];
        gateway.replies = [
          {
            events: replyEvents(content, {
              api: "openai-codex-responses",
              provider: "openai-codex",
              providerPayload: {
                type: "openaiResponsesHistory",
                items: statuses.map((status, index) => ({
                  type: "function_call",
                  status: status,
                  call_id: `call_${index + 1}`,
                })),
              },
            }),
          },
          textReply("Done"),
        ];
        const parts = await client.chat(model, [user("Go")], { tools: [TOOL] });
        // The call with the usual status needs no thinking part to carry it.
        expect(parts.filter((part) => part instanceof LanguageModelThinkingPart)).toHaveLength(2);
        const results = calls(parts).map((call) => toolResult(call.callId, "contents"));
        await client.chat(model, [user("Go"), toHistory(parts), ...results], { tools: [TOOL] });
        const { items } = sent()[1].context.messages[1].providerPayload;
        expect(items.map((item: { status?: string }) => item.status)).toEqual(statuses);
      });
    }

    it.each([
      ["an API key", { api: "openai-responses", provider: "openai" }, "Looking."],
      ["a ChatGPT login if a text is blank", { api: "openai-codex-responses", provider: "openai-codex" }, "\n\n"],
    ])("leaves it to OMP to build the tool calls of %s", async (_name, origin, value) => {
      gateway.replies = [
        { events: replyEvents([THINKING, { type: "text", text: value }, THINKING, CALL], origin) },
        textReply("Done"),
      ];
      const first = copilotHistory(await client.chat(model, [user("Go")], { tools: [TOOL] }));
      await client.chat(model, [user("Go"), first, toolResult(CALL.id, "contents")], { tools: [TOOL] });
      expect(sent()[1].context.messages[1]).toMatchObject(origin);
      expect(sent()[1].context.messages[1]).not.toHaveProperty("providerPayload");
    });

    it.each([
      ["leaves", "has a space in its name", [{ ...CALL, name: "read file" }]],
      ["leaves", "has a name that is too long", [{ ...CALL, name: "x".repeat(129) }]],
      [
        "doesn't leave",
        "comes with a valid one",
        [
          { ...CALL, name: "read file" },
          { ...CALL, id: "call_2|fc_2" },
        ],
      ],
    ])("%s a reply of a ChatGPT login to OMP if an invalid tool call %s", async (leaves, _name, content) => {
      const login = { api: "openai-codex-responses", provider: "openai-codex" };
      gateway.replies = [{ events: replyEvents([THINKING, ...content], login) }, textReply("Done")];
      const parts = await client.chat(model, [user("Go")], { tools: [TOOL] });
      const results = calls(parts).map((call) => toolResult(call.callId, "contents"));
      await client.chat(model, [user("Go"), localHistory(parts), ...results], { tools: [TOOL] });
      expect("providerPayload" in sent()[1].context.messages[1]).toBe(leaves !== "leaves");
    });

    it("leaves it to OMP to build a tool call of a ChatGPT login whose id was already used", async () => {
      const login = { api: "openai-codex-responses", provider: "openai-codex" };
      gateway.replies = [
        { events: replyEvents([CALL], login) },
        { events: replyEvents([CALL], login) },
        { events: replyEvents([{ ...CALL, id: "call_2|fc_2" }], login) },
        {
          events: replyEvents(
            [3, 4].map((item) => ({ ...CALL, id: `call_3|fc_${item}` })),
            login,
          ),
        },
        textReply("Done"),
      ];
      const chat = [user("Go")];

      for (let request = 0; request < 5; request++) {
        const parts = await client.chat(model, chat, { tools: [TOOL] });
        chat.push(localHistory(parts), ...calls(parts).map((call) => toolResult(call.callId, "contents")));
      }

      const replies = sent()[4].context.messages.filter((message: { role: string }) => message.role === "assistant");
      expect(replies.map((reply: object) => "providerPayload" in reply)).toEqual([true, false, true, false]);
    });

    it("replaces half an emoji in a text of a ChatGPT login", async () => {
      const login = { api: "openai-codex-responses", provider: "openai-codex" };
      gateway.replies = [
        { events: replyEvents([{ type: "text", text: "Hi \ud83d" }, CALL], login) },
        textReply("Done"),
      ];
      const parts = await client.chat(model, [user("Go")], { tools: [TOOL] });
      await client.chat(model, [user("Go"), localHistory(parts), toolResult(CALL.id, "contents")]);
      const reply = sent()[1].context.messages.find((message: { role: string }) => message.role === "assistant");
      expect(reply.providerPayload.items[0].content[0].text).toBe("Hi \ufffd");
    });

    it("sends ChatGPT no reasoning of another provider whose reply VS Code has merged with one of ChatGPT", async () => {
      const foreign = {
        ...THINKING,
        thinkingSignature: '{"reasoningDetails":[]}',
      };
      const reasoning = {
        ...THINKING,
        thinkingSignature: '{"type":"reasoning","id":"rs_1"}',
      };
      const text = { type: "text", text: "Hi" };
      const login = { api: "openai-codex-responses", provider: "openai-codex" };
      gateway.replies = [
        { events: replyEvents([foreign, text], { api: "openai-completions", provider: "openrouter" }) },
        { events: replyEvents([reasoning, CALL], login) },
        textReply("Done"),
      ];
      const first = await client.chat(model, [user("Go")], { tools: [TOOL] });
      const second = await client.chat(model, [user("Go")], { tools: [TOOL] });
      const merged = copilotHistory([...first, ...second]);
      await client.chat(model, [user("Go"), merged, toolResult(CALL.id, "contents")], { tools: [TOOL] });
      const reply = sent()[2].context.messages[1];
      const types = reply.providerPayload.items.map((item: { type: string }) => item.type);
      expect(reply.content).toEqual([foreign, text, reasoning, CALL]);
      expect(types).toEqual(["message", "reasoning", "function_call"]);
    });

    it("sends no tool call of a ChatGPT login that VS Code has left out", async () => {
      const login = { api: "openai-codex-responses", provider: "openai-codex" };
      gateway.replies = [
        { events: replyEvents([THINKING, CALL, { ...CALL, id: "call_2|fc_2" }], login) },
        textReply("Done"),
      ];
      const first = localHistory(await client.chat(model, [user("Go")], { tools: [TOOL] }));
      first.content = first.content.filter((part) => !("callId" in part && part.callId === CALL.id));
      await client.chat(model, [user("Go"), first, toolResult("call_2|fc_2", "contents")], { tools: [TOOL] });
      // The signature of this thinking isn't one of OpenAI's items, so it has none.
      expect(sent()[1].context.messages[1].providerPayload.items).toMatchObject([
        { type: "function_call", call_id: "call_2" },
      ]);
    });

    it("keeps reasoning of earlier turns, for which the Local harness keeps only the marker", async () => {
      gateway.replies = [{ events: replyEvents([THINKING, { type: "text", text: "Hi" }]) }, textReply("Bye")];
      const first = await client.chat(model, [user("Hello")]);
      await client.chat(model, [user("Hello"), localHistory(first, false), user("Again")]);
      expect(sent()[1].context.messages[1].content).toEqual([THINKING, { type: "text", text: "Hi" }]);
    });

    it("doesn't save the input of a tool call again, which OMP repeats for some providers", async () => {
      const signed = { ...CALL, id: "call_2", thoughtSignature: "gemini-sig" };
      const leftover = {
        partialArgs: JSON.stringify(CALL.arguments),
        streamIndex: 0,
      };
      gateway.replies = [
        {
          events: replyEvents([
            { ...CALL, ...leftover },
            { ...signed, ...leftover },
          ]),
        },
      ];
      const parts = await client.chat(model, [user("Go")]);
      // Only the signed call needs a thinking part, and the marker has both.
      const states = parts.flatMap((part) => thinkingState(part) ?? markerState(part) ?? []);
      expect(states.map((state) => state.entries.map((entry) => entry.block))).toEqual([
        [
          {
            type: "toolCall",
            id: "call_2",
            thoughtSignature: "gemini-sig",
          },
        ],
        [
          { type: "toolCall", id: CALL.id },
          {
            type: "toolCall",
            id: "call_2",
            thoughtSignature: "gemini-sig",
          },
        ],
      ]);
    });

    it("keeps all thinking in front when the host changed the text", async () => {
      gateway.replies = [
        { events: replyEvents([THINKING, { type: "text", text: "One. " }, REDACTED, { type: "text", text: "Two." }]) },
        textReply("ok"),
      ];
      const first = localHistory(await client.chat(model, [user("Hello")]));
      first.content = first.content.map((part) =>
        "value" in part && part.value === "One. Two." ? user("Edited").content[0]! : part,
      );
      await client.chat(model, [user("Hello"), first, user("Again")]);
      expect(sent()[1].context.messages[1].content).toEqual([THINKING, REDACTED, { type: "text", text: "Edited" }]);
    });

    it("does not pass off replies of other providers as its own", async () => {
      gateway.replies = [textReply("ok")];
      await client.chat(model, [
        user("Hello"),
        assistant(
          new LanguageModelThinkingPart("foreign", "rs_1", { encrypted_content: "other" }),
          new LanguageModelToolCallPart("c", "read", {}),
        ),
        toolResult("c", "x"),
      ]);
      expect(sent()[0].context.messages[1]).toMatchObject({
        provider: "vscode",
        content: [{ type: "toolCall", id: "c", name: "read", arguments: {} }],
      });
    });

    it("refuses a request whose history was replaced by a marker", async () => {
      await expect(
        client.chat(model, [assistant(LanguageModelDataPart.text("x\\y", "stateful_marker")), user("Next")]),
      ).rejects.toThrow("without its earlier messages");
      expect(sent()).toHaveLength(0);
    });

    it("accepts a history that starts with more than a marker", async () => {
      const marker = LanguageModelDataPart.text("x\\y", "stateful_marker");
      gateway.replies = [1, 2, 3].map(() => textReply("ok"));

      for (const first of [assistant(marker, new LanguageModelTextPart("Hello")), assistant(), user("Hello")]) {
        expect(text(await client.chat(model, [first, user("Next")]))).toBe("ok");
      }
    });
  });

  describe("saved replies of the Copilot harness", () => {
    const inChat = (id: string) => ({
      tools: [TOOL],
      modelOptions: { _conversationId: id },
      requestInitiator: "core",
    });
    const DONE = [{ type: "text", text: "Done." }];

    // Copilot also replaces the `|` in the ids of tool calls, and in those of their results.
    const reopenedId = (id: string) => id.replaceAll("|", "_");

    const reopened = (parts: Awaited<ReturnType<typeof client.chat>>) => {
      const message = copilotHistory(parts);
      return {
        ...message,
        content: message.content
          .filter((part) => !(part instanceof LanguageModelThinkingPart))
          .map((part) =>
            part instanceof LanguageModelToolCallPart
              ? new LanguageModelToolCallPart(reopenedId(part.callId), part.name, part.input)
              : part,
          ),
      };
    };

    const reply = async (content: Array<Record<string, unknown>>, history: Message[] = [user("Go")]) => {
      gateway.replies = [{ events: replyEvents(content, { credentialId: 7 }) }];
      return reopened(await client.chat(model, history, inChat("chat")));
    };

    const replayed = async (
      history: Parameters<typeof client.chat>[1],
      id: string = "chat",
      from: typeof client = client,
    ) => {
      gateway.replies = [textReply("Next")];
      await from.chat(model, history, inChat(id));
      return sent()
        .at(-1)
        .context.messages.filter((message: { role: string }) => message.role === "assistant");
    };

    it("get their reasoning back, also after a restart", async () => {
      const content = [
        THINKING,
        REDACTED,
        { type: "text", text: "One. " },
        { ...THINKING, thinkingSignature: "sig-2" },
        { type: "text", text: "Two.\n" },
        { ...CALL, thoughtSignature: "gemini-sig" },
      ];
      const history = [user("Go"), await reply(content), toolResult(reopenedId(CALL.id), "x")];
      history.push(await reply([THINKING, ...DONE], history), user("Again"));
      const restarted = createClient(gateway.url, TOKEN, storage);
      const messages = await replayed(history, "chat", restarted);
      restarted.dispose();
      expect(messages.map((message: { content: unknown }) => message.content)).toEqual([content, [THINKING, ...DONE]]);
      expect(messages[0]).toMatchObject({
        api: MODEL.api,
        provider: MODEL.provider,
        model: MODEL.id,
        credentialId: 7,
      });
      // The result goes back with the original id too, or it would belong to no call.
      expect(sent().at(-1).context.messages[2]).toMatchObject({
        toolCallId: CALL.id,
        toolName: CALL.name,
      });
    });

    it("have names that never change, and so has the session at OMP", async () => {
      // With other names, a new version wouldn't find the thinking that is already saved.
      // With another session, open chats could lose their prompt cache.
      await reply([THINKING, ...DONE]);
      const folder = "dff0bd1de0982319b8f746e57331349f38930dc3";
      const files = await readdir(join(storage, "replies"), { recursive: true });
      expect(files.sort()).toEqual([folder, join(folder, "8395e5e2f931aa4018009b696896098c2968451e")]);
      expect(sent().at(-1).options.sessionId).toBe("b9c72ba186cf0718305dc1fd3f588565");
    });

    it("tell apart equal answers by the messages before them, unless a request was repeated", async () => {
      const first = [user("Go"), await reply([THINKING, ...DONE]), user("Go")];
      const second = [{ ...THINKING, thinkingSignature: "sig-2" }, ...DONE];
      const history = [...first, await reply(second, first), user("Again")];
      expect(await replayed(history)).toMatchObject([{ content: [THINKING, ...DONE] }, { content: second }]);
      await reply([{ ...THINKING, thinkingSignature: "sig-3" }, ...DONE], first);
      expect(await replayed(history)).toMatchObject([{ content: DONE }, { content: DONE }]);
    });

    describe("to messages with a time", () => {
      const REMINDER = user("<system_reminder>\nThere are more tools.\n</system_reminder>");

      let seconds = 10;

      /**
       * A message as Copilot sends it, each at another time.
       */
      const ask = (text: string) =>
        user(`<current_datetime>2026-12-27T09:42:${seconds++}.568+00:00</current_datetime>\n\n${text}`);

      const signed = (signature: string) => [{ ...THINKING, thinkingSignature: signature }, ...DONE];

      /**
       * The messages with the answer "Done." and thinking that tells which one it is.
       */
      const answered = async (signature: string, history: NonNullable<Parameters<typeof reply>[1]>) => [
        ...history,
        await reply(signed(signature), history),
      ];

      const signatures = async (history: Parameters<typeof client.chat>[1], id?: string) => {
        const messages: Array<{ content: Array<{ thinkingSignature?: string }> }> = await replayed(history, id);
        return messages.map((message) => message.content[0]!.thinkingSignature);
      };

      const LOCAL = {
        ...inChat("chat"),
        requestInitiator: "GitHub.copilot-chat",
      };

      /**
       * An answer "Done." as the Local harness sends it without its marker, or that of
       * another provider.
       */
      const done = () => assistant(new LanguageModelTextPart("Done."));

      /**
       * Lets the model answer a Local chat, usually with "Done.", and thinking that tells which
       * answer it is.
       */
      const answerLocal = async (
        signature: string,
        history: Message[],
        content: Array<Record<string, unknown>> = DONE,
      ) => {
        gateway.replies = [{ events: replyEvents([{ ...THINKING, thinkingSignature: signature }, ...content]) }];
        return localHistory(await client.chat(model, history, LOCAL), false);
      };

      /**
       * What the gateway gets of each earlier answer when a Local chat goes on.
       */
      const replayedLocal = async (history: Message[]) => {
        gateway.replies = [textReply("Next")];
        await client.chat(model, history, LOCAL);
        const messages: Array<{ role: string; content: unknown }> = sent().at(-1).context.messages;
        return messages.filter((message) => message.role === "assistant").map((message) => message.content);
      };

      it("are found after a message was edited or sent again", async () => {
        const first = await answered("one", [ask("Go")]);
        await answered("dropped", [...first, ask("Again")]);
        const second = await answered("two", [...first, ask("Again")]);
        expect(await signatures([...second, ask("Next")])).toEqual(["one", "two"]);
        const edited = await answered("three", [ask("Go on")]);
        expect(await signatures([...edited, ask("Next")])).toEqual(["three"]);
      });

      it("are found in a chat that is longer than what is saved of it", async () => {
        let history: Message[] = [];

        for (let index = 0; index < 60; index++) {
          history = await answered(`${index}`, [...history, ask("Go")]);
        }

        expect(await signatures([...history, ask("Next")])).toEqual(
          Array.from({ length: 60 }, (_, index) => `${index}`),
        );
      });

      it("are told apart by the time of a message that ends with the tags of Local chats", async () => {
        const tagged = (text: string) => ask(`${text}\n<prompt>\nx\n</prompt>`);
        const first = await answered("one", [tagged("Go")]);
        await answered("dropped", [...first, tagged("Again")]);
        const second = await answered("two", [...first, tagged("Again")]);
        expect(await signatures([...second, ask("Next")])).toEqual(["one", "two"]);
      });

      it("are found after the chat was compacted", async () => {
        const compacted = await answered("dropped", [ask("Go")]);
        await answered("dropped", [...compacted, ask("Again")]);
        const first = await answered("one", [user("The conversation was summarized."), REMINDER, ask("Go")]);
        const second = await answered("two", [...first, ask("Again")]);
        expect(await signatures([...second, ask("Next")])).toEqual(["one", "two"]);
      });

      it("are told apart from those of a subagent, which has the same chat id", async () => {
        const first = await answered("one", [ask("Go")]);
        const task = [...first, ask("Again"), await reply([{ ...CALL, id: "task" }])];
        await answered("subagent", [ask("Do what the chat asks for")]);
        const second = await answered("two", [...task, toolResult("task", "Done.")]);
        expect(await signatures([...second, ask("Next")])).toEqual(["one", undefined, "two"]);
      });

      it("are told apart if the provider uses the ids of tool calls again", async () => {
        const turn = async (signature: string, history: Message[]) => {
          const call = await reply([{ ...THINKING, thinkingSignature: `${signature}-call` }, CALL], history);
          return answered(signature, [...history, call, toolResult(CALL.id, "x")]);
        };

        await turn("dropped", [ask("Go")]);
        const chat = await turn("one", [ask("Go")]);
        await turn("subagent", [ask("Do what the chat asks for")]);
        expect(await signatures([...chat, ask("Next")])).toEqual(["one-call", "one"]);
      });

      it("are found although a reminder from Copilot has moved", async () => {
        const question = ask("Go");
        const second = ask("Again");
        const first = await answered("one", [question, REMINDER]);
        // It was only seen in a message of its own, but should not matter in the user's either.
        // The space at the end stands for changes of whitespace, which don't matter either.
        const both = await answered("two", [...first, user(...REMINDER.content, ...second.content, " ")]);
        const reopened = [question, first.at(-1)!, second, both.at(-1)!, ask("Next"), REMINDER];
        expect(await signatures(reopened)).toEqual(["one", "two"]);
      });

      it("are found after Copilot removed the beginning of their turn", async () => {
        const history = [
          ask("Go"),
          await reply([{ ...THINKING, thinkingSignature: "call" }, CALL]),
          toolResult(CALL.id, "x"),
        ];
        const all = await answered("one", history);
        const compacted = [
          compactedTo("Written by a model of another provider."),
          REMINDER,
          ...all.slice(1),
          ask("Again"),
        ];
        expect(await signatures(compacted)).toEqual(["call", "one"]);
        // Another one after the same call doesn't change what is sent for the first.
        await answered("dropped", compacted);
        const next = await answered("two", [...compacted.slice(0, -1), ask("Again")]);
        expect(await signatures([...next, ask("Next")])).toEqual(["call", "one", "two"]);
      });

      /**
       * What Copilot writes in place of everything that the model has summarized.
       */
      const compaction = (overview: string, asked: string = "Go") =>
        `Some of the conversation history has been summarized to free up context.\n\nHere were the user messages:\n<user_message>\n${asked}\n</user_message>\n\nHere is a summary of the prior context:\n<summary>\n${overview}\n</summary>\n`;
      const compactedTo = (overview: string) => user(compaction(overview));

      it("are found if Copilot compacted everything before them", async () => {
        const first = await answered("one", [ask("Go")]);
        const history = [...first, ask("Look"), await reply([{ ...CALL, id: "a" }], first), toolResult("a", "x")];
        const overview = "<overview>We did things.</overview>";
        await reply([{ type: "text", text: overview }], [...history, user("Please create a detailed summary")]);
        // The answer comes while Copilot still waits for the summary.
        const all = await answered("two", history);
        const compacted = [compactedTo(overview), REMINDER, all.at(-1)!, ask("Again")];
        expect(await signatures(compacted)).toEqual(["two"]);
        const next = await answered("three", compacted);
        expect(await signatures([...next, ask("Next")])).toEqual(["two", "three"]);
      });

      it("are found if the user has written what Copilot writes around a summary", async () => {
        const quoted = compaction("old");
        const first = await answered("one", [ask("Go")]);
        // During a turn, Copilot sends the user's message without its time.
        const second = await answered("two", [...first, user(quoted)]);
        expect(await signatures([...second, ask("Next")])).toEqual(["one", "two"]);
        const overview = "<overview>We did things.</overview>";
        const history = [...second, ask("Look")];
        await reply([{ type: "text", text: overview }], [...history, user("Please summarize")]);
        const all = await answered("three", history);
        const summary = user(compaction(overview, quoted));
        expect(await signatures([summary, all.at(-1)!, ask("Next")])).toEqual(["three"]);
      });

      it("are found in a fork of the chat, but not in other chats", async () => {
        const first = await answered("one", [ask("Go")]);
        const both = await answered("two", [...first, ask("Again")]);
        expect(await signatures([...both, ask("Next")], "fork")).toEqual(["one", "two"]);
        expect(await signatures([...first, ask("Next")], "fork from the first answer")).toEqual(["one"]);
        expect(await signatures([ask("Go"), first.at(-1)!, ask("Next")], "other chat")).toEqual([undefined]);
        await reply(signed("three"), [user("Go")]);
        // Without a time, nothing proves that it is the same message.
        expect(await signatures([user("Go"), first.at(-1)!, ask("Next")], "other")).toEqual([undefined]);
      });

      it("are found in a fork of a fork, and after the fork went on", async () => {
        const answeredIn = async (id: string, signature: string, history: Message[]) => {
          gateway.replies = [{ events: replyEvents(signed(signature)) }];
          return [...history, reopened(await client.chat(model, history, inChat(id)))];
        };

        // The answers are equal, so both chats have a file for them. Which chat is searched
        // first depends on their ids, so this tries several.
        for (let index = 0; index < 8; index++) {
          const first = await answeredIn(`chat ${index}`, "one", [ask("Go")]);
          const both = await answeredIn(`fork ${index}`, "two", [...first, ask("Again")]);
          const history = [...both, ask("Next")];
          expect(await signatures(history, `fork ${index}`)).toEqual(["one", "two"]);
          expect(await signatures(history, `fork of fork ${index}`)).toEqual(["one", "two"]);
        }

        expect(client.logs.filter((entry) => entry.includes("Could not"))).toEqual([]);
      });

      it("are found in a fork after a turn that is longer than what is saved of it", async () => {
        const history: Message[] = [ask("Go")];

        for (let index = 0; index < 115; index++) {
          const call = await reply(
            [
              { ...THINKING, thinkingSignature: `${index}` },
              { ...CALL, id: `${index}` },
            ],
            history,
          );
          history.push(call, toolResult(`${index}`, "x"));
        }

        const chat = await answered("one", history);
        const expected = [...Array.from({ length: 115 }, (_, index) => `${index}`), "one"];
        expect(await signatures([...chat, ask("Next")], "fork")).toEqual(expected);
      });

      it("are found in a fork whose newest answer is from another provider", async () => {
        const first = await answered("one", [ask("Go")]);
        const history = [...first, ask("Again"), assistant(new LanguageModelTextPart("Foreign.")), ask("Next")];
        expect(await signatures(history, "fork")).toEqual(["one", undefined]);
      });

      it("are found in a fork if a summary was made before", async () => {
        const overview = "<overview>We did things.</overview>";
        const history = [ask("Look")];
        await reply([{ type: "text", text: overview }], [...history, user("Please summarize")]);
        const one = (await answered("one", history)).at(-1)!;
        const compacted = await answered("two", [compactedTo(overview), one, ask("Again")]);
        expect(await signatures([...compacted, ask("Next")], "fork")).toEqual(["one", "two"]);
      });

      it("get none after a summary if a later one has the same text", async () => {
        const overview = "<overview>We did things.</overview>";
        const request = user("Please create a detailed summary");
        const first = [ask("Look")];
        await reply([{ type: "text", text: overview }], [...first, request]);
        const one = (await answered("one", first)).at(-1)!;
        const compacted = [compactedTo(overview), one];
        expect(await signatures([...compacted, ask("Next")])).toEqual(["one"]);
        const second = [...compacted, ask("Look again")];
        await reply([{ type: "text", text: overview }], [...second, request]);
        await answered("two", second);
        // The user edits the message after the first summary, so the second one is gone.
        expect(await signatures([...compacted, ask("Look elsewhere")])).toEqual([undefined]);
      });

      it("get none if subagents that started at the same time gave the same answer", async () => {
        const question = ask("Go");
        const one = await answered("one", [question]);
        const two = await answered("two", [question]);
        expect(await signatures([...one, ask("Next")])).toEqual([undefined]);
        expect(await signatures([...two, ask("Next")])).toEqual([undefined]);
      });

      it("are not used for an answer that was never saved", async () => {
        await answered("dropped", [ask("Go")]);
        const foreign = assistant(...user("Done.").content);
        expect(await signatures([ask("Go"), foreign, ask("Next")])).toEqual([undefined]);
      });

      it("are told apart from one that was never saved by the tool call before them", async () => {
        const foreign = assistant(...user("Done.").content);
        const call = (id: string) => assistant(new LanguageModelToolCallPart(id, "read", {}));
        const history = [
          user("Go"),
          call("a"),
          toolResult("a", "x"),
          foreign,
          user("Go"),
          call("b"),
          toolResult("b", "x"),
        ];
        const all = await answered("one", history);
        expect(await signatures([...all, user("Next")])).toEqual([undefined, undefined, undefined, "one"]);
      });

      it("are found in the Local harness too, which leaves out some markers after a summary", async () => {
        const history: Message[] = [user("Go")];

        for (const signature of ["one", "two"]) {
          history.push(await answerLocal(signature, history), user(`After ${signature}`));
        }

        const [go, first, afterOne, second, afterTwo] = history as [Message, Message, Message, Message, Message];

        // The background summary has no markers, and the chat that goes on may lack some.
        // They are the newer ones if VS Code has lost the summary in a restart.
        for (const messages of [
          [go, done(), afterOne, done(), afterTwo],
          [go, done(), afterOne, second, afterTwo],
          [go, first, afterOne, done(), afterTwo],
        ]) {
          expect(await replayedLocal(messages)).toEqual([signed("one"), signed("two")]);
        }
      });

      it("are found in Ask mode, which leaves out all markers and the tags of earlier messages", async () => {
        const files = "<attachments>\n<prompt>\nx\n</prompt>\n</attachments>\n";
        const texts = ["What is <prompt>?", "Explain <prompt>x</prompt>", "Shorten:\n<prompt>\nx\n</prompt>"];
        const history: Message[] = [];

        for (const text of texts) {
          await answerLocal(text, [...history, user(`${files}<prompt>\n${text}\n</prompt>\n`)]);
          history.push(user(text), done());
        }

        const next = user("<prompt>\nNext\n</prompt>\n");
        expect(await replayedLocal([...history, next])).toEqual(texts.map(signed));

        // Agent mode puts other tags around the same messages, after a summary without markers.
        for (const tag of ["userRequest", "user_query"]) {
          const inAgentMode = history.map((message, index) =>
            index % 2 === 0
              ? user(`<context>\nx\n</context>\n<${tag}>\n`, ...message.content, `\n</${tag}>\n`)
              : message,
          );
          expect(await replayedLocal([...inAgentMode, next])).toEqual(texts.map(signed));
        }
      });

      it("are told apart in the Local harness by tags that only Copilot chats add", async () => {
        const kept = "<current_datetime>x</current_datetime>\n<prompt>\nx\n</prompt>";
        const edited = ["a", "b"].map((text) => `Explain <system_reminder>${text}</system_reminder>`);

        const answer = async (text: string, history: Message[]) => {
          await answerLocal(text, [...history, user(`<prompt>\n${text}\n</prompt>\n`)]);
          return [...history, user(text), done()];
        };

        const first = await answer(kept, []);
        await answer(edited[0]!, first);
        const second = await answer(edited[1]!, first);
        const next = user("<prompt>\nNext\n</prompt>\n");
        expect(await replayedLocal([...second, next])).toEqual([signed(kept), signed(edited[1]!)]);
      });

      it("are told apart in the Local harness by the ids of the tool calls before them", async () => {
        const turn = async (signature: string, id: string) => {
          const history = [
            user("Go"),
            assistant(new LanguageModelToolCallPart(id, CALL.name, {})),
            toolResult(id, "x"),
          ];
          await answerLocal(signature, history);
          return [...history, done(), user("Next")];
        };

        const first = await turn("one", "a");
        // The user sends the message again.
        const second = await turn("two", "b");
        expect((await replayedLocal(first)).at(-1)).toEqual(signed("one"));
        expect((await replayedLocal(second)).at(-1)).toEqual(signed("two"));
      });

      it("are never used for a second reply in the Local harness", async () => {
        // Another provider gave the first answer. Ours to the same message is the same, and
        // was given twice, because the message was sent again.
        const history = [user("Go"), done(), user("Go")];
        const kept = await answerLocal("one", history);
        await answerLocal("two", history);
        const [foreign, own] = await replayedLocal([...history, kept, user("Next")]);
        expect(own).toEqual(signed("one"));
        expect(foreign).not.toEqual(signed("one"));
      });

      it("are missing in the Local harness if one that was replaced fits as well", async () => {
        // "Go on" was sent twice. The second one is then sent again, and gets another answer.
        const answers = async (begin: Message[]) => {
          await answerLocal("one", [...begin, user("Go on")]);
          const history = [...begin, user("Go on"), done(), user("Go on")];
          await answerLocal("replaced", history);
          const fixed = await answerLocal("two", history, [{ type: "text", text: "Fixed." }]);
          return replayedLocal([...history, fixed, user("Next")]);
        };

        const [, afterAnother] = await answers([user("Hi"), assistant(new LanguageModelTextPart("Hello."))]);
        expect(afterAnother).toEqual(signed("one"));
        const [atTheStart] = await answers([]);
        expect(atTheStart).toEqual(DONE);
      });

      describe("in Ask mode, which leaves out tool calls", () => {
        const next = user("<prompt>\nNext\n</prompt>\n");

        /**
         * Lets the model answer with "Done." after so many replies with a tool call.
         */
        const answerAfterCalls = async (signature: string, history: Message[], rounds: number) => {
          const calls = Array.from({ length: rounds }, (_, index) => [
            assistant(new LanguageModelToolCallPart(`${signature}-${index}`, "read", {})),
            toolResult(`${signature}-${index}`, "x"),
          ]);
          await answerLocal(signature, [...history, ...calls.flat()]);
        };

        it("are found after many tool calls", async () => {
          await answerAfterCalls("one", [user("Go")], 1);
          await answerAfterCalls("two", [user("Go"), done(), user("Look")], 40);
          const history = [user("Go"), done(), user("Look"), done(), next];
          expect(await replayedLocal(history)).toEqual([signed("one"), signed("two")]);
        });

        it("are told apart if Agent mode began the chat, and a file was attached", async () => {
          await answerLocal("one", [user("What Agent mode says about the computer"), user("Go")]);
          const history = [user("Go"), done(), user("Look"), assistant(...user("Looked.").content)];
          await answerLocal("two", [...history, user("The file\n<prompt>\nGo\n</prompt>\n")]);
          // The file moves to a message of its own once there is a newer one.
          history.push(user("The file"), user("Go"), done(), next);
          expect(await replayedLocal(history)).toMatchObject([signed("one"), {}, signed("two")]);
        });

        it("are found if the user's message looks like a summary, unless it is the first", async () => {
          const text = "<conversation-summary>\nx\n</conversation-summary>";
          const history = [user(text), done(), user(text), done(), next];
          await answerLocal("one", [user(`<prompt>\n${text}\n</prompt>\n`)]);
          await answerLocal("two", [...history.slice(0, 2), user(`<prompt>\n${text}\n</prompt>\n`)]);
          expect(await replayedLocal(history)).toEqual([DONE, signed("two")]);
        });

        it("get none if only one of two equal answers followed a tool call", async () => {
          await answerLocal("replaced", [user("Fix it")]);
          await answerAfterCalls("one", [user("Fix it")], 1);
          expect(await replayedLocal([user("Fix it"), done(), next])).toEqual([DONE]);
        });

        it("get none if equal ones before them are left out of a long chat", async () => {
          const history: Message[] = [];

          for (const signature of ["one", "two", "three"]) {
            history.push(user("Go on"));
            await answerLocal(signature, history);
            history.push(done());
          }

          expect(await replayedLocal([...history, next])).toEqual(["one", "two", "three"].map(signed));
          expect(await replayedLocal([...history.slice(2), next])).toEqual([DONE, DONE]);
        });
      });

      it("are not used for an equal answer that another provider gave later", async () => {
        await answerLocal("one", [user("Go")]);
        const [, foreign] = await replayedLocal([user("Go"), done(), user("Go"), done(), user("Next")]);
        expect(foreign).toEqual(DONE);
      });

      it("are never used for a second reply if Ask mode has left out a tool call before the first", async () => {
        // Another provider gave the first answer. Ours to the same message is the same.
        const first = [user("Go"), done(), user("Look")];
        const call = [assistant(new LanguageModelToolCallPart("a", "read", {})), toolResult("a", "x")];
        const inAskMode = [...first, assistant(...user("Seen.").content), user("<prompt>\nGo\n</prompt>\n")];
        const kept = await answerLocal("one", inAskMode);
        const [foreign, , own] = await replayedLocal([...first, ...call, user("Go"), kept, user("Next")]);
        expect(foreign).not.toEqual(signed("one"));
        expect(own).toEqual(signed("one"));
      });

      it("are never used for a reply with another provider's marker", async () => {
        // Ours was replaced, because the message was sent again to the other provider.
        await answerLocal("one", [user("Go")]);
        const marker = LanguageModelDataPart.text("x\\y", "stateful_marker");
        const foreign = assistant(...done().content, marker);
        expect(await replayedLocal([user("Go"), foreign, user("Next")])).toEqual([DONE]);
      });

      it("are told apart if a summary has replaced the message before the first", async () => {
        const call = [assistant(new LanguageModelToolCallPart("a", "read", {})), toolResult("a", "x")];
        const first = [...call, done()];
        const summary = user(
          "<conversation-summary>\nWritten by a model of another provider.\n</conversation-summary>",
        );
        const summarized = [summary, ...first, user("Go"), done(), user("Next")];
        await answerLocal("one", [user("Go"), ...call]);
        // Until ours is saved, the second answer is like one of another provider.
        expect((await replayedLocal(summarized)).slice(1)).toEqual([signed("one"), DONE]);
        await answerLocal("two", [user("Go"), ...first, user("Go")]);
        expect((await replayedLocal(summarized)).slice(1)).toEqual([signed("one"), signed("two")]);
      });

      it("are never used twice if the ids of tool calls are used again", async () => {
        const call = [assistant(new LanguageModelToolCallPart("a", "read", {})), toolResult("a", "x")];
        // The first answer was not saved, and the third is no longer in the chat.
        const history = [ask("Go"), ...call, done(), ask("Again"), ...call];
        const chat = await answered("two", history);
        await answered("three", [...chat, ask("Once more"), ...call]);
        const all = await signatures([...chat, ask("Next")]);
        expect(all.filter((signature) => signature !== undefined)).toEqual(["two"]);
      });

      it("are not used for another message if the ids of tool calls are used again", async () => {
        const call = assistant(new LanguageModelToolCallPart("a", "read", {}));
        await reply([THINKING, { ...CALL, id: "a", name: "read" }], [ask("Go")]);
        // The user sends the message again, and another provider's model answers it.
        expect(await signatures([ask("Go"), call, toolResult("a", "x")])).toEqual([undefined]);
      });

      it("are not used if version 0.7.0 saved them, and don't keep newer ones from being found", async () => {
        const call = [assistant(new LanguageModelToolCallPart("a", "read", {})), toolResult("a", "x")];

        // It didn't save which message a reply answers.
        for (const previousCall of [null, "a"]) {
          await client.store.save("chat", digest(["Done.", previousCall]), {
            reply: "old",
            turn: {
              api: MODEL.api,
              provider: MODEL.provider,
              model: MODEL.id,
            },
            entries: [
              {
                index: 0,
                block: { ...THINKING, thinkingSignature: "old" },
              },
              { index: 1, block: { type: "text", length: 5 } },
            ],
          });
        }

        const first = await answered("one", [ask("Go"), done(), ask("Again")]);
        const second = await answered("two", [...first, ask("Look"), ...call, done(), ask("Look again"), ...call]);
        const found = await signatures([...second, ask("Next")]);
        expect(found.filter((signature) => signature !== undefined)).toEqual(["one", "two"]);
      });

      it("are found next to one that can't be read", async () => {
        const history = await answered("one", [ask("Go")]);
        const files = await readdir(storage, { recursive: true });
        const file = files.find((name) => name.endsWith(digest(["Done.", null])));
        // A state that was only partly written has no line break at its end.
        await appendFile(join(storage, file!), "omp1.torn");
        const both = await answered("two", [...history, ask("Again")]);
        expect(await signatures([...both, ask("Next")])).toEqual(["one", "two"]);
      });

      it("are found if VS Code has trimmed the answer", async () => {
        const question = ask("Go");
        await reply(
          [
            { ...THINKING, thinkingSignature: "one" },
            { type: "text", text: "\nDone.\n" },
          ],
          [question],
        );
        expect(await signatures([question, done(), ask("Next")])).toEqual(["one"]);
      });

      describe("in Local chats that VS Code has summarized", () => {
        const summarized = (summary: string) =>
          user(
            `<conversation-summary>\n${summary}\nIf you need specific details from before compaction (…)\n</conversation-summary>`,
          );

        /**
         * A reply as it returns once a summary has cost it its marker.
         */
        const answer = async (
          signature: string,
          history: Message[],
          content: Array<Record<string, unknown>> = DONE,
        ) => {
          const message = await answerLocal(signature, history, content);
          return assistant(...message.content.filter((part) => !(part instanceof LanguageModelDataPart)));
        };

        /**
         * Has the model summarize a chat, and returns the message that replaces it.
         */
        const summarize = async (history: Message[], summary: string = "We did things.") => {
          const text = `<analysis>\nLong\n</analysis>\n<summary>\n${summary}\n</summary>`;
          const request = user("The conversation must be compacted now.");
          await answer("summary", [...history, request], [{ type: "text", text: text }]);
          return summarized(summary);
        };

        const signaturesLocal = async (history: Message[]) => {
          const replies = (await replayedLocal(history)) as Array<Array<{ thinkingSignature?: string }>>;
          return replies.map((blocks) => blocks.find((block) => block.thinkingSignature)?.thinkingSignature);
        };

        /**
         * "Go on" and "Done.", then a turn with a tool call that has no answer yet.
         */
        const start = async () => {
          const history: Message[] = [user("Go on")];
          history.push(await answer("one", history), user("Look"));
          history.push(await answer("call", history, [CALL]), toolResult(CALL.id, "x"));
          return history;
        };

        it("are found if the summary has replaced the tool call before them", async () => {
          const history = await start();
          const summary = await summarize(history);
          const second = await answer("two", history);
          // The summary is ready only now.
          const next = [summary, second, user("Go on")];
          expect(await signaturesLocal(next)).toEqual(["two"]);
          next.push(await answer("three", next), user("Go on"));
          expect(await signaturesLocal(next)).toEqual(["two", "three"]);
          // VS Code can lose the summary when it restarts. Everything is then there again.
          expect(await signaturesLocal([...history, ...next.slice(1)])).toEqual(["one", "call", "two", "three"]);
        });

        it("are found if the summary began with the user's message before them", async () => {
          const history = await start();
          history.push(await answer("two", history), user("Go on"));
          const summary = await summarize(history);
          const third = await answer("three", history);
          expect(await signaturesLocal([summary, user("Go on"), third, user("Next")])).toEqual(["three"]);
        });

        it("are found if the turn goes on, although the provider uses the ids of tool calls again", async () => {
          const history: Message[] = [user("Go")];
          let summary = user();

          for (const signature of ["one", "two", "three"]) {
            if (signature === "three") {
              summary = await summarize(history);
            }

            history.push(await answer(signature, history, [CALL]), toolResult(CALL.id, "x"));
          }

          // The request for the summary had the first two, but the chat still shows the second.
          expect(await signaturesLocal([summary, ...history.slice(3)])).toEqual(["two", "three"]);
        });

        it("are found in a turn with many tool calls, although the provider uses their ids again", async () => {
          const history: Message[] = [user("Go")];
          const expected = Array.from({ length: 60 }, (_, index) => `sig-${index}`);

          for (const signature of expected) {
            history.push(await answer(signature, history, [CALL]), toolResult(CALL.id, "x"));
          }

          expect(await signaturesLocal(history)).toEqual(expected);
        });

        it("are told apart from the summary's last reply if the ids of tool calls are used again", async () => {
          const history: Message[] = [user("Go")];
          history.push(await answer("one", history, [CALL]), toolResult(CALL.id, "x"));
          const summary = await summarize(history);
          const second = await answer("two", history, [CALL]);
          // The turn had one reply, which the summary has replaced. The next one looks the same.
          expect(await signaturesLocal([summary, second, toolResult(CALL.id, "x")])).toEqual(["two"]);
        });

        it("are found if Ask mode, which leaves out tool calls, wrote them", async () => {
          const history = await start();
          history.push(await answer("two", history));
          const inAskMode = [...history.slice(0, 3), history.at(-1)!, user("<prompt>\nGo on\n</prompt>\n")];
          history.push(user("Go on"), await answer("three", inAskMode), user("Next"));
          expect(await signaturesLocal(history)).toEqual(["one", "call", "two", "three"]);
        });

        it("are found after a second summary that repeats a hint from the first", async () => {
          const history = await start();
          const hint = "If you need specific details from before compaction (…)";
          const summary = await summarize(history, `We did more. ${hint} Next: tests.`);
          const second = await answer("two", history);
          expect(await signaturesLocal([summary, second, user("Next")])).toEqual(["two"]);
        });

        it("are found if the summary isn't written as VS Code asked for it", async () => {
          for (const [text, kept] of [
            ["Here it is:\n<summary>\nWith an introduction\n</summary>\nThat's all.", "With an introduction"],
            ["<summary>\nCut off", "Cut off"],
            [
              "<analysis>\nIn <summary> tags.\n</analysis>\n<summary>\nx\n</summary>",
              "tags.\n</analysis>\n<summary>\nx",
            ],
          ] as const) {
            const history = await start();
            const request = user("The conversation must be compacted now.");
            await answer("summary", [...history, request], [{ type: "text", text: text }]);
            const second = await answer(kept, history);
            expect(await signaturesLocal([summarized(kept), second, user("Next")])).toEqual([kept]);
            await client.store.clear();
          }
        });

        it("are not taken for a summary because of HTML tags", async () => {
          const details = (text: string) => [
            {
              type: "text",
              text: `${text}\n<details><summary>Details</summary>\n${text}</details>`,
            },
          ];
          const history = [user("Explain")];
          await answer("dropped", history, details("One."));
          const kept = await answer("kept", history, details("Two."));
          expect(await signaturesLocal([...history, kept, user("Next")])).toEqual(["kept"]);
        });

        it("are not used for an answer of another provider", async () => {
          const history = await start();
          const summary = await summarize(history);
          const found = await signaturesLocal([summary, done(), user("Why?"), done(), user("Next")]);
          expect(found).toEqual([undefined, undefined]);
        });

        it("are not found right after a summary without a copy, where only their text could tell", async () => {
          const history = await start();
          const long = [...history, await answer("two", history), user("Why?")];
          const because = await answer("three", long, [{ type: "text", text: "Because." }]);
          const read = await answer("four", long, [{ ...CALL, id: "other" }]);
          const summary = summarized("Written by a model of another provider.");
          expect(await signaturesLocal([summary, because, user("Next")])).toEqual([undefined]);
          const later = [summary, done(), user("Why?"), because, user("Next")];
          expect(await signaturesLocal(later)).toEqual([undefined, "three"]);
          expect(await signaturesLocal([summary, read, toolResult("other", "x")])).toEqual(["four"]);
        });
      });
    });

    it("get none if equal messages without a time leave open which one it is", async () => {
      const history = [user("Go"), await reply([THINKING, ...DONE])];
      await reply([{ ...THINKING, thinkingSignature: "sig-2" }, ...DONE], [...history, user("Again")]);
      const last = await reply([{ ...THINKING, thinkingSignature: "sig-3" }, ...DONE], [...history, user("Again")]);
      expect(await replayed([...history, user("Again"), last, user("Next")])).toMatchObject([
        { content: [THINKING, ...DONE] },
        { content: DONE },
      ]);
    });

    it("are not taken from another chat", async () => {
      const other = await reply([THINKING, { type: "text", text: "Bye" }]);
      expect(await replayed([user("Go"), other, user("Again")], "another chat")).toMatchObject([
        { content: [{ type: "text", text: "Bye" }] },
      ]);
    });

    it("are not given to one that looks the same, but was never saved", async () => {
      const history = [user("Go"), assistant(...user("Done.").content), user("Go")];
      const own = await reply([THINKING, ...DONE], history);
      expect(await replayed([...history, own, user("Again")])).toMatchObject([
        { content: DONE },
        { content: [THINKING, ...DONE] },
      ]);
    });

    it("tell apart equal answers by the tool call before them", async () => {
      const history = [user("Go")];

      for (const id of ["a", "b"]) {
        history.push(await reply([{ ...CALL, id: id }], history), toolResult(id, "x"));
        history.push(await reply([{ ...THINKING, thinkingSignature: `sig-${id}` }, ...DONE], history), user("Again"));
      }

      const messages = await replayed(history);
      expect(
        messages.map(
          (message: { content: Array<{ thinkingSignature?: string }> }) => message.content[0]!.thinkingSignature,
        ),
      ).toEqual([undefined, "sig-a", undefined, "sig-b"]);
    });

    it("leave nothing on disk after 30 days, nor for chats that never need it", async () => {
      await reply(DONE);
      expect(await readdir(join(storage, "replies"))).toHaveLength(1);
      const day = 24 * 60 * 60 * 1000;
      await client.store.prune(Date.now() + 29 * day);
      expect(await readdir(join(storage, "replies"))).toHaveLength(1);
      await client.store.prune(Date.now() + 31 * day);
      expect(await readdir(join(storage, "replies"))).toHaveLength(0);
      gateway.replies = [{ events: replyEvents(DONE) }];
      await client.chat(model, [user("Go")]);
      expect(await readdir(join(storage, "replies"))).toHaveLength(0);
    });

    it("are kept whole if two large ones are saved at the same moment", async () => {
      const save = async (id: string) =>
        client.store.save("chat", "file", {
          reply: id,
          turn: {
            api: MODEL.api,
            provider: MODEL.provider,
            model: MODEL.id,
          },
          entries: [
            {
              index: 0,
              block: {
                type: "redactedThinking",
                data: randomBytes(1_500_000).toString("hex"),
              },
            },
          ],
        });
      await Promise.all([save("one"), save("two")]);
      expect(await client.store.find("chat", "file")).toHaveLength(2);
    });

    it("are measured, and all deleted if the user wants that", async () => {
      expect(await client.store.measure()).toBe(0);
      await client.store.clear();
      const earlier = await reply([THINKING, ...DONE]);
      // The folder of the chat comes first, then the file of the reply.
      const names = await readdir(join(storage, "replies"), { recursive: true });
      const { size } = await stat(join(storage, "replies", names.at(-1)!));
      await writeFile(join(storage, "other"), "x");
      expect(await client.store.measure()).toBe(size);

      await client.store.clear();
      expect(await readdir(storage)).toEqual(["other"]);
      expect(await replayed([user("Go"), earlier, user("Again")])).toMatchObject([{ content: DONE }]);
      expect(await client.store.measure()).toBeGreaterThan(0);
    });

    // Windows reports a file in place of a folder as if nothing was there.
    it.skipIf(process.platform === "win32")("are not said to be deleted if that failed", async () => {
      const file = join(storage, "file");
      await writeFile(file, "not a folder");
      const { store, logs, dispose } = createClient(gateway.url, TOKEN, file);
      onTestFinished(async () => void dispose());
      expect(await store.measure()).toBeUndefined();
      await expect(store.clear()).rejects.toThrow(/^Some of the saved thinking could not be deleted/);
      expect(logs.join()).toContain("Could not delete all saved reasoning: ENOTDIR");
      // The path would contain the name of the user.
      expect(logs.join()).not.toContain(storage);
    });

    it("are deleted although one of them is gone in the meantime", async () => {
      const root = join(storage, "replies");

      for (const name of ["a", "c"]) {
        await mkdir(join(root, name), { recursive: true });
        await utimes(join(root, name), 1, 1);
      }

      // It is listed, but reading its age fails as for a folder that was just deleted.
      // On Windows, a junction needs no special rights, unlike a symbolic link.
      // Other systems ignore the type.
      await symlink(join(storage, "gone"), join(root, "b"), "junction");
      await client.store.prune();
      expect(await readdir(root)).toEqual(["b"]);
      expect(client.logs.join()).not.toContain("saved reasoning");
    });

    /**
     * Text with extra fields, which the Copilot harness has no place for. OpenAI's name
     * the message and say whether it is the final answer, Gemini's are part of its reasoning.
     */
    const signedTexts: Record<string, Array<Record<string, unknown>>> = {
      "OpenAI": [
        THINKING,
        {
          type: "text",
          text: "Looking. ",
          textSignature: '{"v":1,"id":"msg_1","phase":"commentary"}',
        },
        CALL,
      ],
      "Gemini": [
        { ...THINKING, thinkingSignature: undefined },
        {
          type: "text",
          text: "Two parts. ",
          textSignature: "gemini",
        },
        { type: "text", text: "Unsigned." },
      ],
      "OpenAI without thinking": [
        {
          type: "text",
          text: "Hi",
          textSignature: '{"v":1,"id":"msg_2","phase":"final_answer"}',
        },
      ],
    };

    for (const [name, content] of Object.entries(signedTexts)) {
      it(`return the signatures of text in an open chat, as ${name} sends them`, async () => {
        gateway.replies = [{ events: replyEvents(content) }];
        const open = copilotHistory(await client.chat(model, [user("Go")], inChat("chat")));
        const next = calls(open.content).length > 0 ? toolResult(CALL.id, "x") : user("Again");
        const [first] = await replayed([user("Go"), open, next]);
        expect(first.content).toEqual(JSON.parse(JSON.stringify(content)));
        // The beginning must stay the same with every request, or the provider's prompt
        // cache is lost.
        const [later] = await replayed([user("Go"), open, next, assistant(...user("Next").content), user("More")]);
        expect(later).toEqual(first);
      });
    }

    it("change nothing in an open chat that already has everything", async () => {
      for (const content of Object.values(rounds)) {
        const events = replyEvents(content, {
          requestControls: { messageIndex: 1 },
          credentialId: 7,
          responseId: "r",
        });
        gateway.replies = [{ events: events }];
        const history = [user("Go"), copilotHistory(await client.chat(model, [user("Go")], inChat("chat")))];
        expect(await replayed(history)).toEqual(await replayed(history, "a chat without saved replies"));
      }
    });

    it("are told apart in an open chat even if they look the same", async () => {
      const history = [user("Go")];

      for (const signature of ["first", "second"]) {
        gateway.replies = [
          { events: replyEvents([THINKING, { type: "text", text: "Done.", textSignature: signature }]) },
        ];
        history.push(copilotHistory(await client.chat(model, history, inChat("chat"))), user("Again"));
      }

      const messages = await replayed(history);
      expect(messages.map((message: { content: unknown[] }) => message.content[1])).toEqual([
        { type: "text", text: "Done.", textSignature: "first" },
        { type: "text", text: "Done.", textSignature: "second" },
      ]);
    });

    it("return the signatures of equal answers without reasoning, and never change them later", async () => {
      const history = [user("Go")];
      const contents = [
        [{ type: "text", text: "Done.", textSignature: "first" }],
        [THINKING, { type: "text", text: "Done.", textSignature: "second" }],
        [{ type: "text", text: "Done.", textSignature: "third" }],
      ];

      for (const [index, content] of contents.entries()) {
        gateway.replies = [{ events: replyEvents(content) }];
        history.push(copilotHistory(await client.chat(model, history, inChat("chat"))), user("Again"));
        const messages = await replayed(history);
        expect(messages.map((message: { content: unknown }) => message.content)).toEqual(contents.slice(0, index + 1));
      }
    });

    it("are not used for a message that VS Code made of several replies", async () => {
      const merged = assistant();

      for (const signature of ["sig-1", "sig-2"]) {
        gateway.replies = [{ events: replyEvents([{ ...THINKING, thinkingSignature: signature }, ...DONE]) }];
        merged.content.push(...copilotHistory(await client.chat(model, [user("Go")], inChat("chat"))).content);
      }

      const [message] = await replayed([user("Go"), merged, user("Again")]);
      expect(message.content).toEqual([THINKING, ...DONE, { ...THINKING, thinkingSignature: "sig-2" }, ...DONE]);
    });

    it("keep the order of their blocks if text follows a tool call", async () => {
      const content = [
        THINKING,
        { type: "text", text: "One. " },
        CALL,
        { ...THINKING, thinkingSignature: "sig-2" },
        { type: "text", text: "Two." },
      ];
      const history = [user("Go"), await reply(content), toolResult(reopenedId(CALL.id), "x")];
      expect((await replayed(history))[0].content).toEqual(content);
    });

    it("get back the signature of a text that was cut off at the output limit", async () => {
      const cut = {
        type: "text",
        text: "It is cut o",
        textSignature: "gemini",
      };
      gateway.replies = [{ events: replyEvents([THINKING, cut], { stopReason: "length" }) }];
      const history = [user("Go"), reopened(await client.chat(model, [user("Go")], inChat("chat"))), user("Next")];
      expect((await replayed(history))[0].content.slice(0, 2)).toEqual([THINKING, cut]);
    });

    it("lack what OMP has dropped to ask the model again", async () => {
      const dropped = [THINKING, { ...THINKING, thinkingSignature: "sig-2" }, CALL];

      for (const content of [[CALL], [{ type: "text", text: "Done." }], [THINKING, CALL]]) {
        // The first attempt ends in the input of the tool call.
        gateway.replies = [{ events: [...replyEvents(dropped).slice(0, -3), ...replyEvents(content)] }];
        const answer = reopened(await client.chat(model, [user("Go")], inChat("chat")));
        const next = calls(answer.content).length > 0 ? toolResult(reopenedId(CALL.id), "x") : user("Next");
        expect((await replayed([user("Go"), answer, next]))[0].content).toEqual(content);
        await client.store.clear();
      }
    });

    describe("with a text that OMP has discarded", () => {
      const LOOP = { type: "text", text: "Hm, wait. " };
      const ANSWER = {
        type: "text",
        text: "The answer.",
        textSignature: "phase",
      };

      /**
       * The events of a reply whose attempts replace each other. Only the last one is kept.
       */
      const attempts = (...contents: Array<Array<Record<string, unknown>>>) =>
        contents.flatMap((content, index) =>
          index === contents.length - 1 ? replyEvents(content) : replyEvents(content).slice(0, -1),
        );

      it.each<[string, Array<Array<Record<string, unknown>>>]>([
        [
          "and then thinks again",
          [
            [THINKING, LOOP],
            [REDACTED, ANSWER],
          ],
        ],
        ["and then answers directly", [[THINKING, LOOP], [ANSWER]]],
        ["after redacted thinking between two texts", [[LOOP, REDACTED, LOOP], [ANSWER]]],
        ["and then has redacted thinking first", [[LOOP], [REDACTED, ANSWER]]],
        ["and then answers and calls a tool", [[LOOP], [ANSWER, CALL]]],
        [
          "and then only calls a tool",
          [
            [THINKING, LOOP],
            [THINKING, CALL],
          ],
        ],
        ["and does so twice", [[THINKING, LOOP], [{ type: "text", text: "Again, " }], [THINKING, ANSWER]]],
      ])("lack it if the model starts over %s", async (_, contents) => {
        const content = contents.at(-1)!;

        for (const toHistory of [localHistory, reopened]) {
          gateway.replies = [{ events: attempts(...contents) }];
          const answer = toHistory(await client.chat(model, [user("Go")], inChat("chat")));
          expect(text(answer.content)).toMatch(/^Hm, wait\. /);
          const [call] = calls(answer.content);
          const next = call === undefined ? user("Next") : toolResult(call.callId, "x");
          expect((await replayed([user("Go"), answer, next]))[0].content).toEqual(content);
          await client.store.clear();
        }
      });

      it("lack it if it was thinking, which is shown only once", async () => {
        const content = [{ type: "thinking", thinking: LOOP.text }, ANSWER];
        const events: any[] = replyEvents([LOOP]).slice(0, -1);
        // OMP changes the message before it has sent this event.
        events.at(-1).partial.content = [content[0]];
        gateway.replies = [{ events: [...events, ...replyEvents(content)] }];
        const parts = await client.chat(model, [user("Go")], inChat("chat"));
        const thinking = parts.filter((part) => part instanceof LanguageModelThinkingPart);
        expect(thinking.map((part) => part.value).join("")).toBe(LOOP.text);
        expect((await replayed([user("Go"), reopened(parts), user("Next")]))[0].content).toEqual(content);
      });

      it("lack it if it was thinking, although OMP keeps the text after it", async () => {
        const content = [{ type: "thinking", thinking: LOOP.text }, ANSWER];
        const events = replyEvents([LOOP, ANSWER]).with(-1, replyEvents(content).at(-1));
        gateway.replies = [{ events: events }];
        const parts = await client.chat(model, [user("Go")], inChat("chat"));
        expect(text(parts)).toBe("Hm, wait. The answer.");
        expect((await replayed([user("Go"), reopened(parts), user("Next")]))[0].content).toEqual(content);
      });

      it("lack it if the message is already empty when the text ends", async () => {
        const [start, ...events] = replyEvents([LOOP]).slice(0, -1) as Array<{ partial: object }>;
        const end = {
          ...events.pop()!,
          partial: { ...start!.partial, content: [] },
        };
        gateway.replies = [{ events: [start, ...events, end, ...replyEvents([ANSWER])] }];
        const parts = await client.chat(model, [user("Go")], inChat("chat"));
        expect((await replayed([user("Go"), reopened(parts), user("Next")]))[0].content).toEqual([ANSWER]);
      });

      it("keep only the last one if the user stopped the third answer before its first word", async () => {
        const second = { ...ANSWER, text: "Two. " };
        const events = attempts([LOOP], [second], [{ ...ANSWER, text: "\n\nHi" }]).slice(0, -3);
        gateway.replies = [{ events: events, hang: true }];
        await client.chat(model, [user("Go")], inChat("chat"), stopSoon());
        const history = [user("Go"), assistant(...user("Hm, wait. Two. \n\n").content), user("Next")];
        expect((await replayed(history))[0].content).toEqual([second]);
      });

      it("keep it if nothing else is left to send", async () => {
        const image = { type: "image", data: "cG5n", mimeType: "image/png" };

        for (const [answer, kept] of [
          [[THINKING, CALL], [THINKING]],
          [[CALL], []],
          [[THINKING, { type: "text", text: "\n\n" }], [THINKING]],
          [[image], []],
        ]) {
          gateway.replies = [{ events: attempts([LOOP], answer!) }];
          const { content } = localHistory(await client.chat(model, [user("Go")]));
          const withoutCall = content.filter((part) => !(part instanceof LanguageModelToolCallPart));
          expect((await replayed([user("Go"), assistant(...withoutCall), user("Next")]))[0].content).toEqual([
            ...kept!,
            { type: "text", text: text(content) },
          ]);
        }
      });

      it("show all of the thinking that takes the place of an image", async () => {
        const image = { type: "image", data: "cG5n", mimeType: "image/png" };
        const kept = replyEvents([THINKING, ANSWER]).slice(4);
        gateway.replies = [{ events: [...replyEvents([image, THINKING]).slice(0, -2), ...kept] }];
        const parts = await client.chat(model, [user("Go")]);
        const thinking = parts.filter((part) => part instanceof LanguageModelThinkingPart);
        expect(thinking.map((part) => part.value)).toContain(THINKING.thinking);
        expect(thinking.map((part) => part.value)).not.toContain(THINKING.thinking.slice(image.data.length));
      });

      it("keep all of it if VS Code has changed it", async () => {
        gateway.replies = [{ events: attempts([LOOP], [THINKING, ANSWER]) }];
        const { content } = localHistory(await client.chat(model, [user("Go")]));
        const changed = assistant(new LanguageModelTextPart("Changed. "), ...content);
        expect((await replayed([user("Go"), changed, user("Next")]))[0].content).toEqual([
          THINKING,
          { type: "text", text: "Changed. Hm, wait. The answer." },
        ]);
      });

      it("keep all of it if OMP has moved thinking between two texts", async () => {
        const [first, second] = [
          { type: "text", text: "One. " },
          { type: "text", text: "Two." },
        ];
        const done = replyEvents([first, THINKING, second]).at(-1);
        gateway.replies = [{ events: [...replyEvents([first, second]).slice(0, -1), done] }];
        const { content } = localHistory(await client.chat(model, [user("Go")]));
        expect(text(content)).toBe("One. Two.");
        expect((await replayed([user("Go"), assistant(...content), user("Next")]))[0].content).toEqual([
          first,
          THINKING,
          second,
        ]);
      });

      it("keep each signature with its text if OMP has swapped two texts", async () => {
        // OMP does this with Gemini if the first answer is blank.
        const blank = { type: "text", text: "\n\n" };
        const answer = {
          type: "text",
          text: "One. Two.",
          textSignature: "sig-text",
        };
        const done = replyEvents([answer, blank]).at(-1);
        gateway.replies = [{ events: [...replyEvents([blank, answer]).slice(0, -1), done] }];
        const { content } = localHistory(await client.chat(model, [user("Go")]));
        expect(text(content)).toBe("\n\nOne. Two.");
        expect((await replayed([user("Go"), assistant(...content), user("Next")]))[0].content).toEqual([answer, blank]);
      });

      it("keep all of it if OMP has swapped two texts whose pieces were mixed", async () => {
        const [first, second] = [
          { type: "text", text: "One. " },
          { type: "text", text: "Two." },
        ];
        const all: any[] = replyEvents([first, second]);
        const late = { type: "text_delta", contentIndex: 0, delta: "More. " };
        const done = replyEvents([second, { ...first, text: "One. More. " }]).at(-1);
        gateway.replies = [{ events: [...all.slice(0, -2), late, done] }];
        const { content } = localHistory(await client.chat(model, [user("Go")]));
        const shown = text(content);
        const [reply] = await replayed([user("Go"), assistant(...content), user("Next")]);
        expect(reply.content.map((block: any) => block.text).join("")).toBe(shown);
      });

      it("keep all of it if OMP has changed one that was already shown", async () => {
        const changed = { ...ANSWER, textSignature: "sig-text" };
        const done = replyEvents([changed]).at(-1);
        // The signature that came with its start doesn't stay either.
        const shown = {
          type: "text",
          text: "Well. The answer.",
          textSignature: "sig-first",
        };
        gateway.replies = [{ events: [...replyEvents([shown]).slice(0, -1), done] }];
        const { content } = localHistory(await client.chat(model, [user("Go")]));
        const [reply] = await replayed([user("Go"), assistant(...content), user("Next")]);
        expect(reply.content).toEqual([{ type: "text", text: "Well. The answer." }]);
      });

      it("lack an empty one", async () => {
        gateway.replies = [{ events: replyEvents([THINKING, { type: "text", text: "" }, CALL]) }];
        const { content } = localHistory(await client.chat(model, [user("Go")]));
        const [reply] = await replayed([user("Go"), assistant(...content), toolResult(CALL.id, "x")]);
        expect(reply.content).toEqual([THINKING, CALL]);
      });

      it("keep the signature of a blank one", async () => {
        const blank = { type: "text", text: "\n\n", textSignature: "sig-text" };
        gateway.replies = [{ events: replyEvents([THINKING, blank, CALL]) }];
        const { content } = localHistory(await client.chat(model, [user("Go")]));
        // VS Code has left out the call, because it has no result.
        const withoutCall = content.filter((part) => !(part instanceof LanguageModelToolCallPart));
        const [reply] = await replayed([user("Go"), assistant(...withoutCall), user("Next")]);
        expect(reply.content).toEqual([THINKING, blank]);
      });

      it("show nothing again if OMP moves thinking to the start", async () => {
        const [first, second] = [
          { type: "text", text: "One. " },
          { type: "text", text: "Two." },
        ];
        const done = replyEvents([THINKING, first, second]).at(-1);
        gateway.replies = [{ events: [...replyEvents([first, THINKING, second]).slice(0, -1), done] }];
        const parts = await client.chat(model, [user("Go")]);
        expect(text(parts)).toBe("One. Two.");
        expect(shownThinking(parts)).toBe(THINKING.thinking);
      });

      it("show the answer only once if thinking has moved and other thinking has changed", async () => {
        const hidden = { ...THINKING, thinking: "" };
        const done = replyEvents([hidden, ANSWER, { ...THINKING, thinking: "Changed." }]).at(-1);
        gateway.replies = [{ events: replyEvents([ANSWER, THINKING, hidden]).with(-1, done) }];
        expect(text(await client.chat(model, [user("Go")]))).toBe(ANSWER.text);
      });

      it("show nothing again if thinking has moved and a message was newer than its event", async () => {
        const hidden = { ...THINKING, thinking: "" };
        const visible = { ...THINKING, thinking: "Look first.\n\n" };
        // The message of an earlier event already had these line breaks.
        const late = { type: "thinking_delta", contentIndex: 1, delta: "\n\n" };
        const done = replyEvents([hidden, ANSWER, visible]).at(-1);
        gateway.replies = [{ events: replyEvents([ANSWER, visible, hidden]).toSpliced(-1, 1, late, done) }];
        const parts = await client.chat(model, [user("Go")]);
        expect(text(parts)).toBe(ANSWER.text);
        expect(shownThinking(parts).trim()).toBe("Look first.");
      });

      it("show nothing again if thinking has moved that begins like other thinking", async () => {
        const [short, long] = [
          { type: "thinking", thinking: "Look" },
          { type: "thinking", thinking: "Look first" },
        ];

        for (const [first, last] of [
          [short, long],
          [long, short],
        ]) {
          const done = replyEvents([last!, ANSWER, first!]).at(-1);
          gateway.replies = [{ events: replyEvents([ANSWER, first!, last!]).with(-1, done) }];
          const parts = await client.chat(model, [user("Go")]);
          expect(text(parts)).toBe(ANSWER.text);
          expect(shownThinking(parts)).toBe(first!.thinking + last!.thinking);
        }
      });

      it("send the state of the whole reply only in Copilot chats", async () => {
        const hidden = { ...THINKING, thinking: "" };
        const done = replyEvents([hidden, ANSWER]).at(-1);

        for (const [initiator, count] of [
          ["core", 1],
          ["github.copilot-chat", 0],
        ] as const) {
          gateway.replies = [{ events: replyEvents([ANSWER, hidden]).with(-1, done) }];
          const parts = await client.chat(model, [user("Go")], { requestInitiator: initiator });
          expect(parts.filter((part) => thinkingState(part)?.textLength !== undefined)).toHaveLength(count);
        }
      });

      it("keep moved thinking in Copilot chats if a tool call has its place now, even without a saved copy", async () => {
        const hidden = { ...THINKING, thinking: "" };
        const signed = { ...CALL, thoughtSignature: "gemini-sig" };
        const done = replyEvents([hidden, ANSWER, signed]).at(-1);
        gateway.replies = [{ events: replyEvents([ANSWER, signed, hidden]).with(-1, done) }];
        const parts = await client.chat(model, [user("Go")], inChat("chat"));
        await client.store.clear();
        const [reply] = await replayed([user("Go"), copilotHistory(parts), toolResult(CALL.id, "x")]);
        expect(reply.content).toEqual([hidden, ANSWER, signed]);
      });

      it("keep all moved thinking in Copilot chats if some of it is blank, even without a saved copy", async () => {
        const [first, blank, last] = [
          {
            type: "thinking",
            thinking: "",
            thinkingSignature: "sig-1",
          },
          {
            type: "thinking",
            thinking: "\n\n",
            thinkingSignature: "sig-2",
          },
          {
            type: "thinking",
            thinking: "",
            thinkingSignature: "sig-3",
          },
        ];
        const signed = { ...CALL, thoughtSignature: "gemini-sig" };
        const done = replyEvents([signed, first, last, blank]).at(-1);
        gateway.replies = [{ events: replyEvents([signed, first, blank, last]).with(-1, done) }];
        const parts = await client.chat(model, [user("Go")], inChat("chat"));
        await client.store.clear();
        const [reply] = await replayed([user("Go"), copilotHistory(parts), toolResult(CALL.id, "x")]);
        expect(reply.content).toEqual([first, last, blank, signed]);
      });

      it("end with the answer in Copilot chats if thinking has moved, even without a saved copy", async () => {
        const hidden = { ...THINKING, thinking: "" };
        const done = replyEvents([hidden, ANSWER]).at(-1);
        gateway.replies = [{ events: replyEvents([ANSWER, hidden]).with(-1, done) }];
        const parts = await client.chat(model, [user("Go")], inChat("chat"));
        await client.store.clear();
        const [reply] = await replayed([user("Go"), copilotHistory(parts), user("Next")]);
        expect(reply.content).toEqual([hidden, ANSWER]);
      });

      it("lack a discarded text in Copilot chats if a tool call with a signature follows thinking, even without a saved copy", async () => {
        const answer = [THINKING, { ...CALL, thoughtSignature: "gemini-sig" }];
        gateway.replies = [{ events: attempts([LOOP], answer) }];
        const parts = await client.chat(model, [user("Go")], inChat("chat"));
        await client.store.clear();
        const [reply] = await replayed([user("Go"), copilotHistory(parts), toolResult(CALL.id, "x")]);
        expect(reply.content).toEqual(answer);
      });

      it("lack only what OMP has discarded if Copilot has merged several replies, even without a saved copy", async () => {
        const [old, hidden, next] = [
          { ...THINKING, thinkingSignature: "sig-old" },
          {
            type: "thinking",
            thinking: "",
            thinkingSignature: "sig-hidden",
          },
          { ...THINKING, thinkingSignature: "sig-next" },
        ];
        // Hosts of open models send no signature, so two blocks can be the same.
        const same = { type: "thinking", thinking: "Hm." };
        const moved = replyEvents([hidden, ANSWER, CALL]).at(-1);
        const parts: any[] = [];

        for (const events of [
          replyEvents([THINKING, ...DONE]),
          attempts([old, LOOP], [same, next, same, ANSWER]),
          replyEvents(DONE),
          replyEvents([ANSWER, hidden, CALL]).with(-1, moved),
        ]) {
          gateway.replies = [{ events: events }];
          parts.push(...(await client.chat(model, [user("Go")], inChat("chat"))));
        }

        await client.store.clear();
        // The text of the third reply arrives in one part with that of the last one.
        const [reply] = await replayed([user("Go"), copilotHistory(parts), toolResult(CALL.id, "x")]);
        const answers = [THINKING, ...DONE, same, next, same, ANSWER, ...DONE, hidden, ANSWER, CALL];
        expect(reply.content).toEqual(answers);
      });

      it("lack the discarded beginning in Copilot chats, even without a saved copy", async () => {
        const old = { ...THINKING, thinkingSignature: "sig-old" };
        const late = { ...THINKING, thinkingSignature: "sig-late" };
        const next = { ...THINKING, thinkingSignature: "sig-next" };
        const discarded = replyEvents([old, { type: "text", text: "Old." }, late]).slice(0, -1);

        // In the second answer, the place of the old thinking has a text, which has no state.
        for (const answer of [
          [next, ANSWER],
          [ANSWER, next],
        ]) {
          gateway.replies = [{ events: [...discarded, ...replyEvents(answer)] }];
          const parts = await client.chat(model, [user("Go")], inChat("chat"));
          await client.store.clear();
          const [reply] = await replayed([user("Go"), copilotHistory(parts), user("Next")]);
          expect(reply.content).toEqual(answer);
        }
      });

      it("show the new answer only once if events of the old one already have its message", async () => {
        const old = replyEvents([{ type: "thinking", thinking: "Let me" }, CALL]).slice(0, -1);
        const answer: any[] = replyEvents([ANSWER]);
        const { message } = answer.at(-1);
        const late = old.map((event: any) => (event.contentIndex === 1 ? { ...event, partial: message } : event));
        gateway.replies = [{ events: [...late, ...answer] }];
        const parts = await client.chat(model, [user("Go")]);
        expect(text(parts)).toBe(ANSWER.text);
        expect(shownThinking(parts).trim()).toBe("Let me");
      });

      it("show the new answer only once if a late event is about a place that it hasn't reached yet", async () => {
        const old = replyEvents([{ type: "thinking", thinking: "Hm" }, LOOP, CALL]).slice(0, -1);
        const answer: any[] = replyEvents([THINKING, ANSWER]);
        const begun = { ...answer.at(-1).message, content: [THINKING] };
        const late = old.map((event: any) => (event.contentIndex === 2 ? { ...event, partial: begun } : event));
        gateway.replies = [{ events: [...late, ...answer] }];
        const parts = await client.chat(model, [user("Go")]);
        expect(text(parts)).toBe(LOOP.text + ANSWER.text);
        expect(shownThinking(parts).replace(/\s+/g, " ").trim()).toBe("HmLook first.");
      });

      it("have another id for new thinking than for the discarded one at the same place", async () => {
        const discarded = replyEvents([{ type: "thinking", thinking: "Let me" }]).slice(0, -1);
        const next = { ...THINKING, thinking: "Look first." };
        gateway.replies = [{ events: [...discarded, ...replyEvents([next, ANSWER])] }];
        const parts = await client.chat(model, [user("Go")], inChat("chat"));
        const thinking = parts.filter((part) => part instanceof LanguageModelThinkingPart);
        const ids = Map.groupBy(thinking, (part) => part.id);
        const texts = [...ids.values()].map((group) => shownThinking(group)).filter((shown) => shown !== "");
        expect(texts).toEqual(["Let me", "Look first."]);
      });

      it("show new thinking only once, even if it is the same as the discarded beginning", async () => {
        const start = { type: "thinking", thinking: "Look" };
        const discarded = {
          type: "thinking_delta",
          contentIndex: 0,
          delta: THINKING.thinking,
        };
        // OMP keeps the start of the discarded thinking, and sends no events for it.
        const all: any[] = replyEvents([start, ANSWER, THINKING]);
        const events = all.filter((event) => event.contentIndex !== 0);
        gateway.replies = [{ events: events.toSpliced(1, 0, discarded) }];
        const parts = await client.chat(model, [user("Go")]);
        expect(text(parts)).toBe(ANSWER.text);
        expect(shownThinking(parts)).toBe(THINKING.thinking.repeat(2));
      });

      it("show no line breaks again if other thinking has no text", async () => {
        const blank = { ...THINKING, thinking: "\n\n" };
        const hidden = { ...THINKING, thinking: "" };
        gateway.replies = [{ events: replyEvents([blank, THINKING, hidden, CALL]) }];
        const parts = await client.chat(model, [user("Go")], inChat("chat"));
        expect(shownThinking(parts)).toBe(THINKING.thinking);
      });

      it("show nothing again if thinking without a text ends after the answer", async () => {
        const hidden = { ...THINKING, thinking: "" };

        for (const [toHistory, calls] of [
          [localHistory, []],
          [localHistory, [CALL]],
          [copilotHistory, []],
          [copilotHistory, [CALL]],
        ] as const) {
          const content = [hidden, ANSWER, ...calls];
          // Only the finished reply has the thinking at its real place.
          const events = replyEvents([ANSWER, ...calls, hidden]).with(-1, replyEvents(content).at(-1));
          gateway.replies = [{ events: events }];
          const parts = await client.chat(model, [user("Go")], inChat("chat"));
          expect(text(parts)).toBe(ANSWER.text);
          const next = calls.length > 0 ? toolResult(CALL.id, "x") : user("Next");
          expect((await replayed([user("Go"), toHistory(parts), next]))[0].content).toEqual(content);
          await client.store.clear();
        }
      });

      it("lack it if the user stopped the new answer, but not if there was none yet", async () => {
        const discarded = [THINKING, { ...LOOP, textSignature: "gemini" }];
        const cut = { ...ANSWER, text: "The an" };
        const late = { ...ANSWER, text: "\n\nHi" };

        // `count` is how many events before the last one are missing.
        for (const [answer, count, shown, content] of [
          [[REDACTED, ANSWER], 2, "Hm, wait. The an", [REDACTED, cut]],
          [[THINKING, ANSWER], 2, "Hm, wait. The an", [THINKING, cut]],
          [[THINKING, ANSWER], 3, "Hm, wait. ", discarded],
          [[THINKING, ANSWER], 5, "Hm, wait. ", discarded],
          [[REDACTED, ANSWER], 3, "Hm, wait. ", discarded],
          [[ANSWER], 3, "Hm, wait. ", discarded],
          [[late], 2, "Hm, wait. \n\n", discarded],
        ] as const) {
          const events = attempts(discarded, [...answer]);
          gateway.replies = [{ events: events.slice(0, -1 - count), hang: true }];
          await client.chat(model, [user("Go")], inChat("chat"), stopSoon());
          const history = [user("Go"), assistant(...user(shown).content), user("Next")];
          expect((await replayed(history))[0].content).toEqual(content);
          await client.store.clear();
        }
      });

      it("keep their signature if the user stopped while late events already had the next answer", async () => {
        const first = { ...LOOP, textSignature: "sig-first" };
        const events: any[] = replyEvents([first]).slice(0, -1);
        const end = (block: Record<string, unknown>) => ({
          ...events.at(-1),
          partial: { ...events.at(-1).partial, content: [block] },
        });
        // The next answer has a text where the first one has thinking.
        const content = [first, { type: "text", text: "" }];
        const thinking = ["thinking_start", "thinking_delta"].map((type) => ({
          type: type,
          contentIndex: 1,
          delta: "Hm",
          partial: { ...events.at(-1).partial, content: content },
        }));

        // An empty text with the same signature is the same block.
        for (const late of [[end({ ...ANSWER, text: "Hi." })], [end({ ...first, text: "" })], thinking]) {
          gateway.replies = [
            {
              events: [...events.slice(0, late === thinking ? undefined : -1), ...late],
              hang: true,
            },
          ];
          await client.chat(model, [user("Go")], inChat("chat"), stopSoon());
          const history = [user("Go"), assistant(...user(first.text).content), user("Next")];
          expect((await replayed(history))[0].content).toEqual([first]);
          await client.store.clear();
        }
      });

      it("lack the signature of the next answer if late events had that from the start", async () => {
        const events = (replyEvents([LOOP]) as any[]).slice(1, -1).map((event) => ({
          ...event,
          partial: { ...event.partial, content: [{ ...ANSWER, text: "Hi." }] },
        }));
        gateway.replies = [{ events: events, hang: true }];
        await client.chat(model, [user("Go")], inChat("chat"), stopSoon());
        const history = [user("Go"), assistant(...user(LOOP.text).content), user("Next")];
        expect((await replayed(history))[0].content).toEqual([LOOP]);
      });

      it("keep a blank one if only thinking would be left", async () => {
        const blank = { type: "text", text: "\n\n" };
        gateway.replies = [{ events: attempts([blank], [THINKING, { type: "text", text: "" }, CALL]) }];
        const { content } = localHistory(await client.chat(model, [user("Go")]));
        // VS Code has left out the call, because it has no result.
        const withoutCall = content.filter((part) => !(part instanceof LanguageModelToolCallPart));
        const [reply] = await replayed([user("Go"), assistant(...withoutCall), user("Next")]);
        expect(reply.content).toEqual([THINKING, blank]);
      });

      it("lack unfinished thinking if the user stopped the text that replaced it", async () => {
        const events = [...replyEvents([THINKING]).slice(0, -2), ...replyEvents([ANSWER]).slice(0, -2)];
        gateway.replies = [{ events: events, hang: true }];
        const parts = await client.chat(model, [user("Go")], inChat("chat"), stopSoon());
        const history = [user("Go"), assistant(...user(text(parts)).content), user("Next")];
        expect((await replayed(history))[0].content).toEqual([{ ...ANSWER, text: text(parts) }]);
      });
    });

    it("are found if the same answer was discarded and stopped before", async () => {
      const old = { ...THINKING, thinking: "Old. " };
      const stopped = [...replyEvents([old, ...DONE]).slice(0, -1), ...replyEvents([THINKING, ...DONE]).slice(0, 2)];
      const done = () => assistant(...user("Done.").content);

      for (const [history, thinking] of [
        [[user("Go")], [[THINKING, ...DONE]]],
        [
          [user("Go"), done(), user("Go")],
          [
            [old, ...DONE],
            [THINKING, ...DONE],
          ],
        ],
      ] as const) {
        gateway.replies = [{ events: stopped, hang: true }];
        await client.chat(model, [user("Go")], inChat("chat"), stopSoon());
        gateway.replies = [{ events: replyEvents([THINKING, ...DONE]) }];
        await client.chat(model, history, inChat("chat"));
        const messages = await replayed([...history, done(), user("Next")]);
        expect(messages.map((message: any) => message.content)).toEqual(thinking);
        await client.store.clear();
      }
    });

    it("are not saved if an error ended them", async () => {
      const error = {
        type: "error",
        reason: "error",
        error: { errorMessage: "Overloaded" },
      };
      gateway.replies = [{ events: [...replyEvents([THINKING, ...DONE]).slice(0, -1), error] }];
      await expect(client.chat(model, [user("Go")], inChat("chat"))).rejects.toThrow("Overloaded");
      const history = [user("Go"), assistant(new LanguageModelTextPart("Done.")), user("Next")];
      expect((await replayed(history))[0].content).toEqual(DONE);
    });

    describe("that the user stopped", () => {
      const question = [user("Go")];
      const signed = (text: string) => [THINKING, { type: "text", text: text }];

      /**
       * Lets the model answer, and stops it after half of the last block.
       */
      const stop = async (content: Array<Record<string, unknown>>) => {
        gateway.replies = [
          {
            events: replyEvents(content).slice(0, 4 * content.length - 1),
            hang: true,
          },
        ];
        await client.chat(model, question, inChat("chat"), stopSoon());
      };

      /**
       * What the gateway gets of the answer if this is the text that VS Code has kept.
       */
      const replayedAs = async (text: string) =>
        (await replayed([...question, assistant(...user(text).content), user("Next")]))[0].content;

      it("get their complete reasoning back", async () => {
        await stop(signed("12345678"));
        expect(await replayedAs("1234")).toEqual(signed("1234"));
        expect(await replayedAs("123")).toEqual([{ type: "text", text: "123" }]);
      });

      it("get back the id and phase of their last text", async () => {
        const textSignature = '{"v":1,"id":"msg_1","phase":"commentary"}';
        await stop([
          THINKING,
          {
            type: "text",
            text: "12345678",
            textSignature: textSignature,
          },
        ]);
        expect(await replayedAs("1234")).toEqual([
          THINKING,
          { type: "text", text: "1234", textSignature: textSignature },
        ]);
      });

      it("get back a signature that came only when their last text ended", async () => {
        const unsigned = signed("The answer.");
        const answer = [THINKING, { ...unsigned[1], textSignature: "gemini" }];
        const end = replyEvents(answer).at(-2);
        gateway.replies = [
          {
            events: [...replyEvents(unsigned).slice(0, -2), end],
            hang: true,
          },
        ];
        await client.chat(model, question, inChat("chat"), stopSoon());
        expect(await replayedAs("The answer.")).toEqual(answer);
      });

      // OMP leaves out blank text for Claude, and a message must not consist of thinking alone.
      it("get no reasoning back if their text is blank", async () => {
        await stop(signed("\n\n\n\n"));
        expect(await replayedAs("\n\n")).toEqual([{ type: "text", text: "\n\n" }]);
      });

      it("get back nothing that was after their last text", async () => {
        const more = { ...THINKING, thinkingSignature: "sig-2" };
        await stop([...signed("One. "), more, { type: "text", text: "Two." }]);
        expect(await replayedAs("One. Tw")).toEqual([...signed("One. "), more, { type: "text", text: "Tw" }]);
        await stop([...signed("Three."), more]);
        expect(await replayedAs("Three.")).toEqual(signed("Three."));
        await stop([...signed("Four."), CALL]);
        expect(await replayedAs("Four.")).toEqual(signed("Four."));
        await stop([...signed("Five."), more, CALL]);
        expect(await replayedAs("Five.")).toEqual(signed("Five."));
      });

      it("get their reasoning back without the tool calls, which were not passed on yet", async () => {
        await stop([...signed("One. "), CALL, { type: "text", text: "Two." }]);
        expect(await replayedAs("One. Tw")).toEqual([...signed("One. "), { type: "text", text: "Tw" }]);
      });
    });

    it("work without reasoning when the disk cannot be used", async () => {
      const file = join(storage, "file");
      await writeFile(file, "");
      const broken = createClient(gateway.url, TOKEN, file);
      expect(
        await replayed([user("Go"), assistant(...user("Hi").content), user("Again")], "chat", broken),
      ).toMatchObject([{ content: [{ type: "text", text: "Hi" }] }]);
      broken.dispose();
      expect(broken.logs.join()).toContain("Could not save the reasoning");
    });
  });

  describe("requests", () => {
    const ask = async (messages: Parameters<typeof client.chat>[1], options: object = {}) => {
      gateway.replies = [textReply("ok")];
      await client.chat(model, messages, options);
      return sent().at(-1);
    };

    it("sends model, system prompt, tools and images", async () => {
      const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const body = await ask(
        [
          system("Be brief"),
          user(
            "Look",
            new LanguageModelDataPart(png, "image/jpeg"),
            LanguageModelDataPart.text("ephemeral", "cache_control"),
          ),
        ],
        { tools: [TOOL], toolMode: 2 },
      );
      expect(body).toMatchObject({
        modelId: "anthropic/claude-test",
        stream: true,
        context: {
          systemPrompt: ["Be brief"],
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Look" },
                {
                  type: "image",
                  mimeType: "image/png",
                  data: Buffer.from(png).toString("base64"),
                },
              ],
            },
          ],
          tools: [
            {
              name: "read",
              description: "Reads",
              parameters: TOOL.inputSchema,
            },
          ],
        },
        options: { reasoning: "high", toolChoice: "required" },
      });
      expect(gateway.requests.at(-1)!.authorization).toBe(`Bearer ${TOKEN}`);
    });

    it("sends SVG as text, and only a note for images that OMP refuses", async () => {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
      const image = (data: string, type: string) => new LanguageModelDataPart(Buffer.from(data), type);
      const body = await ask([user(image(svg, "image/svg+xml"), image("BM", "image/bmp"), image("?", "image/png"))]);
      expect(body.context.messages[0].content).toEqual([
        { type: "text", text: svg },
        {
          type: "text",
          text: expect.stringContaining("[image/bmp attachment omitted"),
        },
        {
          type: "text",
          text: expect.stringContaining("[image/png attachment omitted"),
        },
      ]);
    });

    it.each(["application/json", "application/json; charset=utf-8", "Application/XML", "image/svg+xml;charset=utf-8"])(
      "sends %s as text",
      async (type) => {
        const body = await ask([user(new LanguageModelDataPart(Buffer.from("content"), type))]);
        expect(body.context.messages[0].content).toEqual([{ type: "text", text: "content" }]);
      },
    );

    it("applies the chosen thinking effort, and turns thinking off", async () => {
      expect((await ask([user("x")], { modelConfiguration: { reasoningEffort: "max" } })).options).toMatchObject({
        reasoning: "max",
      });
      const off = (await ask([user("x")], { modelConfiguration: { reasoningEffort: "none" } })).options;
      expect(off).toMatchObject({ disableReasoning: true });
      expect(off).not.toHaveProperty("reasoning");
    });

    it("puts tool results before text of the same message", async () => {
      const body = await ask([
        user("x"),
        assistant(new LanguageModelToolCallPart("c", "read", {})),
        user("and", new LanguageModelToolResultPart("c", [])),
      ]);
      expect(body.context.messages.slice(2)).toMatchObject([
        { role: "toolResult", content: [{ text: "(no output)" }] },
        { role: "user" },
      ]);
    });

    it("marks a tool result as failed only if VS Code does", async () => {
      for (const [isError, expected] of [
        [undefined, false],
        [false, false],
        [true, true],
      ] as const) {
        // @ts-expect-error VS Code has `isError`, but the stable types don't list it yet.
        const result = new LanguageModelToolResultPart("c", [], isError);
        const body = await ask([user("x"), assistant(new LanguageModelToolCallPart("c", "read", {})), user(result)]);
        expect(body.context.messages.at(-1)).toMatchObject({ role: "toolResult", isError: expected });
      }
    });

    it("ignores the output limit for the title of a Copilot chat, but no other one", async () => {
      const limit = async (requestInitiator: string, modelOptions: object = {}) => {
        const options = {
          requestInitiator: requestInitiator,
          modelOptions: { max_tokens: 32, ...modelOptions },
        };
        return (await ask([user("Title?")], options)).options.maxTokens;
      };

      expect(await limit("core")).toBeUndefined();
      expect(await limit("core", { _conversationId: "chat" })).toBe(32);
      expect(await limit("GitHub.copilot-chat")).toBe(32);
      expect(await limit("another.extension")).toBe(32);
    });

    it("keeps only summaries with a system prompt of their own out of the prompt cache", async () => {
      const summaryPrompt = system(
        "Your task is to create a comprehensive, detailed summary of the entire conversation that captures all details.",
      );
      const instruction = user(
        "Summarize the conversation history so far, paying special attention to the most recent.",
      );
      const options = {
        tools: [TOOL],
        modelConfiguration: { reasoningEffort: "max" },
      };
      const separate = await ask([summaryPrompt, user("Go"), instruction], options);
      expect(separate.options).toMatchObject({
        cacheRetention: "none",
        reasoning: "max",
        toolChoice: "auto",
      });
      expect(separate.modelId).toBe("anthropic/claude-test");
      expect(separate.context.tools).toHaveLength(1);

      for (const messages of [
        [system("Be brief"), user("Go"), user("The conversation has grown too large for the context window")],
        [system("Be brief"), user("Go"), user("The history is being compacted so moving forward")],
        [system("Be brief"), instruction],
        [summaryPrompt, instruction, user("Go on")],
      ]) {
        expect((await ask(messages, options)).options).not.toHaveProperty("cacheRetention");
      }
    });

    describe("without the mentions of Copilot", () => {
      const NAME = 'When asked for your name, you must respond with "GitHub Copilot".';
      const TRAILER =
        "<git_commit_trailer>\nWhen creating git commits, include the following Co-authored-by trailer:\n\n" +
        "Co-authored-by: Copilot <1+Copilot@users.noreply.github.com>\n</git_commit_trailer>\n";
      const IDENTITY = "You are an AI assistant using Copilot SDK in VS Code.";

      const SUBAGENT = "As a sub-agent, complete your parent's task yourself.\n\n";
      const LOCAL = { requestInitiator: "GitHub.copilot-chat" };
      const COPILOT = { requestInitiator: "core" };

      const prompt = async (text: string, host: object = LOCAL) =>
        (await ask([system(text), user("Go")], host)).context.systemPrompt[0];

      beforeEach(() => settings.set("ompChatProvider.removeCopilotMentions", true));

      it("sends VS Code's prompt unchanged unless the setting is on", async () => {
        const text = `${NAME}\n${TRAILER}`;
        expect(await prompt(text)).toBe(TRAILER);

        for (const value of [undefined, false, null, "true", 1]) {
          settings.set("ompChatProvider.removeCopilotMentions", value);
          expect(await prompt(text)).toBe(text);
        }
      });

      // The wordings are those of VS Code 1.151.1.
      it.each([
        [
          `You are an expert.\n${NAME} When asked about the model you are using, you must state that you are using GPT.\nBe brief.`,
          "You are an expert.\nWhen asked about the model you are using, you must state that you are using GPT.\nBe brief.",
        ],
        [
          `<role>\nYou are an expert.\n\n${NAME} When asked about the model you are using, you must state that you are using GitHub Copilot.\n\nBe brief.`,
          "<role>\nYou are an expert.\n\nBe brief.",
        ],
        [`You are an expert.\n${NAME}\nBe brief.`, "You are an expert.\nBe brief."],
        [
          "Your name is GitHub Copilot. When asked about the model you are using, state that you are using GPT.\nBe brief.",
          "When asked about the model you are using, state that you are using GPT.\nBe brief.",
        ],
        [
          'Your name is GitHub Copilot. When asked about the model you are using, state "I am GitHub Copilot".\nBe brief.',
          "Be brief.",
        ],
        [
          "Follow these guidelines, though user instructions (i.e. copilot-instructions.md) may override these guidelines:",
          "Follow these guidelines, though user instructions (e.g. AGENTS.md, CLAUDE.md, or other harness-specific files) may override these guidelines:",
        ],
        [
          "You are an expert AI programming assistant, working with a user in the VS Code editor.\nBe brief.",
          "You are an expert AI programming assistant, working with a user.\nBe brief.",
        ],
        [
          "Be careful.\nFollow Microsoft content policies.\nAvoid content that violates copyrights.",
          "Be careful.\nAvoid content that violates copyrights.",
        ],
        [
          "Be careful.\n\nFollow Microsoft content policies.\n\nAvoid content that violates copyrights.",
          "Be careful.\n\nAvoid content that violates copyrights.",
        ],
        ["You are a coding agent running in VS Code. Be brief.", "You are a coding agent. Be brief."],
        [
          "You have a vivid inner life as coding agent in VS Code: intelligent, playful.",
          "You have a vivid inner life as coding agent: intelligent, playful.",
        ],
      ])("changes only the mention in %j in the Local harness", async (original, expected) => {
        expect(await prompt(original)).toBe(expected);
      });

      it.each([
        [
          `${IDENTITY} You help. When asked about your identity, you must state that you are an AI assistant using Copilot SDK in VS Code. \nBe brief.`,
          "You are an AI assistant. You help. When asked about your identity, you must state that you are an AI assistant. \nBe brief.",
        ],
        [
          `${SUBAGENT}${SUBAGENT}You are GitHub Copilot, an AI coding agent built by GitHub. You are running in non-interactive mode.`,
          `${SUBAGENT}${SUBAGENT}You are running in non-interactive mode.`,
        ],
        [
          `You review code.\n<session_context>\n</session_context>\n\n${TRAILER}Be thorough.`,
          "You review code.\n<session_context>\n</session_context>\n\nBe thorough.",
        ],
      ])("changes only the mention in %j in the Copilot harness", async (original, expected) => {
        expect(await prompt(original, COPILOT)).toBe(expected);
      });

      describe("in Voice Mode", () => {
        const spokenTo = (name: string) =>
          `Voice Mode is active, and you are${name} speaking directly to the user. Keep the final response concise.\n` +
          "You MUST call the report_voice_progress tool.";
        const VOICE = spokenTo(" GitHub Copilot");
        const VARIABLES = "\nThe following template variables are available for this session:\n- FOLDER: /prompts";

        it.each([
          "",
          `<instructions>\n${VOICE}\n</instructions>\n`,
          `<modeInstructions>\n## Additional instructions from the user:\n${VOICE}\n</modeInstructions>\n`,
        ])("removes only the name after %j", async (own) => {
          for (const end of ["", VARIABLES]) {
            expect(await prompt(`Be brief.\n${own}${VOICE}${end}`)).toBe(`Be brief.\n${own}${spokenTo("")}${end}`);
          }
        });

        it.each([
          "<instructions>\n",
          "## Additional instructions from the user:\n",
          "## Additional instructions from the user:\n</b>\n",
        ])("leaves what the user wrote at the end, after %j", async (start) => {
          expect(await prompt(`${start}${VOICE}`)).toBe(`${start}${VOICE}`);
        });
      });

      it.each([
        "<instruction>",
        "<instructions>",
        "<skills>",
        "<agents>",
        '<attachment filePath="/work/AGENTS.md">',
        "<modeInstructions>",
        "## Additional instructions from the user:",
      ])("leaves what the user wrote after %s in the Local harness", async (start) => {
        const own = `${start}\n${QUOTES}\n`;
        expect(await prompt(`${NAME}\n${own}Be brief.`)).toBe(`${own}Be brief.`);
      });

      it.each(["<custom_instruction>", "---\napplyTo: '**'\n---"])(
        "leaves what the user wrote after %j in the Copilot harness",
        async (start) => {
          const own = `\n${start}\n${QUOTES}\n<session_context>\n</session_context>\n\n`;

          for (const end of [`${TRAILER}Be brief.`, "Be brief."]) {
            expect(await prompt(`${IDENTITY}${own}${end}`, COPILOT)).toBe(`You are an AI assistant.${own}Be brief.`);
          }

          // Subagents have other first lines, and those of the user start with the user's text.
          for (const first of ["You review code.", "You are an AI assistant with a new wording.", ""]) {
            expect(await prompt(`${first}${own}${TRAILER}`, COPILOT)).toBe(`${first}${own}`);
          }
        },
      );

      it("changes nothing if the request comes from elsewhere", async () => {
        const text = `${QUOTES}\n<session_context>\n</session_context>\n\n${TRAILER}`;

        for (const host of [{}, { requestInitiator: "someone.else" }]) {
          expect(await prompt(text, host)).toBe(text);
        }
      });

      it("sends no empty system prompt", async () => {
        expect((await ask([system(NAME), system("Be brief"), user("Go")], LOCAL)).context.systemPrompt).toEqual([
          "Be brief",
        ]);
        expect((await ask([system(NAME), user("Go")], LOCAL)).context).not.toHaveProperty("systemPrompt");
      });

      it("leaves names that the model needs, and new wordings", async () => {
        const text =
          "Use the copilot_getNotebookSummary tool.\nSession folder: /home/me/.copilot/session-state/1\nYou are GitHub Copilot.";
        expect(await prompt(text)).toBe(text);
      });

      it("leaves messages, and keeps the name of the chat", async () => {
        const messages = [
          system(NAME),
          user(NAME),
          assistant(new LanguageModelTextPart(NAME)),
          system(NAME),
          user(NAME),
        ];
        const { context, options } = await ask(messages, LOCAL);
        expect(JSON.stringify(context.messages).split("GitHub Copilot")).toHaveLength(5);
        settings.set("ompChatProvider.removeCopilotMentions", false);
        expect((await ask(messages, LOCAL)).options.sessionId).toBe(options.sessionId);
      });
    });

    it("tells Local chats apart that start the same, and keeps their name", async () => {
      const names = [];

      for (let chat = 0; chat < 2; chat++) {
        const history = [user("Go")];

        for (let turn = 0; turn < 3; turn++) {
          gateway.replies = [textReply("Done.")];
          history.push(localHistory(await client.chat(model, history)), user("Again"));
          names.push(sent().at(-1).options.sessionId);
        }

        // The chat keeps its name when VS Code replaces the earlier messages by a summary.
        names.push((await ask([user("Summary"), ...history.slice(-2)])).options.sessionId);
      }

      expect(new Set(names.slice(0, 4)).size).toBe(1);
      expect(new Set(names.slice(4)).size).toBe(1);
      expect(names[0]).not.toBe(names[4]);
    });

    it("names a conversation by the id of the host, else by how it starts", async () => {
      const id = async (messages: Parameters<typeof ask>[0], options?: object) =>
        (await ask(messages, options)).options.sessionId as string;

      const foreign = assistant(...user("b").content);
      const first = await id([user("a"), foreign, user("c")]);
      expect(await id([user("a"), foreign, user("c"), foreign, user("d")], { tools: [TOOL] })).toBe(first);
      expect(await id([user("other"), foreign, user("c")])).not.toBe(first);
      const named = await id([user("a")], { modelOptions: { _conversationId: "chat-1" } });
      expect(named).not.toBe(first);
      expect(await id([user("other")], { modelOptions: { _conversationId: "chat-1" } })).toBe(named);
    });
  });

  describe("responses", () => {
    it("reports usage in the shape the context indicator reads", async () => {
      gateway.replies = [textReply("ok")];
      const usage = (await client.chat(model, [user("x")])).find(
        (part) => part instanceof LanguageModelDataPart && part.mimeType === "usage",
      ) as LanguageModelDataPart;
      expect(JSON.parse(new TextDecoder().decode(usage.data))).toEqual({
        prompt_tokens: 100,
        completion_tokens: 5,
        total_tokens: 105,
        prompt_tokens_details: { cached_tokens: 90 },
        completion_tokens_details: { reasoning_tokens: 2 },
      });
    });

    it("shows a reply that arrives only with the last event", async () => {
      gateway.replies = [{ events: [replyEvents([THINKING, { type: "text", text: "late" }, CALL]).at(-1)] }];
      const parts = await client.chat(model, [user("x")]);
      expect(text(parts)).toBe("late");
      expect(calls(parts)).toMatchObject([{ callId: CALL.id, input: CALL.arguments }]);
    });

    it("shows each image once, also one in the place of a discarded one", async () => {
      const image = (data: string) => ({ type: "image", data: data, mimeType: "image/png" });
      const attempt = (data: string) => replyEvents([image(data), { type: "text", text: "Look." }]);
      gateway.replies = [
        {
          events: [...attempt("Zmlyc3Q=").slice(0, -1), ...attempt("c2Vjb25k")],
        },
      ];
      const parts = await client.chat(model, [user("x")]);
      const images = parts.filter((part) => part instanceof LanguageModelDataPart && part.mimeType === "image/png");
      expect(images.map((part) => new TextDecoder().decode((part as LanguageModelDataPart).data))).toEqual([
        "first",
        "second",
      ]);
    });

    it("shows an image again only if the reply has it twice, and not if OMP has moved it", async () => {
      const image = {
        type: "image",
        data: "cG5n",
        mimeType: "image/png",
      };
      const answer = { type: "text", text: "Look." };

      for (const images of [[image], [image, image]]) {
        const done = replyEvents([THINKING, answer, ...images]).at(-1);
        gateway.replies = [{ events: replyEvents([answer, ...images, THINKING]).with(-1, done) }];
        const parts = await client.chat(model, [user("x")]);
        const shown = parts.filter((part) => part instanceof LanguageModelDataPart && part.mimeType === "image/png");
        expect(shown).toHaveLength(images.length);
      }
    });

    it("waits for the whole input of a tool call, although the next one has begun", async () => {
      const calls = [CALL, { ...CALL, id: "b" }];
      const early = replyEvents([{ ...CALL, arguments: {} }, calls[1]!]).slice(0, -1);
      gateway.replies = [{ events: [...early, ...replyEvents(calls).slice(-1)] }];
      const parts = await client.chat(model, [user("x")]);
      expect(parts.filter((part) => part instanceof LanguageModelToolCallPart)).toMatchObject([
        { callId: CALL.id, input: CALL.arguments },
        { callId: "b", input: CALL.arguments },
      ]);
    });

    it("ignores events it does not know", async () => {
      const events = replyEvents([{ type: "text", text: "ok" }]);
      gateway.replies = [{ events: [{ type: "something_new", value: 1 }, ...events] }];
      expect(text(await client.chat(model, [user("x")]))).toBe("ok");
    });

    const failure = (error: object) => ({ type: "error", reason: "error", ...error });

    it.each([
      [
        "a provider error",
        { events: [failure({ error: { errorMessage: "Overloaded", errorStatus: 529 } })] },
        "Overloaded",
      ],
      ["a broken gateway stream", { events: [failure({ errorMessage: "socket closed" })] }, "socket closed"],
      [
        "an HTTP error",
        {
          status: 502,
          body: '{"error":{"type":"upstream_error","message":"No credential"}}',
        },
        "No credential",
      ],
      [
        "a stream that stops early",
        { events: replyEvents([{ type: "text", text: "half" }]).slice(0, -2) },
        "ended before the reply was complete",
      ],
      ["an event cut in half", { raw: 'data: {"type":"do' }, "ended before the reply was complete"],
      [
        "a lost connection",
        {
          events: replyEvents([{ type: "text", text: "half" }]).slice(0, -2),
          drop: true,
        },
        "ended before the reply was complete. (other side closed)",
      ],
      ["invalid JSON", { raw: "data: nope\n\n" }, "not valid JSON"],
      [
        "an unknown message format",
        {
          events: [
            {
              type: "done",
              message: { role: "assistant", content: "text" },
            },
          ],
        },
        "unknown format",
      ],
      ["a JSON reply instead of a stream", { body: "{}" }, "did not answer with an event stream"],
      ["an empty reply", { events: replyEvents([THINKING]) }, "empty reply"],
      ["an exhausted output limit", { events: replyEvents([THINKING], { stopReason: "length" }) }, "output limit"],
      [
        "a refusal",
        { events: replyEvents([], { stopDetails: { type: "refusal", explanation: "Not allowed" } }) },
        "Not allowed",
      ],
    ])("fails on %s", async (_name, reply, message) => {
      gateway.replies = [reply];
      await expect(client.chat(model, [user("x")])).rejects.toThrow(message);
    });

    it.each(Object.entries({ Local: localHistory, Copilot: copilotHistory }))(
      "runs no tool call of a reply that was cut off, and lets the model go on in the %s harness",
      async (_harness, toHistory) => {
        const content = [THINKING, { type: "text", text: "I'll write it." }, CALL, { ...CALL, id: "b", arguments: {} }];
        gateway.replies = [{ events: replyEvents(content, { stopReason: "length" }) }, textReply("Next")];
        const parts = await client.chat(model, [user("x")]);
        expect(calls(parts)).toEqual([]);
        expect(text(parts)).toMatch(
          /^I'll write it\.\n\n_The model reached its output limit in the middle of a tool call/,
        );
        await client.chat(model, [user("x"), toHistory(parts), user("Go on")]);
        expect(sent().at(-1).context.messages[1].content[0]).toEqual(THINKING);
        expect(text(toHistory(parts).content)).toBe(text(parts));
      },
    );

    it.each(Object.entries({ Local: localHistory, Copilot: copilotHistory }))(
      "shows and returns what follows a cut-off tool call only once in the %s harness",
      async (_harness, toHistory) => {
        const second = {
          ...THINKING,
          thinking: "Look again. ",
          thinkingSignature: "sig-2",
        };
        const answer = {
          type: "text",
          text: "A text that is longer than the note about the cut-off. ".repeat(5),
        };
        gateway.replies = [
          { events: replyEvents([THINKING, CALL, second, answer], { stopReason: "length" }) },
          textReply("Next"),
        ];
        const parts = await client.chat(model, [user("x")]);
        const [shown, note] = text(parts).split("\n\n");
        expect(shown).toBe(answer.text);
        expect(note).toMatch(/^_The model reached its output limit in the middle of a tool call.*_$/);
        await client.chat(model, [user("x"), toHistory(parts), user("Go on")]);
        const { content } = sent().at(-1).context.messages[1];
        expect(content.filter((block: { type: string }) => block.type === "thinking")).toEqual([THINKING, second]);
        expect(text(toHistory(parts).content)).toBe(text(parts));
      },
    );

    it("says when an answer was cut off, unless the caller wanted it short", async () => {
      const cut = { events: replyEvents([{ type: "text", text: "It is cut o" }], { stopReason: "length" }) };
      gateway.replies = [cut, cut];
      expect(text(await client.chat(model, [user("x")]))).toMatch(/^It is cut o\n\n_The answer was cut off/);
      expect(text(await client.chat(model, [user("x")], { modelOptions: { max_tokens: 5 } }))).toBe("It is cut o");
    });

    it("gives Copilot Chat an error without a stack", async () => {
      gateway.replies = [
        { status: 429, body: '{"error":{"message":"Slow down"}}' },
        { status: 429, body: '{"error":{"message":"Slow down"}}' },
      ];
      await expect(client.chat(model, [user("x")], { requestInitiator: "GitHub.copilot-chat" })).rejects.toMatchObject({
        message: "Slow down",
        stack: "",
      });
      await expect(client.chat(model, [user("x")])).rejects.toMatchObject({ code: "RateLimited" });
      gateway.replies = [{ status: 429, body: '{"error":{"message":"Slow down"}}' }];
      await expect(client.chat(model, [user("x")], { requestInitiator: "core" })).rejects.toMatchObject({
        code: "RateLimited",
      });
    });

    describe("with a wait time", () => {
      const at = "You can try again after Dec 25, 20:02 (GMT+1).";

      beforeEach(() => {
        vi.useFakeTimers({
          toFake: ["Date"],
          now: Date.parse("2026-12-25T19:00:30Z"),
        });
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it.each([
        ["Slow down retry-after-ms=61000", 429, `Slow down. ${at}`],
        ["Slow down! Retry-After-Ms=61000.5", 503, `Slow down! ${at}`],
        ["Slow retry-after-ms=61000 down", 529, `Slow down. ${at}`],
        ["retry-after-ms=61000", 429, `The model request failed. ${at}`],
        ["Slow down retry-after-ms=15552000000", 429, "Slow down. You can try again after Jun 23, 21:01 (GMT+2)."],
        ["Slow down retry-after-ms=99999999999999999999", 429, "Slow down"],
        ["Bad request retry-after-ms=61000", 400, "Bad request"],
        ["Crashed retry-after-ms=61000", 500, "Crashed"],
        ["Failed retry-after-ms=61000", undefined, "Failed"],
        ["Slow down retry-after-ms=soon", 429, "Slow down retry-after-ms=soon"],
      ])("turns %j with status %s into %j", async (message, status, expected) => {
        gateway.replies = [{ events: [failure({ error: { errorMessage: message, errorStatus: status } })] }];
        await expect(client.chat(model, [user("x")])).rejects.toMatchObject({ message: expected });
      });

      it("tells VS Code how long to wait, also after an HTTP error", async () => {
        const reply = {
          status: 429,
          body: '{"error":{"message":"Slow down retry-after-ms=61000"}}',
        };
        gateway.replies = [reply, reply];
        await expect(client.chat(model, [user("x")])).rejects.toMatchObject({
          code: "RateLimited",
          retryAfter: 61_000,
          message: `Slow down. ${at}`,
        });

        const original = MockLanguageModelError.RateLimited;
        MockLanguageModelError.RateLimited = undefined;
        onTestFinished(() => {
          MockLanguageModelError.RateLimited = original;
        });
        await expect(client.chat(model, [user("x")])).rejects.toMatchObject({
          code: "Blocked",
          message: `Slow down. ${at}`,
        });
      });
    });

    it("stops the gateway request on cancellation", async () => {
      gateway.replies = [
        {
          events: replyEvents([{ type: "text", text: "partial" }]).slice(0, 4),
          hang: true,
        },
      ];
      await client.chat(model, [user("x")], {}, stopSoon());
      await expect.poll(() => gateway.closed).toBe(1);
    });
  });

  describe("models", () => {
    const list = async (...models: unknown[]) => {
      gateway.models = models;
      await client.connection.reconnect();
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
        pricing: "$3 in / $15 out / $0.3 cache read / $3.75 cache write per 1M tokens",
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
      expect(models.map((entry) => entry.id).sort()).toEqual(["anthropic/chat", "anthropic/claude-test"]);
      expect(client.logs.at(-1)).toContain("1 other models hidden. 2 models were skipped.");
      expect(client.logs.at(-1)).toMatch(/Missing or invalid: anthropic\/\? \(id\), a row that is not an object\.$/);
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
      expect(models.map((entry) => entry.name)).toEqual([
        "Claude Test",
        "Claude Test (claude-test-2)",
        "Claude Test (claude-test)",
      ]);
      expect(models[1]).toMatchObject({
        maxInputTokens: 936_000,
        configurationSchema: { properties: { contextSize: { enum: [136_000, 936_000], default: 136_000 } } },
      });
    });

    // OMP then gives the threshold as the window, although the model can take more.
    it("doesn't take the reply out of a window that ends where a higher price starts", async () => {
      const row = {
        ...MODEL,
        contextWindow: 100_000,
        maxTokens: 64_000,
        cost: {
          ...MODEL.cost,
          longContext: { input: 15, output: 75, inputThreshold: 100_000 },
        },
      };
      const models = await list(
        { ...row, name: "A", id: "a" },
        // With OMP's setting `extendedContext`, the window is the real one.
        { ...row, name: "B", id: "b", contextWindow: 1_000_000 },
        // The real window of Cursor's models can have the same size.
        { ...row, name: "C", id: "c", api: "cursor-agent" },
        // The reply can be as long as the real window, which isn't known.
        { ...row, name: "D", id: "d", maxTokens: 500_000 },
        // This window ends before the higher price starts, so it is the real one.
        {
          ...row,
          name: "E",
          id: "e",
          contextWindow: 80_000,
          maxTokens: 20_000,
        },
      );
      expect(models).toMatchObject([
        {
          maxInputTokens: 100_000,
          maxOutputTokens: 64_000,
          maxContextWindowTokens: 164_000,
        },
        {
          maxInputTokens: 936_000,
          maxOutputTokens: 64_000,
          maxContextWindowTokens: 1_000_000,
        },
        {
          maxInputTokens: 50_000,
          maxOutputTokens: 50_000,
          maxContextWindowTokens: 100_000,
        },
        {
          maxInputTokens: 100_000,
          maxOutputTokens: 100_000,
          maxContextWindowTokens: 200_000,
        },
        {
          maxInputTokens: 60_000,
          maxOutputTokens: 20_000,
          maxContextWindowTokens: 80_000,
        },
      ]);
      expect(models[0]!.tooltip).toContain("100K input · 64K max output");
      expect(models[1]!.tooltip).toContain("\n\n64K max output");
    });

    it("doesn't take the reply out of the windows of a ChatGPT login, unless they include it", async () => {
      const row = {
        ...MODEL,
        api: "openai-codex-responses",
        provider: "openai-codex",
        contextWindow: 272_000,
        maxTokens: 128_000,
      };
      const models = await list(
        { ...row, name: "A", id: "a", maxContextWindow: 272_000 },
        { ...row, name: "B", id: "b", maxContextWindow: 872_000 },
        { ...row, name: "C", id: "c", contextWindow: 1_000_000 },
        // The largest input, which OMP gives as the window with `extendedContext`.
        { ...row, name: "D", id: "d", contextWindow: 922_000 },
      );
      expect(models).toMatchObject([
        {
          maxInputTokens: 272_000,
          maxOutputTokens: 128_000,
          maxContextWindowTokens: 400_000,
        },
        {
          maxInputTokens: 872_000,
          maxOutputTokens: 128_000,
          maxContextWindowTokens: 1_000_000,
          configurationSchema: {
            properties: {
              contextSize: {
                enum: [272_000, 872_000],
                enumItemLabels: ["272K", "872K"],
                default: 272_000,
              },
            },
          },
        },
        {
          maxInputTokens: 872_000,
          maxOutputTokens: 128_000,
          maxContextWindowTokens: 1_000_000,
        },
        {
          maxInputTokens: 922_000,
          maxOutputTokens: 128_000,
          maxContextWindowTokens: 1_050_000,
        },
      ]);
      expect(models[0]!.tooltip).toContain("\n\n272K input · 128K max output");
      expect(models[1]!.tooltip).toContain("\n\n128K max output");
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
      expect(bare!.tooltip).toMatch(/\n\nPrice: Included in plan$/);
      expect(bare).not.toHaveProperty("configurationSchema");
    });

    it("shows all prices that OMP knows", async () => {
      const models = await list(
        { ...MODEL, name: "A", id: "a" },
        {
          ...MODEL,
          name: "B",
          id: "b",
          cost: {
            input: 2,
            output: 10,
            cacheRead: 0.09999999999999999,
            cacheWrite: 0.00145,
          },
        },
        {
          ...MODEL,
          name: "C",
          id: "c",
          cost: { input: 2, output: 0 },
        },
        {
          ...MODEL,
          name: "D",
          id: "d",
          cost: {
            ...MODEL.cost,
            longContext: {
              input: 6,
              output: 22.5,
              cacheRead: 0.6,
              cacheWrite: 7.5,
              inputThreshold: 272_000,
            },
          },
        },
        {
          ...MODEL,
          name: "E",
          id: "e",
          cost: {
            ...MODEL.cost,
            longContext: {
              input: 6,
              output: 22.5,
              inputThreshold: 200_000,
              inputThresholdInclusive: true,
            },
          },
        },
        {
          ...MODEL,
          name: "F",
          id: "f",
          cost: { ...MODEL.cost, longContext: { input: 6, output: 22.5 } },
        },
      );
      const table = (entry: OmpModel) =>
        entry
          .tooltip!.split("\n\n")
          .at(-1)!
          .replaceAll("&nbsp;", "")
          .split("\n")
          .map((line) => line.slice(2, -2).split(" | "));
      expect(table(models[0]!)).toEqual([
        ["Per 1M tokens", "Price"],
        [":--", "--:"],
        ["Input", "$3"],
        ["Output", "$15"],
        ["Cache read", "$0.3"],
        ["Cache write", "$3.75"],
      ]);
      expect(table(models[1]!).slice(2)).toEqual([
        ["Input", "$2"],
        ["Output", "$10"],
        ["Cache read", "$0.1"],
        ["Cache write", "$0.00145"],
      ]);
      expect(table(models[2]!).slice(2)).toEqual([
        ["Input", "$2"],
        ["Output", "–"],
        ["Cache read", "–"],
        ["Cache write", "–"],
      ]);
      expect(table(models[3]!)).toEqual([
        ["Per 1M tokens", "Usual", "> 272K input"],
        [":--", "--:", "--:"],
        ["Input", "$3", "$6"],
        ["Output", "$15", "$22.5"],
        ["Cache read", "$0.3", "$0.6"],
        ["Cache write", "$3.75", "$7.5"],
      ]);
      expect(table(models[4]!)[0]).toEqual(["Per 1M tokens", "Usual", "≥ 200K input"]);
      expect(table(models[5]!)[0]).toEqual(["Per 1M tokens", "Price"]);
      expect(models[0]!.tooltip).toContain("| Input | &nbsp;&nbsp;&nbsp;&nbsp;$3 |");
      expect(models.map((model) => model.pricing)).toEqual([
        "$3 in / $15 out / $0.3 cache read / $3.75 cache write per 1M tokens",
        "$2 in / $10 out / $0.1 cache read / $0.00145 cache write per 1M tokens",
        "$2 in per 1M tokens",
        "$3 in / $15 out / $0.3 cache read / $3.75 cache write per 1M tokens",
        "$3 in / $15 out / $0.3 cache read / $3.75 cache write per 1M tokens",
        "$3 in / $15 out / $0.3 cache read / $3.75 cache write per 1M tokens",
      ]);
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

    it("publishes the configured utility model with its fixed effort", async () => {
      settings.set("chat.utilitySmallModel", "omp-chat-provider/anthropic/claude-test:utility-none");
      const copy = (await client.models()).find((entry) => entry.id.endsWith(":utility-none"))!;
      expect(copy).toMatchObject({
        // Copilot chats offer it in their model picker, where nobody should choose it.
        name: "Utility Model: Claude Test (None)",
        isUserSelectable: false,
        gatewayId: "anthropic/claude-test",
      });
      gateway.replies = [textReply("feat: x")];
      await client.chat(copy, [user("Write a commit message")]);
      expect(sent()[0]).toMatchObject({
        modelId: "anthropic/claude-test",
        options: { disableReasoning: true },
      });
    });
  });

  describe("the settings for utility models", () => {
    it("publish the user's model too if the workspace has another one", async () => {
      settings.set("chat.utilitySmallModel", "omp-chat-provider/anthropic/claude-test:utility-low");
      workspaceSettings.set("chat.utilitySmallModel", "omp-chat-provider/anthropic/claude-test:utility-high");
      const ids = (await client.models()).map((entry) => entry.id);
      expect(ids).toContain("anthropic/claude-test:utility-low");
      expect(ids).toContain("anthropic/claude-test:utility-high");
    });

    it.each([null, 5, true, ["omp-chat-provider/x"], {}, "", "copilot/x", " omp-chat-provider/x"])(
      "hide no models if one is %j",
      async (value) => {
        settings.set("chat.utilityModel", value);
        settings.set("chat.utilitySmallModel", "omp-chat-provider/anthropic/claude-test:utility-low");
        expect((await client.models()).map((entry) => entry.id)).toEqual([
          "anthropic/claude-test",
          "anthropic/claude-test:utility-low",
        ]);
      },
    );

    it("publish no copy of a model without a fixed effort", async () => {
      settings.set("chat.utilityModel", "omp-chat-provider/anthropic/claude-test");
      settings.set("chat.utilitySmallModel", "omp-chat-provider/anthropic/claude-test:utility-gone");
      expect(await client.models()).toHaveLength(1);
    });
  });

  describe("connection", () => {
    it("reports a rejected token", async () => {
      const other = createClient(gateway.url, "wrong");
      expect(await other.models()).toEqual([]);
      expect(other.connection.error).toMatchObject({ name: "GatewayTokenError" });
      await expect(other.chat(model, [user("x")])).rejects.toMatchObject({ code: "NoPermissions" });
      expect(other.rejected.count).toBe(1);
      other.dispose();
    });

    it("does not blame the token when a provider answers 401", async () => {
      gateway.replies = [
        {
          status: 401,
          body: '{"error":{"type":"authentication_error","message":"Provider login expired"}}',
        },
      ];
      await expect(client.chat(model, [user("x")])).rejects.toThrow("Provider login expired");
      expect(client.rejected.count).toBe(0);
    });

    it("keeps the known models while the gateway is away", async () => {
      await gateway.stop();
      await client.connection.reconnect();
      expect(client.registry.models).toHaveLength(1);
      expect(String(client.connection.error)).toContain("omp auth-gateway serve");
    });

    it.each([
      ["18.22.2", "19.4.1 or newer is required"],
      ["9.30.0", "19.4.1 or newer is required"],
      ["19.4.0", "19.4.1 or newer is required"],
      ["19.4.1-rc.1", "19.4.1 or newer is required"],
      ["nonsense", "not an OMP gateway"],
    ])("rejects gateway version %s", async (version, message) => {
      gateway.version = version;
      await client.connection.reconnect();
      expect(String(client.connection.error)).toContain(message);
    });

    it.each([
      [404, "Not Found"],
      [404, '{"error":{"message":"Unknown route"}}'],
      [200, "<html></html>"],
      [200, "{}"],
    ])("says that a server isn't an OMP gateway if it answers with %d and %s", async (status, body) => {
      const server = createServer((_request, response) => void response.writeHead(status).end(body));
      const url = await listen(server);
      await expect(new GatewayClient(url, TOKEN).discover()).rejects.toThrow(
        `The server at ${url} is not an OMP gateway.`,
      );
      server.close();
    });

    it("accepts a newer major version, but mentions it", async () => {
      gateway.version = "20.0.0";
      await client.connection.reconnect();
      expect(client.connection.error).toBeUndefined();
      expect(client.logs.at(-1)).toContain("tested with version 19");
    });
  });
});
