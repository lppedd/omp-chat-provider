import { ModelRegistry } from "../../src/chat/registry.ts";

/**
 * Connects the extension's model registry to a gateway, without VS Code.
 */
export function createClient(url: string, token: string | undefined) {
  const logs: string[] = [];
  const log = {
    info: (line: string) => logs.push(line),
    warn: (line: string) => logs.push(line),
    error: (line: string) => logs.push(line),
  } as never;
  const registry = new ModelRegistry({ url: url, token: async () => token }, log);
  return {
    logs: logs,
    registry: registry,
    models: async () => registry.refresh(),
  };
}
