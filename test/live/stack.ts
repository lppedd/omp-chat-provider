/**
 * Runs the real `omp` broker and gateway against scripted stand-ins for the Anthropic API
 * and for the quotas of Kimi and of OMP's own pass, so the extension can be tested end to
 * end without an account. Everything lives in a temporary home directory.
 *
 * Needs the path of an installed `omp` binary in OMP_BIN.
 */
import type { ChildProcess } from "node:child_process";
import type { Server, ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { listen } from "../support/gateway.ts";

/**
 * A request to the scripted Anthropic API, as far as the tests look into it.
 */
export interface AnthropicRequest {
  readonly model: string;
  readonly system?: unknown;
  readonly messages: Array<{
    readonly role: string;
    readonly content: string | AnthropicBlock[];
  }>;
  readonly tools?: Array<{ readonly name: string }>;
  readonly thinking?: { readonly type: string };
  readonly output_config?: unknown;
}

interface AnthropicBlock {
  readonly type: string;
  readonly text?: string;
  readonly thinking?: string;
  readonly signature?: string;
}

/**
 * A request to the scripted OpenAI model, as far as the tests look into it.
 */
export interface OpenAiRequest {
  readonly model: string;
  readonly input: OpenAiItem[];
  readonly tools?: Array<{ readonly name: string }>;
  readonly prompt_cache_key?: string;
}

/**
 * A message has a `role` and `content`. Other items, such as tool calls, only have a `type`.
 */
interface OpenAiItem {
  readonly type?: string;
  readonly role?: string;
  readonly id?: string;
  readonly call_id?: string;
  readonly encrypted_content?: string;
  readonly phase?: string;
  readonly content?: Array<{ readonly text: string }>;
}

/**
 * A block that the scripted Claude model answers with.
 */
type ScriptedBlock =
  | {
      readonly type: "thinking";
      readonly thinking: string;
      readonly signature: string;
    }
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly input: object;
    };

/**
 * A stand-in for the API of a provider.
 */
interface ScriptedApi {
  readonly server: Server;
  readonly url: string;
}

/**
 * What a scripted model answers at the end of a turn, after its tool calls.
 */
export const ANSWER = "All steps are done.";

/**
 * What it answers to requests without a known tool, such as those for a title or a commit message.
 */
export const UTILITY_ANSWER = "Scripted utility answer";

/**
 * How all its thinking starts. The number of the request follows, and with Claude also a
 * letter for the block. From these, `reasoningProblems` works out the signature.
 */
export const THOUGHT = "Scripted thought";

/**
 * How the instruction starts in each of Copilot's requests for a summary.
 */
export const SUMMARY_REQUESTS = {
  local: "Summarize the conversation history so far",
  copilot: "Please create a detailed summary of the conversation so far. The history is being compacted",
};

/**
 * A user message with this text makes the scripted Claude model reach its output limit in
 * the middle of the tool call.
 */
export const CUT_OFF_REQUEST = "Go on until you are cut off";

/**
 * A user message with this text makes the scripted Claude model answer without tools, but
 * still with `ANSWER`, so that only its thinking differs from that of other answers.
 */
export const NO_TOOLS_REQUEST = "Answer without tools";

/**
 * After a user message with this text, the scripted Claude and OpenAI models report that
 * they have dropped one block of earlier thinking.
 */
export const DROPPED_THINKING_REQUEST = "Drop earlier thinking";

/**
 * The tools that the scripted model may call. The first one that the request offers is
 * used, because their names differ per harness.
 */
const TOOL_CALLS: Array<[name: string, input: (step: number) => object]> = [
  ["get_weather", (step) => ({ city: `City ${step}` })],
  ["list_dir", () => ({ path: process.env.LIVE_WORKSPACE ?? "/tmp" })],
  ["view", () => ({ path: process.env.LIVE_WORKSPACE ?? "/tmp" })],
];

/**
 * Starts everything and returns the gateway's address and token. `requests` collects what
 * reaches the scripted Anthropic API, and `openAiRequests` what reaches the scripted
 * OpenAI model. Call `stop` at the end.
 */
export async function startStack() {
  const omp = process.env.OMP_BIN;

  if (!omp) {
    throw new Error("Set OMP_BIN to the omp binary.");
  }

  const home = await mkdtemp(join(tmpdir(), "omp-live-"));
  const anthropic = await startAnthropic();
  const kimi = await startKimi();
  const ompPass = await startOmpPass();
  const [brokerPort, gatewayPort] = [await freePort(), await freePort()];

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    ANTHROPIC_BASE_URL: anthropic.url,
    ANTHROPIC_API_KEY: "sk-ant-api03-scripted",
    KIMI_CODE_BASE_URL: kimi.url,
    KIMI_API_KEY: "sk-kimi-scripted",
    STENCIL_CLOUD_URL: ompPass.url,
    STENCIL_API_KEY: "sk-omp-scripted",
    OMP_AUTH_BROKER_URL: `http://127.0.0.1:${brokerPort}`,
  };

  const children: ChildProcess[] = [];
  let log = "";

  const start = (...args: string[]) => {
    const child = spawn(omp, args, { env: env, cwd: home, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (data) => (log += data));
    child.stderr.on("data", (data) => (log += data));
    return child;
  };

  const run = (...args: string[]) =>
    new Promise<string>((resolve, reject) => {
      const child = start(...args);
      let output = "";
      child.stdout.on("data", (data) => (output += data));
      child.on("exit", (code) =>
        code === 0 ? resolve(output.trim()) : reject(new Error(`omp ${args.join(" ")} failed:\n${log}`)),
      );
    });

  const stop = async () => {
    await Promise.all(
      children.map((child) =>
        child.exitCode !== null || child.signalCode !== null
          ? undefined
          : new Promise((resolve) => {
              child.on("exit", resolve);
              child.kill();
            }),
      ),
    );

    for (const { server } of [anthropic, kimi, ompPass]) {
      server.closeAllConnections();
      server.close();
    }

    await rm(home, { recursive: true, force: true });
  };

  try {
    await run("auth-broker", "token");
    children.push(start("auth-broker", "serve", `--bind=127.0.0.1:${brokerPort}`, "--no-extensions"));
    await reachable(`http://127.0.0.1:${brokerPort}/v1/healthz`, () => log);
    await run("auth-broker", "migrate", "--from-local", "--include-env");
    const token = await run("auth-gateway", "token");
    children.push(start("auth-gateway", "serve", `--bind=127.0.0.1:${gatewayPort}`, "--no-extensions"));
    const url = `http://127.0.0.1:${gatewayPort}`;
    await reachable(`${url}/healthz`, () => log);
    return {
      url: url,
      token: token,
      requests: anthropic.requests,
      openAiRequests: ompPass.requests,
      log: () => log,
      stop: stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/**
 * Waits until a server answers.
 */
async function reachable(url: string, log: () => string): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (
      await fetch(url).then(
        () => true,
        () => false,
      )
    ) {
      return;
    }

    await sleep(200);
  }

  throw new Error(`${url} did not start:\n${log()}`);
}

async function freePort(): Promise<number> {
  const server = createServer();
  const { port } = new URL(await listen(server));
  await new Promise((resolve) => server.close(resolve));
  return Number(port);
}

/**
 * Answers each user message with two thinking and tool rounds, then text.
 * Requests without a known tool get text.
 *
 * It sends no redacted thinking: OMP drops those blocks itself for any endpoint other
 * than the official one (`wrapLeakedThinkingStream`), so only the mock gateway tests can
 * cover them.
 */
async function startAnthropic(): Promise<ScriptedApi & { requests: AnthropicRequest[] }> {
  const requests: AnthropicRequest[] = [];
  const server = createServer(async (request, response) => {
    let text = "";

    for await (const chunk of request) {
      text += chunk;
    }

    if (!request.url!.includes("/messages")) {
      response
        .writeHead(404, { "content-type": "application/json" })
        .end('{"type":"error","error":{"type":"not_found_error","message":"not scripted"}}');
      return;
    }

    const body = JSON.parse(text) as AnthropicRequest;
    requests.push(body);
    const { blocks, stopReason } = script(body, requests.length);
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "request-id": `req_${requests.length}`,
    });
    const send = (type: string, data: object) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type: type, ...data })}\n\n`);
    send("message_start", {
      message: {
        id: `msg_${requests.length}`,
        type: "message",
        role: "assistant",
        model: body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        input_transformations: text.includes(DROPPED_THINKING_REQUEST)
          ? [
              {
                type: "thinking_dropped",
                path: "messages.1.content.0",
                reason: "prefix_binding_mismatch",
              },
            ]
          : [],
        usage: {
          input_tokens: 1000,
          output_tokens: 1,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 0,
        },
      },
    });

    for (const [index, block] of blocks.entries()) {
      const { start, deltas } = blockEvents(block);

      if (stopReason === "max_tokens") {
        deltas.splice(1);
      }

      send("content_block_start", { index: index, content_block: start });

      for (const delta of deltas) {
        send("content_block_delta", { index: index, delta: delta });
        await sleep(20);
      }

      send("content_block_stop", { index: index });
    }

    send("message_delta", {
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 42 },
    });
    send("message_stop", {});
    response.end();
  });
  return {
    server: server,
    requests: requests,
    url: await listen(server),
  };
}

/**
 * Kimi is the simplest provider for quotas: OMP reads them with an API key, from an
 * address that can be changed.
 */
async function startKimi(): Promise<ScriptedApi> {
  const hours = (count: number) => new Date(Date.now() + count * 3_600_000).toISOString();
  const server = createServer((request, response) => {
    const known = request.url!.endsWith("/usages");
    response.writeHead(known ? 200 : 404, { "content-type": "application/json" }).end(
      JSON.stringify(
        known
          ? {
              usage: { limit: 100, used: 62, resetTime: hours(72) },
              limits: [
                {
                  detail: { limit: 100, used: 97, resetTime: hours(2) },
                  window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
                },
              ],
            }
          : {},
      ),
    );
  });
  return { server: server, url: await listen(server) };
}

/**
 * OMP's own pass, which OMP calls "stencil". Here too, an API key and an address are
 * enough, which makes it the simplest provider for three things: saved resets, of which
 * it has two and one can be used now, OpenAI's models, which it serves over OpenAI's
 * Responses API, and other models over the older Chat Completions API.
 */
async function startOmpPass(): Promise<ScriptedApi & { requests: OpenAiRequest[] }> {
  const requests: OpenAiRequest[] = [];
  const inHours = (count: number) => Math.floor(Date.now() / 1000) + count * 3600;
  const server = createServer(async (request, response) => {
    if (request.method === "POST" && request.url!.endsWith("/chat/completions")) {
      request.resume();
      respondWithParallelCalls(response);
      return;
    }

    if (request.method === "POST" && request.url!.endsWith("/v1/responses")) {
      let text = "";

      for await (const chunk of request) {
        text += chunk;
      }

      const body = JSON.parse(text) as OpenAiRequest;
      requests.push(body);
      respondAsOpenAi(response, body, requests.length);
      return;
    }

    const known = request.url!.endsWith("/v1/usage");
    response.writeHead(known ? 200 : 404, { "content-type": "application/json" }).end(
      JSON.stringify(
        known
          ? {
              plan: { name: "omp pass", status: "active" },
              windows: {
                rolling5h: {
                  usedFraction: 1,
                  state: "exhausted",
                  resetsAt: inHours(3),
                },
                weekly7d: { usedFraction: 0.41, state: "ok", resetsAt: inHours(100) },
              },
              resets: {
                available: 2,
                redeemable: 1,
                credits: [
                  {
                    id: "reset_1",
                    grantedAt: inHours(-48),
                    expiresAt: inHours(260),
                  },
                  {
                    id: "reset_2",
                    grantedAt: inHours(-24),
                    expiresAt: inHours(700),
                  },
                ],
              },
            }
          : {},
      ),
    );
  });
  return {
    server: server,
    requests: requests,
    url: await listen(server),
  };
}

/**
 * The input of the calls that the model behind the Chat Completions API makes.
 */
export const PARALLEL_INPUTS = ["Rome", "Oslo"].map((city) => ({ city: city, note: "Please be exact. ".repeat(5) }));

/**
 * Answers over the Chat Completions API with two tool calls, whose input arrives in small pieces.
 * In this API nothing marks the end of a call, so OMP finishes both only at the end of
 * the reply.
 */
function respondWithParallelCalls(response: ServerResponse): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (delta: object, reason: string | null = null) =>
    response.write(
      `data: ${JSON.stringify({
        id: "chat_1",
        object: "chat.completion.chunk",
        model: "scripted",
        choices: [{ index: 0, delta: delta, finish_reason: reason }],
      })}\n\n`,
    );

  for (const [index, input] of PARALLEL_INPUTS.entries()) {
    const call = { index: index, id: `call_${index}`, type: "function" };
    send({
      tool_calls: [
        {
          ...call,
          function: { name: TOOL_CALLS[0]![0], arguments: "" },
        },
      ],
    });

    for (const piece of JSON.stringify(input).match(/.{1,7}/g)!) {
      send({ tool_calls: [{ index: index, function: { arguments: piece } }] });
    }
  }

  send({}, "tool_calls");
  response.end("data: [DONE]\n\n");
}

/**
 * Answers like an OpenAI model: with encrypted reasoning and a note about its progress
 * before each of two tool calls, then with the final answer. OpenAI gives every message
 * an id and a phase, and every tool call two ids. All of it should come back with the
 * next request, see `replyProblems`.
 */
function respondAsOpenAi(response: ServerResponse, body: OpenAiRequest, number: number): void {
  const known = TOOL_CALLS.find(([name]) => body.tools?.some((tool) => tool.name === name));
  // The Copilot harness may add user messages between tool rounds, so a turn starts after
  // the last final answer.
  const lastAnswer = body.input.findLastIndex(
    (item) => item.role === "assistant" && item.content?.[0]?.text === ANSWER,
  );
  const step = body.input.slice(lastAnswer + 1).filter((item) => item.type === "function_call").length;
  const final = known === undefined || step >= 2;
  const text = known === undefined ? UTILITY_ANSWER : final ? ANSWER : `Step ${step + 1}.`;
  const summary = [{ type: "summary_text", text: `${THOUGHT} ${number}` }];
  const output = [
    {
      type: "reasoning",
      id: `rs_${number}`,
      summary: summary,
      encrypted_content: signature(number),
    },
    {
      type: "message",
      id: `msg_scripted_${number}`,
      role: "assistant",
      status: "completed",
      phase: final ? "final_answer" : "commentary",
      content: [{ type: "output_text", text: text, annotations: [] }],
    },
    ...(final
      ? []
      : [
          {
            type: "function_call",
            ...callIds(number),
            name: known[0],
            arguments: JSON.stringify(known[1](step)),
            status: "completed",
          },
        ]),
  ];
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type: string, data: object) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type: type, ...data })}\n\n`);
  const reply = {
    id: `resp_${number}`,
    object: "response",
    model: body.model,
    status: "in_progress",
    output: [],
  };
  send("response.created", { response: reply });

  for (const [index, item] of output.entries()) {
    const position = { output_index: index, item_id: item.id };
    send("response.output_item.added", {
      output_index: index,
      item: {
        ...item,
        ...(item.type === "reasoning"
          ? { summary: [] }
          : item.type === "message"
            ? { content: [] }
            : { arguments: "" }),
      },
    });

    if (item.type === "reasoning") {
      send("response.reasoning_summary_part.added", {
        ...position,
        summary_index: 0,
        part: { type: "summary_text", text: "" },
      });
      send("response.reasoning_summary_text.delta", { ...position, summary_index: 0, delta: summary[0]!.text });
    } else if (item.type === "message") {
      send("response.content_part.added", {
        ...position,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      });
      send("response.output_text.delta", { ...position, content_index: 0, delta: text });
    }

    send("response.output_item.done", { output_index: index, item: item });
  }

  send("response.completed", {
    response: {
      ...reply,
      status: "completed",
      output: output,
      input_transformations: JSON.stringify(body.input).includes(DROPPED_THINKING_REQUEST)
        ? [
            {
              type: "reasoning",
              id: "rs_1",
              action: "removed",
              reason: "model_mismatch",
            },
          ]
        : [],
      usage: {
        input_tokens: 1000,
        input_tokens_details: { cached_tokens: 500 },
        output_tokens: 42,
        output_tokens_details: { reasoning_tokens: 10 },
        total_tokens: 1042,
      },
    },
  });
  response.end();
}

/**
 * The two ids of a tool call, as long as those of OpenAI.
 */
function callIds(number: number): { id: string; call_id: string } {
  return {
    id: `fc_${String(number).padStart(50, "0")}`,
    call_id: `call_${String(number).padStart(24, "0")}`,
  };
}

/**
 * Lists the scripted OpenAI model's replies that did not come back as it sent them: the
 * reasoning, then the message with its id and phase, then the tool call with its ids and
 * its result.
 */
export function replyProblems(requests: readonly OpenAiRequest[]): string[] {
  const problems: string[] = [];

  for (const [index, body] of requests.entries()) {
    const seen = new Set<string>();

    for (const [position, item] of body.input.entries()) {
      if (item.role !== "assistant") {
        continue;
      }

      const { id = "", phase, content = [] } = item;
      const number = Number(/^msg_scripted_(\d+)$/.exec(id)?.[1]);
      const reasoning = body.input[position - 1];
      const [call, result] = body.input.slice(position + 1);
      const expected = callIds(number);
      const called =
        call?.type === "function_call" &&
        call.id === expected.id &&
        call.call_id === expected.call_id &&
        result?.type === "function_call_output" &&
        result.call_id === expected.call_id;
      const final = content.map((part) => part.text).join("") === ANSWER;
      const valid =
        !seen.has(id) &&
        reasoning?.type === "reasoning" &&
        reasoning.encrypted_content === signature(number) &&
        phase === (final ? "final_answer" : "commentary") &&
        (final || called);
      seen.add(id);

      if (!valid) {
        const items = body.input.slice(Math.max(0, position - 1), position + 3);
        problems.push(`request ${index + 1}, item ${position}: ${JSON.stringify(items).slice(0, 600)}`);
      }
    }
  }

  return problems;
}

/**
 * Decides what the scripted model answers: two rounds with thinking and a tool call, then
 * the final text, or only that after `NO_TOOLS_REQUEST`. Requests without a known tool get
 * text only. Requests for a summary get one, although they may offer tools.
 */
function script(body: AnthropicRequest, number: number): { blocks: ScriptedBlock[]; stopReason: string } {
  if (Object.values(SUMMARY_REQUESTS).some((start) => lastText(body).includes(start))) {
    return {
      blocks: [
        {
          type: "text",
          text: "<summary>Scripted summary</summary>",
        },
      ],
      stopReason: "end_turn",
    };
  }

  const known = TOOL_CALLS.find(([name]) => body.tools?.some((tool) => tool.name.toLowerCase() === name));

  if (known === undefined) {
    return {
      blocks: [{ type: "text", text: UTILITY_ANSWER }],
      stopReason: "end_turn",
    };
  }

  // Harnesses may add user messages between tool rounds, so a turn starts after the last
  // reply without a tool call.
  const replies = body.messages.filter((message) => message.role === "assistant");
  const step =
    replies.length -
    1 -
    replies.findLastIndex(
      (reply) => !Array.isArray(reply.content) || !reply.content.some((block) => block.type === "tool_use"),
    );
  const thinking = body.thinking !== undefined && body.thinking.type !== "disabled" ? thoughts(number) : [];

  const latest = body.messages.slice(body.messages.findLastIndex((message) => message.role === "assistant") + 1);

  if (step >= 2 || JSON.stringify(latest).includes(NO_TOOLS_REQUEST)) {
    return {
      blocks: [...thinking, { type: "text", text: ANSWER }],
      stopReason: "end_turn",
    };
  }

  return {
    stopReason: lastText(body).includes(CUT_OFF_REQUEST) ? "max_tokens" : "tool_use",
    blocks: [
      ...thinking,
      { type: "text", text: `Step ${step + 1}.` },
      {
        type: "tool_use",
        id: `toolu_${String(number).padStart(4, "0")}`,
        name: body.tools!.find((tool) => tool.name.toLowerCase() === known[0])!.name,
        input: known[1](step),
      },
    ],
  };
}

/**
 * The text of the last user message. When the tools have changed, OMP adds a system
 * message about them after it.
 */
export function lastText(body: AnthropicRequest): string {
  const { content } = body.messages.findLast((message) => message.role === "user")!;
  return typeof content === "string" ? content : content.map((block) => block.text ?? "").join("\n");
}

/**
 * What the scripted Claude model thinks before it answers the request with this number.
 * These are two blocks, because VS Code could show them as separate groups.
 */
function thoughts(number: number): ScriptedBlock[] {
  return ["a", "b"].map((part) => ({
    type: "thinking",
    thinking: `${THOUGHT} ${number}${part}`,
    signature: signature(`${number}${part}`),
  }));
}

/**
 * The number of the request in which the scripted Claude model had this thought.
 */
function thoughtNumber(block: AnthropicBlock | undefined): number {
  return Number.parseInt(block?.thinking?.slice(THOUGHT.length + 1) ?? "");
}

/**
 * A signature that can be computed again from what is in the thought, to check that it
 * came back unchanged.
 */
function signature(seed: number | string): string {
  return createHash("sha512").update(String(seed)).digest("base64").repeat(3);
}

/**
 * The events in which Anthropic's API streams a block.
 */
function blockEvents(block: ScriptedBlock): { start: object; deltas: object[] } {
  switch (block.type) {
    case "thinking":
      return {
        start: { type: "thinking", thinking: "", signature: "" },
        deltas: [
          ...halves(block.thinking).map((thinking) => ({ type: "thinking_delta", thinking: thinking })),
          { type: "signature_delta", signature: block.signature },
        ],
      };

    case "text":
      return {
        start: { type: "text", text: "" },
        deltas: halves(block.text).map((text) => ({ type: "text_delta", text: text })),
      };

    case "tool_use":
      return {
        start: { ...block, input: {} },
        deltas: halves(JSON.stringify(block.input)).map((partial_json) => ({
          type: "input_json_delta",
          partial_json: partial_json,
        })),
      };
  }
}

function halves(text: string): string[] {
  const middle = Math.ceil(text.length / 2);
  return [text.slice(0, middle), text.slice(middle)];
}

/**
 * The numbers of the requests whose thinking a request returns, in the order of the chat.
 */
export function thoughtNumbers(body: AnthropicRequest): number[] {
  const numbers = body.messages
    .flatMap((message) => (typeof message.content === "string" ? [] : message.content))
    .filter((block) => block.type === "thinking")
    .map(thoughtNumber);
  // Each reply has two blocks with the same number.
  return [...new Set(numbers)];
}

/**
 * Lists replies whose reasoning did not come back exactly as the scripted model sent it.
 */
export function reasoningProblems(requests: readonly AnthropicRequest[]): string[] {
  const problems: string[] = [];

  for (const [number, body] of requests.entries()) {
    for (const [position, message] of body.messages.entries()) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) {
        continue;
      }

      const thinking = message.content.filter((block) => block.type === "thinking");
      const start = message.content.slice(0, 2);
      const valid = thinking.length === 2 && isDeepStrictEqual(start, thoughts(thoughtNumber(start[0])));

      if (!valid) {
        problems.push(`request ${number + 1}, message ${position}: ${JSON.stringify(message.content).slice(0, 300)}`);
      }
    }
  }

  return problems;
}
