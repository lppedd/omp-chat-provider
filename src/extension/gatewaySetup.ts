import type { ExtensionContext } from "vscode";
import process from "node:process";
import { Inject } from "@lppedd/di-wise-neo";
import { commands, ProgressLocation, window } from "vscode";
import { GatewayTokenError } from "../gateway/errors.ts";
import { errorMessage, plainText } from "../shared.ts";
import { IExtensionContext } from "../injectionTokens.ts";
import { Quotas } from "../quota/quotas.ts";
import { GatewayLauncher } from "../launch/gatewayLauncher.ts";
import { CommandId } from "./commandId.ts";
import { GatewayConnection } from "./gatewayConnection.ts";
import { ExtensionSettings } from "./settings.ts";
import { StoredGatewayEndpoint } from "./storedGatewayEndpoint.ts";

/**
 * Remembers that the extension has started before, whether or not it could connect.
 */
const WELCOMED_KEY = "omp.welcomed";

/**
 * Connects to the gateway, says whether it worked and offers help if it didn't.
 */
export class GatewaySetup {
  constructor(
    @Inject(IExtensionContext) private readonly context: ExtensionContext,
    @Inject(StoredGatewayEndpoint) private readonly endpoint: StoredGatewayEndpoint,
    @Inject(GatewayConnection) private readonly connection: GatewayConnection,
    @Inject(Quotas) private readonly quotas: Quotas,
    @Inject(GatewayLauncher) private readonly launcher: GatewayLauncher,
    @Inject(ExtensionSettings) private readonly settings: ExtensionSettings,
  ) {}

  /**
   * Connects when VS Code starts. A failure is shown only the very first time, when
   * nothing is set up yet. Later it would be a nuisance for people who start their
   * gateway only when they need it.
   */
  async welcome(): Promise<void> {
    await this.connection.refresh();

    if (this.context.globalState.get<boolean>(WELCOMED_KEY, false)) {
      return;
    }

    await this.context.globalState.update(WELCOMED_KEY, true);

    if (this.connection.error !== undefined) {
      await this.offerFix(this.connection.error);
    }
  }

  /**
   * Saves the address and the token for it, and connects.
   */
  async connect(url: string, token: string): Promise<void> {
    await this.endpoint.save(url, token);
    await this.refresh();
  }

  /**
   * Removes the token. The connection notices it and reconnects without one, in all windows.
   */
  async clearToken(): Promise<void> {
    const wasStored = await this.endpoint.clearToken();
    void window.showInformationMessage(
      wasStored ? "The OMP gateway token was removed." : "There is no stored OMP gateway token.",
    );
  }

  /**
   * Reads the models again and tells the user how it went. Until then, the status bar
   * shows that something is going on. A gateway that doesn't answer is given up after 15 seconds.
   *
   * The quotas are read again too, however recent they are, because whoever asks for a
   * refresh expects everything to be new. The message doesn't wait for them. If they
   * can't be read, the status bar tells it.
   */
  async refresh(): Promise<void> {
    await window.withProgress(
      {
        location: ProgressLocation.Window,
        title: "Connecting to the OMP gateway…",
      },
      async () => this.connection.reconnect(),
    );

    if (this.connection.error !== undefined) {
      void this.offerFix(this.connection.error);
    } else {
      void this.quotas.refresh();
      void window.showInformationMessage(
        `OMP gateway connected: ${this.connection.discovery?.models.length ?? 0} chat models.`,
      );
    }
  }

  /**
   * Stops the gateway and the broker, if this extension has started them. Asks before,
   * because all windows use them.
   */
  async stopGateway(): Promise<void> {
    const label = "Stop";
    const detail =
      "Replies that are still arriving are cut off, in other windows too. The gateway is no longer started automatically." +
      // There is no gentle way to end a process there, see `LaunchedProcesses.stop`.
      (process.platform === "win32" ? " If OMP is renewing a login at this moment, you have to sign in again." : "");
    const picked = await window.showWarningMessage(
      "Stop the OMP gateway that this extension has started?",
      { modal: true, detail: detail },
      label,
    );

    if (picked !== label) {
      return;
    }

    const { stopped, left } = await this.launcher.stop();
    await this.connection.reconnect();

    if (left.includes("gateway")) {
      void window.showWarningMessage("The OMP gateway could not be stopped.");
    } else if (left.includes("broker")) {
      void window.showInformationMessage(
        "The OMP gateway was stopped. Its broker is still busy, probably with renewing a login, and ends when that is done.",
      );
    } else {
      void window.showInformationMessage(
        stopped.length === 0
          ? "No OMP gateway is running that this extension has started."
          : "The OMP gateway was stopped. It is no longer started automatically.",
      );
    }
  }

  /**
   * Shows a connection error with a button that runs the matching command.
   *
   * Many failing requests don't pile up messages, because VS Code replaces a message by a
   * new one that is the same. Don't keep back errors while an earlier message is
   * unanswered: VS Code hides it after a while, but never reports that, so the user would
   * see nothing any more.
   */
  async offerFix(error: unknown): Promise<void> {
    const rejected = error instanceof GatewayTokenError;

    if (await this.launcher.canOffer(error)) {
      const start = "Start Automatically";
      const picked = await window.showWarningMessage(
        "The OMP gateway isn't running. This extension can start it when needed. " +
          "It then keeps running after VS Code is closed, until you choose Stop Gateway.",
        start,
        "Configure",
      );

      if (picked === start) {
        await this.settings.setStartsGateway(true);
        await this.refresh();
      } else if (picked !== undefined) {
        await commands.executeCommand(CommandId.Configure);
      }

      return;
    }

    const label = rejected ? "Set Token" : "Configure";
    const message = rejected ? error.title : plainText(errorMessage(error));
    const picked = await window.showWarningMessage(message, label);

    if (picked === label) {
      // The command also shows an error if saving fails.
      await commands.executeCommand(rejected ? CommandId.SetToken : CommandId.Configure);
    }
  }
}
