import type { Disposable, ExtensionContext, SecretStorage } from "vscode";
import type { GatewayEndpoint } from "../gateway/endpoint.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { ConfigurationTarget, EventEmitter, InputBoxValidationSeverity, workspace } from "vscode";
import { isRecord } from "../shared.ts";
import { IExtensionContext } from "../injectionTokens.ts";

/**
 * The name of the token in VS Code's SecretStorage.
 */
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
 *
 * The token is stored together with the address it was entered for. After a change of the
 * address, the old token is therefore not sent to the new one.
 */
export class ConnectionSettings implements GatewayEndpoint {
  private readonly changed = new EventEmitter<void>();
  private readonly secrets: SecretStorage;
  private readonly subscriptions: readonly Disposable[];
  readonly onDidChange = this.changed.event;

  constructor(@Inject(IExtensionContext) context: ExtensionContext) {
    this.secrets = context.secrets;
    this.subscriptions = [
      workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("ompChatProvider.gatewayUrl")) {
          this.changed.fire();
        }
      }),
      // Also fires in the other windows, which share the token.
      this.secrets.onDidChange(({ key }) => {
        if (key === TOKEN_KEY) {
          this.changed.fire();
        }
      }),
    ];
  }

  get url(): string {
    return normalizeUrl(workspace.getConfiguration("ompChatProvider").get<string>("gatewayUrl", DEFAULT_URL));
  }

  async token(url: string): Promise<string | undefined> {
    const stored = await this.secrets.get(TOKEN_KEY);
    const entry = stored === undefined ? undefined : parseEntry(stored);
    return entry?.url === url ? entry.token : undefined;
  }

  /**
   * Removes the token. Returns whether there was one.
   */
  async clearToken(): Promise<boolean> {
    const stored = await this.secrets.get(TOKEN_KEY);
    await this.secrets.delete(TOKEN_KEY);
    return stored !== undefined;
  }

  /**
   * Saves the address in the user's settings.
   */
  async setUrl(url: string): Promise<void> {
    await workspace
      .getConfiguration("ompChatProvider")
      .update("gatewayUrl", normalizeUrl(url), ConfigurationTarget.Global);
  }

  /**
   * Saves the token for the current address. An empty one removes the stored token, for
   * gateways that run without one.
   */
  async setToken(token: string): Promise<void> {
    if (token.trim() === "") {
      await this.clearToken();
    } else {
      await this.secrets.store(TOKEN_KEY, JSON.stringify({ url: this.url, token: token.trim() }));
    }
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }

    this.changed.dispose();
  }
}

/**
 * Reads a stored token and its address. Returns `undefined` if it is anything else.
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
