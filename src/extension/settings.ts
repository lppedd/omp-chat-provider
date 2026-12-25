import type { ExtensionContext, SecretStorage } from "vscode";
import type { Connection } from "../gateway/connection.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { ConfigurationTarget, InputBoxValidationSeverity, window, workspace } from "vscode";
import { isRecord } from "../shared.ts";
import { IExtensionContext } from "../tokens.ts";

/**
 * The name of the token in VS Code's SecretStorage.
 */
export const TOKEN_KEY = "omp.gatewayToken";

/**
 * Where `omp auth-gateway serve` listens unless it is told otherwise. It is also the
 * default of the setting `ompChatProvider.gatewayUrl` in `package.json`.
 */
const DEFAULT_URL = "http://127.0.0.1:4000";

/**
 * The gateway's address and token. The address is an ordinary setting,
 * `ompChatProvider.gatewayUrl`. The token is a password, so it is kept in VS Code's
 * SecretStorage and never in a settings file.
 *
 * The token is stored together with the address it was entered for. After a change of the
 * address, the old token is therefore not sent to the new one.
 */
export class ConnectionSettings implements Connection {
  private readonly secrets: SecretStorage;

  constructor(@Inject(IExtensionContext) context: ExtensionContext) {
    this.secrets = context.secrets;
  }

  get url(): string {
    return normalizeUrl(workspace.getConfiguration("ompChatProvider").get<string>("gatewayUrl", DEFAULT_URL));
  }

  async token(url: string): Promise<string | undefined> {
    const stored = await this.secrets.get(TOKEN_KEY);

    if (stored === undefined) {
      return undefined;
    }

    const entry = parseEntry(stored);

    if (entry === undefined) {
      // Up to version 0.2.0, the token was stored without an address.
      await this.storeToken(url, stored);
      return stored;
    }

    return entry.url === url ? entry.token : undefined;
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
      await this.storeToken(this.url, value.trim());
    }

    return true;
  }

  private async storeToken(url: string, token: string): Promise<void> {
    await this.secrets.store(TOKEN_KEY, JSON.stringify({ url: url, token: token }));
  }
}

/**
 * Reads a stored token and its address. Returns `undefined` if it is a token without an
 * address.
 */
function parseEntry(stored: string): { url: string; token: string } | undefined {
  try {
    const entry: unknown = JSON.parse(stored);
    return isRecord(entry) && typeof entry["url"] === "string" && typeof entry["token"] === "string"
      ? { url: entry["url"], token: entry["token"] }
      : undefined;
  } catch {
    return undefined;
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
