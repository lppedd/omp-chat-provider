/**
 * A mock OMP gateway that speaks the 19.8.14 wire format.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";

export const TOKEN = "test-token";

/**
 * An answer of the mock gateway to a chat request: either `status` and `body`, or a
 * stream of `events` followed by `raw` text.
 */
export interface Reply {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly events?: unknown[];
  readonly raw?: string;

  /**
   * Leaves the stream open.
   */
  readonly hang?: boolean;

  /**
   * Breaks the connection.
   */
  readonly drop?: boolean;
}

/**
 * A mock gateway. Tests set what it answers, and read what it was asked.
 */
export interface MockGateway {
  url: string;
  version: string;
  models: unknown[];

  /**
   * Whether the token is one of `--clients`, which may not read the quotas.
   */
  limited: boolean;

  /**
   * The accounts in `/v1/usage`.
   */
  reports: unknown[];

  /**
   * Holds back the answers to everything but chat requests until it resolves.
   */
  hold: Promise<void> | undefined;

  replies: Reply[];
  readonly requests: Array<{
    readonly path: string;
    readonly authorization: string | undefined;
    readonly body: any;
  }>;
  closed: number;
  stop: () => Promise<void>;
}

/**
 * A model as OMP lists it. Tests vary it.
 */
export const MODEL = {
  id: "claude-test",
  name: "Claude Test",
  api: "anthropic-messages",
  provider: "anthropic",
  reasoning: true,
  thinking: {
    mode: "anthropic-adaptive",
    efforts: ["low", "high", "max"],
  },
  input: ["text", "image"],
  contextWindow: 200_000,
  maxTokens: 64_000,
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
};

/**
 * Starts a mock gateway on a free port. It answers chat requests with `replies`, one
 * after the other.
 */
export async function startGateway(): Promise<MockGateway> {
  const gateway: MockGateway = {
    url: "",
    version: "19.8.14",
    models: [MODEL],
    reports: [],
    hold: undefined,
    limited: false,
    replies: [],
    requests: [],
    closed: 0,
    stop: async () => {},
  };

  const server = createServer(async (request, response) => {
    let text = "";

    for await (const chunk of request) {
      text += chunk;
    }

    const json = (status: number, body: unknown): void =>
      void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

    const path = request.url!;
    gateway.requests.push({
      path: path,
      authorization: request.headers.authorization,
      body: text === "" ? undefined : JSON.parse(text),
    });

    if (request.method === "GET") {
      await gateway.hold;
    }

    if (path === "/healthz") {
      return json(200, { ok: true, version: gateway.version });
    }

    if (request.headers.authorization !== `Bearer ${TOKEN}`) {
      return json(401, { error: "unauthorized" });
    }

    if (path === "/v1/pi/models") {
      return json(200, { models: gateway.models });
    }

    if (path === "/v1/usage" && gateway.limited) {
      return json(403, { error: "client tokens cannot read gateway-wide usage or credential health" });
    }

    if (path === "/v1/usage") {
      return json(200, { generatedAt: Date.now(), reports: gateway.reports });
    }

    const reply = gateway.replies.shift() ?? { status: 500, body: '{"error":"no reply scripted"}' };

    if (reply.body !== undefined) {
      return void response
        .writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers })
        .end(reply.body);
    }

    response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    response.on("close", () => gateway.closed++);
    response.write(": keepalive\n\n");

    for (const event of reply.events ?? []) {
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    }

    if (reply.raw !== undefined) {
      response.write(reply.raw);
    }

    if (reply.drop) {
      // Not before what was written has arrived.
      setTimeout(() => response.destroy(), 20);
    } else if (!reply.hang) {
      response.end();
    }
  });
  gateway.url = await listen(server);

  gateway.stop = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };

  return gateway;
}

/**
 * Starts a server on a free port and returns its address.
 */
export async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/**
 * What the replies of `replyEvents` have besides their content.
 */
const IDENTITY = {
  role: "assistant",
  api: MODEL.api,
  provider: MODEL.provider,
  model: MODEL.id,
  timestamp: 1,
  usage: {
    input: 10,
    output: 5,
    cacheRead: 90,
    cacheWrite: 0,
    reasoningTokens: 2,
  },
};

/**
 * A complete reply that is only text.
 */
export function textReply(text: string): Reply {
  return { events: replyEvents([{ type: "text", text: text }]) };
}

/**
 * The events OMP sends for a reply made of `content`. Like OMP, it repeats the message so
 * far in each of them.
 */
export function replyEvents(content: Array<Record<string, any>>, extra: Record<string, unknown> = {}): unknown[] {
  const message = (upTo: number): object => ({
    ...IDENTITY,
    ...extra,
    stopReason: "stop",
    content: content.slice(0, upTo),
  });

  // OMP puts a block into the message before it says that the block has started (source).
  const started = (block: Record<string, any>): object => {
    const { thinkingSignature: _signature, ...rest } = block;
    return {
      ...rest,
      ...(block["type"] === "toolCall" ? { arguments: {} } : { [block["type"]]: "" }),
    };
  };

  const events: unknown[] = [{ type: "start", partial: message(0) }];

  for (const [contentIndex, block] of content.entries()) {
    const partial = message(contentIndex + 1);
    const kind = { text: "text", thinking: "thinking", toolCall: "toolcall" }[block["type"] as string];

    if (kind === undefined) {
      continue;
    }

    events.push({
      type: `${kind}_start`,
      contentIndex: contentIndex,
      partial: {
        ...message(contentIndex),
        content: [...content.slice(0, contentIndex), started(block)],
      },
    });
    const value = String(block["text"] ?? block["thinking"] ?? JSON.stringify(block["arguments"]));
    const middle = Math.ceil(value.length / 2);

    for (const delta of [value.slice(0, middle), value.slice(middle)]) {
      events.push({
        type: `${kind}_delta`,
        contentIndex: contentIndex,
        delta: delta,
        partial: partial,
      });
    }

    events.push({
      type: `${kind}_end`,
      contentIndex: contentIndex,
      ...(kind === "toolcall" ? { toolCall: block } : { content: value }),
      partial: partial,
    });
  }

  const calls = content.some((block) => block["type"] === "toolCall");
  events.push({
    type: "done",
    reason: calls ? "toolUse" : "stop",
    message: {
      ...IDENTITY,
      stopReason: calls ? "toolUse" : "stop",
      ...extra,
      content: content,
    },
  });
  return events;
}
