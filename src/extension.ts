import type { ExtensionContext } from "vscode";
import { commands, window } from "vscode";

/**
 * Called by VS Code once, shortly after it has started.
 */
export function activate(context: ExtensionContext): void {
  const log = window.createOutputChannel("OMP Chat Provider", { log: true });
  context.subscriptions.push(
    log,
    commands.registerCommand("ompChatProvider.showLogs", () => log.show()),
  );
}
