import type { ProvideLanguageModelChatResponseOptions } from "vscode";
import type { OmpModel } from "../../src/chat/models.ts";
import type { Message, Part } from "./harness.ts";
import { OmpChatProvider } from "../../src/chat/provider.ts";
import { ModelRegistry } from "../../src/chat/registry.ts";
import { ReplyStore } from "../../src/chat/replyStore.ts";

/**
 * Connects the extension's own classes to a gateway, without VS Code. Tests use it to
 * list models and to chat as VS Code would.
 */
export function createClient(url: string, token: string | undefined, storage = "/nonexistent") {
  const logs: string[] = [];
  const log = {
    info: (line: string) => logs.push(line),
    warn: (line: string) => logs.push(line),
    error: (line: string) => logs.push(line),
  } as never;
  const connection = { url: url, token: async () => token };
  const registry = new ModelRegistry(connection, log);
  const store = new ReplyStore(storage, log);
  const rejected = { count: 0 };
  const utilityIds = new Set<string>();
  const provider = new OmpChatProvider(connection, registry, store, log, {
    connect: async () => {},
    onTokenRejected: () => rejected.count++,
    configuredUtilityIds: () => utilityIds,
  });
  const never = {
    isCancellationRequested: false,
    onCancellationRequested: () => ({ dispose() {} }),
  };
  return {
    logs: logs,
    registry: registry,
    store: store,
    provider: provider,
    rejected: rejected,
    utilityIds: utilityIds,
    models: async (): Promise<OmpModel[]> =>
      provider.provideLanguageModelChatInformation({ silent: true }, never as never),
    async chat(
      model: OmpModel,
      messages: readonly Message[],
      options: object = {},
      token: object = never,
    ): Promise<Part[]> {
      const parts: Part[] = [];
      await provider.provideLanguageModelChatResponse(
        model,
        messages as never,
        { toolMode: 1, ...options } as unknown as ProvideLanguageModelChatResponseOptions,
        { report: (part) => void parts.push(part as unknown as Part) },
        token as never,
      );
      return parts;
    },
  };
}
