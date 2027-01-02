/**
 * What each VS Code harness does to a reply before sending it back as history.
 * Written from the VS Code 1.151.1 sources: `toolCalling.tsx` and `extChatEndpoint.ts`
 * (Local), `agentHostByokLmHandler.ts` and `byokResponsesTranslation.ts` (Copilot).
 * `npm run test:vscode` checks the real thing.
 */
import {
  LanguageModelDataPart,
  LanguageModelTextPart,
  LanguageModelToolCallPart,
  LanguageModelToolResultPart,
} from "vscode";
// The stable types have no thinking part yet.
import { LanguageModelThinkingPart } from "./vscode.ts";

export type Part =
  | LanguageModelTextPart
  | LanguageModelDataPart
  | LanguageModelThinkingPart
  | LanguageModelToolCallPart
  | LanguageModelToolResultPart;

export interface Message {
  readonly role: number;
  content: Part[];
  readonly name: undefined;
}

export const user = (...content: Array<string | Part>): Message => ({
  role: 1,
  name: undefined,
  content: content.map((part) => (typeof part === "string" ? new LanguageModelTextPart(part) : part)),
});

export const assistant = (...content: Part[]): Message => ({ role: 2, name: undefined, content: content });

export const system = (text: string): Message => ({
  role: 3,
  name: undefined,
  content: [new LanguageModelTextPart(text)],
});

export const toolResult = (callId: string, text: string): Message =>
  user(new LanguageModelToolResultPart(callId, [new LanguageModelTextPart(text)]));

/**
 * All thinking that was passed on, in one piece.
 */
export function shownThinking(parts: readonly unknown[]): string {
  return parts.flatMap((part) => (part instanceof LanguageModelThinkingPart ? part.value : [])).join("");
}

export function text(parts: readonly Part[]): string {
  return parts
    .filter((part) => part instanceof LanguageModelTextPart)
    .map((part) => part.value)
    .join("");
}

export function calls(parts: readonly Part[]): LanguageModelToolCallPart[] {
  return parts.filter((part) => part instanceof LanguageModelToolCallPart);
}

/**
 * What the Local harness makes of a reply: the marker with another prefix, then thinking,
 * then text, then tool calls. It keeps thinking only during the current turn.
 */
export function localHistory(parts: readonly Part[], currentTurn: boolean = true): Message {
  const marker = parts.findLast(
    (part) => part instanceof LanguageModelDataPart && part.mimeType === "stateful_marker",
  ) as LanguageModelDataPart | undefined;
  const thinking = parts.filter((part) => part instanceof LanguageModelThinkingPart);
  const content: Part[] = [];

  if (marker !== undefined) {
    const value = new TextDecoder().decode(marker.data);
    content.push(LanguageModelDataPart.text(`rewritten/model${value.slice(value.indexOf("\\"))}`, "stateful_marker"));
  }

  if (currentTurn && thinking.length > 0) {
    content.push(
      new LanguageModelThinkingPart(
        thinking.map((part) => part.value).join(""),
        thinking[0]!.id,
        Object.assign({}, ...thinking.map((part) => part.metadata)) as Record<string, unknown>,
      ),
    );
  }

  if (text(parts).length > 0) {
    content.push(new LanguageModelTextPart(text(parts)));
  }

  return assistant(...content, ...calls(parts));
}

/**
 * What the Copilot harness makes of a reply. It drops markers and keeps the order.
 * Neighboring thinking parts with the same id are joined, and the last metadata wins.
 */
export function copilotHistory(parts: readonly Part[]): Message {
  const content: Part[] = [];

  for (const part of parts) {
    const previous = content.at(-1);

    if (part instanceof LanguageModelDataPart) {
      continue;
    }

    if (part instanceof LanguageModelThinkingPart) {
      if (!part.id?.startsWith("rs")) {
        throw new Error('The Agent Host replaces ids that do not start with "rs".');
      }

      const encrypted = part.metadata?.["encrypted_content"];
      const joined = previous instanceof LanguageModelThinkingPart && previous.id === part.id ? previous : undefined;

      if (joined !== undefined) {
        content.pop();
      }

      const metadata = encrypted === undefined ? joined?.metadata : { encrypted_content: encrypted };
      content.push(
        new LanguageModelThinkingPart([String(joined?.value ?? "") + String(part.value)], part.id, metadata),
      );
    } else if (part instanceof LanguageModelTextPart && previous instanceof LanguageModelTextPart) {
      content.pop();
      content.push(new LanguageModelTextPart(previous.value + part.value));
    } else {
      content.push(part);
    }
  }

  return assistant(...content);
}
