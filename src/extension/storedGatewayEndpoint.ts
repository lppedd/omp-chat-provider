import type { Disposable, ExtensionContext, SecretStorage } from "vscode";
import type { GatewayEndpoint } from "../gateway/endpoint.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { EventEmitter } from "vscode";
import { GatewayUrlError } from "../gateway/errors.ts";
import { isRecord } from "../shared.ts";
import { IExtensionContext } from "../injectionTokens.ts";
import { ExtensionSettings, normalizeUrl } from "./settings.ts";

/**
 * The name of the token in VS Code's SecretStorage.
 */
const TOKEN_KEY = "omp.gatewayToken";

/**
 * The gateway's address and token, as the user has stored them. The address comes from the
 * settings. The token is a password, so it is kept in VS Code's SecretStorage and never in a
 * settings file.
 *
 * The token is stored together with the address it was entered for. After a change of the
 * address, the old token is therefore not sent to the new one.
 */
export class StoredGatewayEndpoint implements GatewayEndpoint {
  private readonly changed = new EventEmitter<void>();
  private readonly secrets: SecretStorage;
  private readonly subscriptions: readonly Disposable[];
  readonly onDidChange = this.changed.event;

  constructor(
    @Inject(IExtensionContext) context: ExtensionContext,
    @Inject(ExtensionSettings) private readonly settings: ExtensionSettings,
  ) {
    this.secrets = context.secrets;
    this.subscriptions = [
      settings.onDidChangeGatewayUrl(() => this.changed.fire()),
      // Also fires in the other windows, which share the token.
      this.secrets.onDidChange(({ key }) => {
        if (key === TOKEN_KEY) {
          this.changed.fire();
        }
      }),
    ];
  }

  getUrl(): string {
    const url = this.settings.getGatewayUrl();

    if (url.status !== "ok") {
      throw new GatewayUrlError(url.status === "error" ? url.reason : undefined);
    }

    return url.value;
  }

  async getToken(url: string): Promise<string | undefined> {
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
   * Saves the token for the gateway at `url`. An empty one removes the stored token, for
   * gateways that run without one.
   */
  async setToken(token: string, url: string): Promise<void> {
    if (token.trim() === "") {
      await this.clearToken();
    } else {
      await this.secrets.store(TOKEN_KEY, JSON.stringify({ url: normalizeUrl(url), token: token.trim() }));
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
