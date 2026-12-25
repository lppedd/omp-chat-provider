/**
 * A mock OMP gateway that speaks the 19.8.14 wire format.
 */
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";

export const TOKEN = "test-token";

/**
 * An answer of the mock gateway to a chat request: either `status` and `body`, or a
 * stream of `events` followed by `raw` text. `hang` leaves the stream open.
 */
export interface Reply {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly events?: unknown[];
  readonly raw?: string;
  readonly hang?: boolean;
}

/**
 * A mock gateway. Tests set what it answers, and read what it was asked.
 */
export interface MockGateway {
  url: string;
  version: string;
  models: unknown[];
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

    if (path === "/healthz") {
      return json(200, { ok: true, version: gateway.version });
    }

    if (request.headers.authorization !== `Bearer ${TOKEN}`) {
      return json(401, { error: "unauthorized" });
    }

    if (path === "/v1/pi/models") {
      return json(200, { models: gateway.models });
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

    if (!reply.hang) {
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  gateway.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  gateway.stop = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };

  return gateway;
}
