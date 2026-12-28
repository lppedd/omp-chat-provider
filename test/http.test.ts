import type { LookupAddress } from "node:dns";
import type { RequestListener, Server } from "node:http";
import dns from "node:dns";
import { Agent, createServer } from "node:http";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayClient } from "../src/gateway/client.ts";
import { sendRequest } from "../src/gateway/http.ts";
import { listen } from "./support/gateway.ts";

describe("HTTP requests", () => {
  let server: Server | undefined;

  /**
   * Starts a server on a free port and returns its address.
   */
  const serve = async (listener: RequestListener) => {
    server = createServer(listener);
    return listen(server);
  };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  const signal = new AbortController().signal;

  it("sends a body with POST, and nothing with GET", async () => {
    const url = await serve(async (request, response) => {
      const { "content-length": length, "x-test": header } = request.headers;
      response.end(JSON.stringify([request.method, await text(request), length, header]));
    });
    const posted = await sendRequest(url, { body: "é", headers: { "X-Test": "a" }, signal: signal });
    expect(await text(posted)).toBe('["POST","é","2","a"]');
    expect(await text(await sendRequest(url, { signal: signal }))).toBe('["GET","",null,null]');
  });

  it("joins characters that arrive in pieces", async () => {
    const url = await serve(async (_request, response) => {
      for (const byte of Buffer.from('data: "€"\n')) {
        response.write(Buffer.from([byte]));
        await sleep(2);
      }

      response.end();
    });
    expect(await text(await sendRequest(url, { signal: signal }))).toBe('data: "€"\n');
  });

  it("doesn't reuse a connection that the server closes", async () => {
    // OMP closes the connection if the request asks for it, but its answer doesn't say so.
    // Node then keeps it for the next request, which fails if the close arrives too late.
    const asked: Array<string | undefined> = [];
    const url = await serve((request, response) => {
      asked.push(request.headers.connection);
      response.end();
    });
    await text(await sendRequest(url, { signal: signal }));
    expect(asked).toEqual(["keep-alive"]);
  });

  it("follows no redirect, so the token stays with the gateway", async () => {
    const paths: Array<string | undefined> = [];
    const url = await serve((request, response) => {
      paths.push(request.url);
      response.writeHead(302, { location: "/elsewhere" }).end();
    });
    await expect(new GatewayClient(url, "token").discover()).rejects.toThrow("HTTP 302");
    expect(paths).toEqual(["/healthz"]);
  });

  it("uses TLS for https addresses", async () => {
    const url = await serve((_request, response) => void response.end());
    await expect(sendRequest(url.replace("http:", "https:"), { signal: signal })).rejects.toThrow(/SSL/);
  });

  it("names the reason if no address of a host answers", async () => {
    // Nothing listens on port 1, and no other test can be given it as a free port.
    await expect(new GatewayClient("http://127.0.0.1:1", undefined).discover()).rejects.toThrow("ECONNREFUSED");

    // With several addresses, Node's error has only a code and no message. Not every
    // computer has two for localhost, so this makes sure that there are.
    const lookup = (_host: string, _options: unknown, callback: (error: null, addresses: LookupAddress[]) => void) =>
      callback(null, [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ]);
    vi.spyOn(dns, "lookup").mockImplementation(lookup as typeof dns.lookup);
    await expect(new GatewayClient("http://localhost:1", undefined).discover()).rejects.toThrow("ECONNREFUSED");
  });

  describe("an abort", () => {
    it("ends a request before it is sent", async () => {
      let requests = 0;
      const url = await serve((_request, response) => void response.end(String(requests++)));
      await expect(sendRequest(url, { signal: AbortSignal.abort() })).rejects.toThrow("aborted");
      expect(requests).toBe(0);
    });

    it("ends a request that never gets a connection", async () => {
      // As in VS Code, if it waits for something before it connects.
      vi.spyOn(Agent.prototype as unknown as { addRequest: () => void }, "addRequest").mockImplementation(() => {});
      const request = sendRequest("http://127.0.0.1:1", { signal: AbortSignal.timeout(20) });
      await expect(request).rejects.toMatchObject({ name: "TimeoutError" });
    });

    it("ends a request without an answer", async () => {
      const closed = vi.fn();
      const url = await serve((request) => void request.on("close", closed));
      await expect(sendRequest(url, { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({
        name: "TimeoutError",
      });
      await expect.poll(() => closed.mock.calls.length).toBe(1);
    });

    it("ends an answer, even if nobody reads it", async () => {
      const closed = vi.fn();
      const url = await serve((_request, response) => {
        response.on("close", closed).write("half");
      });
      const [read, unread] = [new AbortController(), new AbortController()];
      const body = text(await sendRequest(url, { signal: read.signal }));
      await sendRequest(url, { signal: unread.signal });
      read.abort();
      unread.abort();
      await expect(body).rejects.toMatchObject({ name: "AbortError" });
      await expect.poll(() => closed.mock.calls.length).toBe(2);
    });
  });

  describe("a gateway that is silent for 5 minutes", () => {
    it("before its answer counts as dead", async () => {
      const url = await serve(() => {});
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const request = expect(sendRequest(url, { signal: signal })).rejects.toThrow("no answer for 5 minutes");
      await vi.advanceTimersByTimeAsync(300_000);
      await request;
    });

    it("in the middle of its answer counts as dead", async () => {
      const url = await serve((_request, response) => void response.write("half"));
      const response = await sendRequest(url, { signal: signal });
      // The timer of a socket can't be faked, so this does what it does at the end.
      expect(response.socket.timeout).toBe(300_000);
      response.socket.emit("timeout");
      await expect(text(response)).rejects.toThrow("no answer for 5 minutes");
    });
  });
});
