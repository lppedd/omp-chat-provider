import type { GatewayError } from "./errors.ts";
import type { AssistantMessage, StreamEvent, WireBlock } from "./protocol.ts";
import { finiteNumber, isRecord, nonEmptyString } from "../shared.ts";
import { GatewayConnectionLostError, GatewayProtocolError, modelRequestError } from "./errors.ts";

/**
 * Reads a stream of server-sent events and yields the data of each one.
 *
 * An event is one or more `data:` lines followed by a blank line. OMP puts one JSON
 * document into each. In between, it sends `: keepalive` comments so that nobody closes
 * the connection while a model thinks for minutes. They are skipped.
 *
 * The network can split the stream anywhere, even inside a line, so incomplete lines wait
 * for the next chunk.
 */
export async function* readSse(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  // Events can be megabytes long, so chunks are collected and only joined once a line completes.
  let pending: string[] = [];
  let data: string[] = [];

  try {
    // Leaving the loop early closes the connection.
    for await (const chunk of body) {
      const text = decoder.decode(chunk, { stream: true });
      let start = 0;

      for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
        pending.push(text.slice(start, end));
        const line = pending.join("").replace(/\r$/, "");
        pending = [];
        start = end + 1;

        if (line === "") {
          if (data.length > 0) {
            yield data.join("\n");
          }

          data = [];
        } else if (line.startsWith("data:")) {
          data.push(line.slice(line[5] === " " ? 6 : 5));
        }
      }

      if (start < text.length) {
        pending.push(text.slice(start));
      }
    }
  } catch (error) {
    throw new GatewayConnectionLostError(error);
  }

  // An event is complete only at its blank line, so a cut-off tail is dropped.
}

/**
 * Matches the beginning of a delta event, up to and including its new text.
 *
 * OMP repeats the whole message so far in every event, as `partial`. Parsing all of that
 * for every few characters would make long replies slower and slower. The fields a delta
 * needs come first, so they can be read without parsing the rest. If OMP ever changes the
 * order, the pattern doesn't match and the event is parsed as a whole.
 */
const DELTA_PREFIX = /^\{"type":"(text|thinking|toolcall)_delta","contentIndex":(\d+),"delta":("(?:[^"\\]|\\.)*")[,}]/;

/**
 * Parses and checks one event of `POST /v1/pi/stream`.
 *
 * Each block of a reply goes through `…_start`, any number of `…_delta` and `…_end`,
 * where `…` is `text`, `thinking` or `toolcall`. Images only have `image_end`. The stream
 * finishes with `done` or `error`. An `error` event is thrown as a `GatewayError`.
 *
 * The deltas of a tool call are ignored, because VS Code only accepts tool calls whose
 * input is complete.
 */
export function parseStreamEvent(data: string): StreamEvent {
  const fast = DELTA_PREFIX.exec(data);

  if (fast !== null) {
    return fast[1] === "toolcall"
      ? { type: "ignored" }
      : {
          type: fast[1] === "text" ? "text_delta" : "thinking_delta",
          contentIndex: Number(fast[2]),
          delta: JSON.parse(fast[3]!) as string,
        };
  }

  const event = parseJson(data);

  if (!isRecord(event) || typeof event["type"] !== "string") {
    throw new GatewayProtocolError("The OMP gateway sent a stream event without a type.");
  }

  switch (event["type"]) {
    case "text_delta":
    case "thinking_delta":
      if (typeof event["delta"] !== "string") {
        throw new GatewayProtocolError(`The OMP gateway sent a ${event["type"]} event without text.`);
      }

      return {
        type: event["type"],
        contentIndex: contentIndex(event),
        delta: event["delta"],
      };

    case "text_start":
    case "thinking_start":
    case "toolcall_start":
      return {
        type: "block",
        contentIndex: contentIndex(event),
        ended: false,
        message: assistantMessage(event["partial"]),
      };

    case "text_end":
    case "thinking_end":
    case "toolcall_end":
    case "image_end": {
      const index = contentIndex(event);
      const message = assistantMessage(event["partial"]);

      // The message can be newer than the event. If OMP has just found out that a text is
      // thinking, `text_end` already comes with the thinking, whose own events follow.
      // Without this check, the thinking would be shown twice (live, OMP 19.8.14).
      if (event["type"] !== `${message.content[index]?.type.toLowerCase()}_end`) {
        return { type: "ignored" };
      }

      return {
        type: "block",
        contentIndex: index,
        ended: true,
        message: message,
      };
    }

    case "done":
      return {
        type: "done",
        message: assistantMessage(event["message"]),
      };
    case "error":
      throw streamFailure(event);
    default:
      return { type: "ignored" };
  }
}

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    throw new GatewayProtocolError("The OMP gateway sent a stream event that is not valid JSON.");
  }
}

/**
 * The position of the event's block in the message.
 */
function contentIndex(event: Record<string, unknown>): number {
  const index = finiteNumber(event["contentIndex"]);

  if (index === undefined || !Number.isInteger(index) || index < 0) {
    throw new GatewayProtocolError(`The OMP gateway sent a ${String(event["type"])} event without a content index.`);
  }

  return index;
}

/**
 * Checks a message of the stream as far as the extension relies on it. Everything else in
 * it stays as it is.
 */
function assistantMessage(value: unknown): AssistantMessage {
  if (
    !isRecord(value) ||
    value["role"] !== "assistant" ||
    !Array.isArray(value["content"]) ||
    typeof value["api"] !== "string" ||
    typeof value["provider"] !== "string" ||
    typeof value["model"] !== "string" ||
    !value["content"].every(isBlock)
  ) {
    throw new GatewayProtocolError("The OMP gateway sent a message in an unknown format.");
  }

  return value as AssistantMessage;
}

/**
 * Whether a block has the fields its type needs. Unknown types are fine, because they are
 * only sent back.
 */
function isBlock(value: unknown): value is WireBlock {
  if (!isRecord(value) || typeof value["type"] !== "string") {
    return false;
  }

  switch (value["type"]) {
    case "text":
      return typeof value["text"] === "string";
    case "thinking":
      return typeof value["thinking"] === "string";
    case "toolCall":
      return typeof value["id"] === "string" && typeof value["name"] === "string";
    default:
      return true;
  }
}

/**
 * Turns an `error` event into an error for the user.
 *
 * If the provider failed, the details are in the unfinished message at `error`. If the
 * gateway's own stream broke, there is no message and `errorMessage` is on the event itself.
 */
function streamFailure(event: Record<string, unknown>): GatewayError {
  const error = isRecord(event["error"]) ? event["error"] : event;
  const message =
    nonEmptyString(error["errorMessage"]) ?? (event["reason"] === "aborted" ? "The request was aborted." : undefined);
  return modelRequestError(message, finiteNumber(error["errorStatus"]));
}
