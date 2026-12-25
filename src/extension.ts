import type { ExtensionContext, QuickPickItem } from "vscode";
import { join } from "node:path";
import { commands, lm, window, workspace } from "vscode";
import { OmpChatProvider } from "./chat/provider.ts";
import { ModelRegistry } from "./chat/registry.ts";
import { ReplyStore } from "./chat/replyStore.ts";
import { ConnectionSettings } from "./extension/settings.ts";
import { affectsUtilityModel, configuredUtilityIds, setUtilityModel } from "./extension/utilityModel.ts";
import { GatewayTokenError } from "./gateway/errors.ts";
import { errorMessage } from "./shared.ts";

/**
 * Remembers that a connection error was shown once after installing.
 */
const WELCOMED_KEY = "omp.welcomed";

/**
 * An entry of the menu. `command` runs when it is picked.
 */
interface MenuEntry extends QuickPickItem {
  readonly command: string;
}

/**
 * The entries of the menu, in this order.
 */
const MENU: readonly MenuEntry[] = [
  {
    label: "$(plug) Configure Gateway Connection",
    command: "ompChatProvider.configure",
  },
  {
    label: "$(key) Set Gateway Token",
    command: "ompChatProvider.setToken",
  },
  {
    label: "$(refresh) Refresh Models",
    command: "ompChatProvider.refresh",
  },
  {
    label: "$(sparkle) Set Utility Model",
    command: "ompChatProvider.setUtilityModel",
  },
  {
    label: "$(trash) Clear Stored Gateway Token",
    command: "ompChatProvider.clearToken",
  },
  {
    label: "$(output) Show Logs",
    command: "ompChatProvider.showLogs",
  },
];

/**
 * Called by VS Code once, shortly after it has started. Creates the parts of the
 * extension, connects them to each other and to VS Code, and tries to reach the gateway.
 */
export function activate(context: ExtensionContext): void {
  const log = window.createOutputChannel("OMP Chat Provider", { log: true });
  const settings = new ConnectionSettings(context.secrets);

  const connection = {
    get url() {
      return settings.url;
    },
    token: async () => settings.token(),
  };

  const registry = new ModelRegistry(connection, log);
  const store = new ReplyStore(join(context.globalStorageUri.fsPath, "replies"), log);
  let askingForToken = false;

  const refresh = async (): Promise<void> => {
    const models = await registry.refresh(true);

    if (registry.error !== undefined) {
      void offerFix(registry.error);
    } else {
      void window.showInformationMessage(`OMP gateway connected: ${models.length} chat models.`);
    }
  };

  const setToken = async (): Promise<void> => {
    if (await settings.promptToken()) {
      await refresh();
    }
  };

  const configure = async (): Promise<void> => {
    if ((await settings.promptUrl()) && (await settings.promptToken())) {
      await refresh();
    }
  };

  /**
   * Shows a connection error with a button that opens the matching prompt. While one such
   * message is open, further errors are not shown, because every failing request would
   * add another.
   */
  const offerFix = async (error: unknown): Promise<void> => {
    if (askingForToken) {
      return;
    }

    askingForToken = true;

    try {
      const [label, action] =
        error instanceof GatewayTokenError ? (["Set Token", setToken] as const) : (["Configure", configure] as const);

      if ((await window.showWarningMessage(errorMessage(error), label)) !== label) {
        return;
      }

      askingForToken = false;
      await action();
    } finally {
      askingForToken = false;
    }
  };

  const provider = new OmpChatProvider(connection, registry, store, log, {
    connect: configure,
    onTokenRejected: () => void offerFix(new GatewayTokenError()),
    configuredUtilityIds: configuredUtilityIds,
  });

  const clearToken = async (): Promise<void> => {
    await settings.clearToken();
    registry.reset();
    void window.showInformationMessage("The OMP gateway token was removed.");
  };

  const manage = async (): Promise<void> => {
    const picked = await window.showQuickPick(MENU, {
      title: "OMP Chat Provider",
      placeHolder:
        registry.error === undefined
          ? `${registry.models.length} chat models from ${settings.url}`
          : errorMessage(registry.error),
    });

    if (picked !== undefined) {
      await commands.executeCommand(picked.command);
    }
  };

  context.subscriptions.push(
    log,
    registry,
    provider,
    lm.registerLanguageModelChatProvider("omp", provider),
    commands.registerCommand("ompChatProvider.manage", manage),
    commands.registerCommand("ompChatProvider.configure", configure),
    commands.registerCommand("ompChatProvider.setToken", setToken),
    commands.registerCommand("ompChatProvider.refresh", refresh),
    commands.registerCommand("ompChatProvider.setUtilityModel", async () => setUtilityModel(await registry.refresh())),
    commands.registerCommand("ompChatProvider.clearToken", clearToken),
    commands.registerCommand("ompChatProvider.showLogs", async () => log.show()),
    workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("ompChatProvider.gatewayUrl")) {
        registry.reset();
        void registry.refresh(true);
      }

      if (affectsUtilityModel((section) => event.affectsConfiguration(section))) {
        provider.republish();
      }
    }),
  );

  void store.prune();
  void welcome();

  /**
   * Connects when VS Code starts. A failure is shown only the very first time, when
   * nothing is set up yet. Later it would be a nuisance for people who start their
   * gateway only when they need it.
   */
  async function welcome(): Promise<void> {
    await registry.refresh();

    if (registry.error === undefined || context.globalState.get<boolean>(WELCOMED_KEY, false)) {
      return;
    }

    await context.globalState.update(WELCOMED_KEY, true);
    await offerFix(registry.error);
  }
}
