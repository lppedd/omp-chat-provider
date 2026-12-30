/**
 * Works around a flaw of OMP that costs GPT-6.2 and newer their reasoning when they are used
 * with a ChatGPT login, which OMP calls Codex.
 *
 * OMP builds the history for the model from the blocks of a reply, and leaves out the
 * `status` of tool calls (live, OMP 19.4.1 to 19.9.0).
 *
 * GPT-6.2 takes a call that had one before for a changed history, and drops all reasoning
 * after it. OMP's developers measured that with a real account, and that the `status` alone
 * prevents it (https://github.com/can1357/oh-my-pi/pull/21228).
 *
 * It only happens when OMP sends the whole history after requests with only what was new,
 * for example after a restart of the gateway or a stopped reply.
 *
 * Once the oldest supported OMP adds the `status` itself, this file can go.
 */
import type { AssistantMessage, WireBlock, WireMessage } from "../gateway/protocol.ts";
import { isRecord } from "../shared.ts";

/**
 * The API that OMP uses for a ChatGPT login.
 */
export const CODEX_API = "openai-codex-responses";

/**
 * Notes the `status` of a new reply's tool calls in `codexStatus`, to be saved with them.
 *
 * It is only in OMP's own copy of the items, which we don't save.
 * We have never seen what ChatGPT really sends, but expect it to be `completed`. So only
 * another value is noted, or `null` if there is none.
 * If the usual one were noted too, each call would need an extra thinking part in the
 * Copilot harness, see `isOpaque`.
 */
export function noteCallStatus(reply: AssistantMessage): AssistantMessage {
  const payload = reply["providerPayload"];

  if (reply.api !== CODEX_API || !isRecord(payload) || !Array.isArray(payload["items"])) {
    return reply;
  }

  const items = payload["items"].filter(isRecord).filter((item) => item["type"] === "function_call");
  const unusual = new Map(
    items.filter((item) => item["status"] !== "completed").map((item) => [item["call_id"], item["status"] ?? null]),
  );
  return {
    ...reply,
    content: reply.content.map((block) =>
      block.type === "toolCall" && unusual.has(callId(block))
        ? { ...block, codexStatus: unusual.get(callId(block)) }
        : block,
    ),
  };
}

/**
 * Gives replies with tool calls that were written with a ChatGPT login a `providerPayload`:
 * their items in OpenAI's format, which OMP sends instead of building them itself.
 *
 * OMP's own replies have this field too, but we don't save it. It repeats all texts and the
 * input of the tool calls, and would bring back a call that VS Code has left out.
 * So the items are made of the blocks that are sent anyway. They need no ids, because OMP
 * removes those from the history.
 *
 * These replies are left to OMP:
 * - Those without tool calls, because OMP builds them correctly.
 * - Those of other APIs. With an API key of OpenAI, the field wouldn't help, because
 *   OMP removes the `status` from it.
 * - Those whose tool calls all have an invalid name. OMP removes such calls, and if only
 *   reasoning is left of the items, it removes that too.
 * - Those with a blank text. OMP removes it from the items, and if more reasoning follows,
 *   it removes the reasoning before the text too.
 * - Those with the id of an earlier tool call. OMP gives the later call another id.
 *   With the items, it would send that call twice, once without its result.
 *
 * The tool calls of the last two still lack their `status`, as without this workaround.
 *
 * If the chat goes on with another model, OMP ignores the field.
 */
export function addCodexItems(messages: readonly WireMessage[]): WireMessage[] {
  const known = new Set<string>();

  return messages.map((message) => {
    if (message.role !== "assistant") {
      return message;
    }

    const ids = message.content.filter((block) => block.type === "toolCall").map(callId);
    const repeated = ids.some((id, index) => known.has(id) || ids.indexOf(id) < index);
    ids.forEach((id) => known.add(id));

    if (
      message["api"] !== CODEX_API ||
      repeated ||
      !message.content.some(isValidCall) ||
      message.content.some(isBlank)
    ) {
      return message;
    }

    return {
      ...message,
      providerPayload: {
        type: "openaiResponsesHistory",
        // The items are only this reply. Without `dt`, they would replace all messages before it.
        dt: true,
        items: message.content.flatMap(toItem),
      },
    };
  });
}

/**
 * Whether OMP sends a tool call to OpenAI, which only accepts certain names.
 */
function isValidCall(block: WireBlock): boolean {
  return block.type === "toolCall" && /^[\w-]{1,128}$/.test(String(block["name"]));
}

function isBlank(block: WireBlock): boolean {
  return block.type === "text" && String(block["text"]).trim() === "";
}

/**
 * OpenAI's id of a tool call. OMP's id consists of two, such as `call_1|fc_1`.
 */
export function callId(block: WireBlock): string {
  return String(block["id"]).split("|")[0]!;
}

function toItem(block: WireBlock): object[] {
  switch (block.type) {
    case "thinking": {
      // The signature is the whole item, with the encrypted reasoning.
      // Other providers have other signatures, which can be here too if VS Code has merged
      // their reply with this one. OpenAI doesn't know them.
      const item = parseObject(block["thinkingSignature"]);
      return item?.["type"] === "reasoning" ? [item] : [];
    }

    case "text":
      return [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          phase: parseObject(block["textSignature"])?.["phase"],
          content: [
            {
              type: "output_text",
              // Replaces half an emoji, which isn't valid text.
              // OMP does that too, but not in the items.
              text: String(block["text"]).toWellFormed(),
              annotations: [],
            },
          ],
        },
      ];

    case "toolCall":
      return [
        {
          type: "function_call",
          // `null` means that ChatGPT sent none, see `noteCallStatus`.
          status: block["codexStatus"] === undefined ? "completed" : (block["codexStatus"] ?? undefined),
          call_id: callId(block),
          namespace: block["namespace"],
          name: block["name"],
          arguments: JSON.stringify(block["arguments"]),
        },
      ];

    default:
      return [];
  }
}

/**
 * The object in a signature, or `undefined` if there is none, as in a reply that was stopped
 * before its thinking was complete.
 */
function parseObject(signature: unknown): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(String(signature));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
