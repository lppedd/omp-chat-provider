import type { ExtensionContext, SecretStorage } from "vscode";
import type { Connection } from "../chat/registry.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { ConfigurationTarget, InputBoxValidationSeverity, window, workspace } from "vscode";
import { IExtensionContext } from "../tokens.ts";

const TOKEN_KEY = "omp.gatewayToken";
/**
 * Where `omp auth-gateway serve` listens unless it is told otherwise. It is also the
 * default of the setting `ompChatProvider.gatewayUrl` in `package.json`.
 */
const DEFAULT_URL = "http://127.0.0.1:4000";

/**
 * The gateway's address and token. The address is an ordinary setting,
 * `ompChatProvider.gatewayUrl`. The token is a password, so it is kept in VS Code's
 * SecretStorage and never in a settings file.
 */
export class ConnectionSettings implements Connection {
  private readonly secrets: SecretStorage;

  constructor(@Inject(IExtensionContext) context: ExtensionContext) {
    this.secrets = context.secrets;
  }

  get url(): string {
    return normalizeUrl(workspace.getConfiguration("ompChatProvider").get<string>("gatewayUrl", DEFAULT_URL));
  }

  async token(): Promise<string | undefined> {
    return this.secrets.get(TOKEN_KEY);
  }

  async clearToken(): Promise<void> {
    await this.secrets.delete(TOKEN_KEY);
  }

  /**
   * Asks for the address and saves it in the user's settings. Returns `false` if the user
   * cancels.
   */
  async promptUrl(): Promise<boolean> {
    const value = await window.showInputBox({
      title: "OMP Gateway URL",
      prompt: "Address of the gateway started with `omp auth-gateway serve`.",
      value: this.url,
      ignoreFocusOut: true,
      validateInput: checkUrl,
    });

    if (value === undefined) {
      return false;
    }

    await workspace
      .getConfiguration("ompChatProvider")
      .update("gatewayUrl", normalizeUrl(value), ConfigurationTarget.Global);
    return true;
  }

  /**
   * Asks for the token and saves it. An empty answer removes it, for gateways that run
   * without one. Returns `false` if the user cancels.
   */
  async promptToken(): Promise<boolean> {
    const value = await window.showInputBox({
      title: "OMP Gateway Token",
      prompt: "Paste the output of `omp auth-gateway token`. Leave empty if the gateway runs with --no-auth.",
      password: true,
      ignoreFocusOut: true,
    });

    if (value === undefined) {
      return false;
    }

    if (value.trim() === "") {
      await this.clearToken();
    } else {
      await this.secrets.store(TOKEN_KEY, value.trim());
    }

    return true;
  }
}

/**
 * Brings an address into the form the client expects. A trailing `/v1` is removed, because
 * OpenAI-compatible programs want it in the address and people copy it from there.
 */
export function normalizeUrl(value: string): string {
  return value.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

/**
 * Checks an address while the user types. Returns an error, a warning if the connection
 * would be unencrypted, or `undefined` if all is well.
 */
export function checkUrl(
  value: string,
): string | { message: string; severity: InputBoxValidationSeverity } | undefined {
  let url: URL;

  try {
    url = new URL(value.trim());
  } catch {
    return "Enter a valid URL.";
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "Use an http:// or https:// URL.";
  }

  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return "Enter only the address. The token is asked for separately.";
  }

  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    return {
      message: "The token and your chats will be sent unencrypted to this address.",
      severity: InputBoxValidationSeverity.Warning,
    };
  }

  return undefined;
}
