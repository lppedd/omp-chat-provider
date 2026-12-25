import type { ExtensionContext } from "vscode";
import { Inject } from "@lppedd/di-wise-neo";
import { window } from "vscode";
import { ModelRegistry } from "../chat/registry.ts";
import { GatewayTokenError } from "../gateway/errors.ts";
import { errorMessage, plainText } from "../shared.ts";
import { IExtensionContext } from "../tokens.ts";
import { checkUrl, ConnectionSettings } from "./settings.ts";

/**
 * Remembers that a connection error was shown once after installing.
 */
const WELCOMED_KEY = "omp.welcomed";

/**
 * Guides the user through connecting to the gateway: asks for address and token, says
 * whether it worked and offers help if it didn't.
 */
export class GatewaySetup {
  constructor(
    @Inject(IExtensionContext) private readonly context: ExtensionContext,
    @Inject(ConnectionSettings) private readonly settings: ConnectionSettings,
    @Inject(ModelRegistry) private readonly registry: ModelRegistry,
  ) {}

  /**
   * Connects when VS Code starts. A failure is shown only the very first time, when
   * nothing is set up yet. Later it would be a nuisance for people who start their
   * gateway only when they need it.
   */
  async welcome(): Promise<void> {
    await this.registry.refresh();

    if (this.registry.error === undefined || this.context.globalState.get<boolean>(WELCOMED_KEY, false)) {
      return;
    }

    await this.context.globalState.update(WELCOMED_KEY, true);
    await this.offerFix(this.registry.error);
  }

  /**
   * Asks for the address and the token, saves both and connects. If the user cancels
   * either, nothing changes.
   */
  async configure(): Promise<void> {
    const url = await this.askUrl();
    const token = url === undefined ? undefined : await this.askToken();

    if (url !== undefined && token !== undefined) {
      // The token is stored for the current address, so the address comes first.
      await this.settings.setUrl(url);
      await this.settings.setToken(token);
      await this.refresh();
    }
  }

  /**
   * Asks only for the token, then connects.
   */
  async setToken(): Promise<void> {
    const token = await this.askToken();

    if (token !== undefined) {
      await this.settings.setToken(token);
      await this.refresh();
    }
  }

  /**
   * Removes the token. `activate` notices it and reconnects without one, in all windows.
   */
  async clearToken(): Promise<void> {
    await this.settings.clearToken();
    void window.showInformationMessage("The OMP gateway token was removed.");
  }

  /**
   * Reads the models again and tells the user how it went.
   */
  async refresh(): Promise<void> {
    const models = await this.registry.refresh(true);

    if (this.registry.error !== undefined) {
      void this.offerFix(this.registry.error);
    } else {
      void window.showInformationMessage(`OMP gateway connected: ${models.length} chat models.`);
    }
  }

  /**
   * Shows a connection error with a button that opens the matching prompt.
   *
   * Many failing requests don't pile up messages, because VS Code replaces a message by a
   * new one that is the same. Don't keep back errors while an earlier message is
   * unanswered: VS Code hides it after a while, but never reports that, so the user would
   * see nothing any more.
   */
  async offerFix(error: unknown): Promise<void> {
    const rejected = error instanceof GatewayTokenError;
    const label = rejected ? "Set Token" : "Configure";
    const picked = await window.showWarningMessage(plainText(errorMessage(error)), label);

    if (picked === label) {
      await (rejected ? this.setToken() : this.configure());
    }
  }

  private async askUrl(): Promise<string | undefined> {
    return window.showInputBox({
      title: "OMP Gateway URL",
      prompt: 'Address of the gateway started with "omp auth-gateway serve".',
      value: this.settings.url,
      ignoreFocusOut: true,
      validateInput: checkUrl,
    });
  }

  private async askToken(): Promise<string | undefined> {
    return window.showInputBox({
      title: "OMP Gateway Token",
      prompt: 'Paste the output of "omp auth-gateway token". Leave empty if the gateway runs with --no-auth.',
      password: true,
      ignoreFocusOut: true,
    });
  }
}
