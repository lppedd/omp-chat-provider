import type { convertMessages } from "./convert.ts";

/**
 * A sentence in the system prompt with which Copilot Chat asks for a summary in a request of
 * its own. In VS Code 1.151.1 the prompt starts with it, but it may be anywhere, so that a
 * new sentence before it doesn't matter. `SUMMARY_INSTRUCTION` must match too, which keeps
 * ordinary chats apart.
 */
const SUMMARY_SYSTEM_PROMPT = "Your task is to create a comprehensive, detailed summary of the entire conversation";

/**
 * How the last user message of such a request starts.
 */
const SUMMARY_INSTRUCTION = "Summarize the conversation history so far";

/**
 * Recognizes a summary request that shares nothing worth caching with the chat it summarizes.
 *
 * When a chat outgrows the model's context window, Copilot asks the model for a summary
 * and continues with that. It does so in two ways:
 *
 * - Usually it repeats the chat unchanged and adds one message with the instructions.
 *   Almost all of that comes from the provider's prompt cache. Such a request must be
 *   sent exactly as it is, so it is deliberately not recognized here.
 * - The Local harness also has a request with a system prompt of its own, for `/compact`
 *   and for chats that suddenly don't fit any more. Nothing can come from the cache, and
 *   no later request starts the same way.
 *
 * VS Code doesn't mark the second kind, so only Copilot's wording gives it away. Both
 * sentences must be there, because an ordinary chat may quote one of them. If Copilot
 * changes them, the request is sent like any other, which is only more expensive.
 */
export function isSeparateSummary({ systemPrompt, messages }: ReturnType<typeof convertMessages>): boolean {
  const last = messages.at(-1);
  return (
    last?.role === "user" &&
    systemPrompt.some((prompt) => prompt.includes(SUMMARY_SYSTEM_PROMPT)) &&
    last.content.some((block) => block.type === "text" && block.text.trimStart().startsWith(SUMMARY_INSTRUCTION))
  );
}
