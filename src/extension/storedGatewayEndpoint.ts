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
 * The gateway's address and token, as the user has stored them. The address comes from
 * the settings. The token is a password, so it is kept in VS Code's SecretStorage and
 * never in a settings file.
 *
 * The token is stored together with the address it was entered for. After a change of the
 * address, the old token is therefore not sent to the new one.
 */
export class StoredGatewayEndpoint implements GatewayEndpoint {
  private readonly changed = new EventEmitter<void>();
  private readonly secrets: SecretStorage;
  private readonly subscriptions: readonly Disposable[];

  /**
   * Whether `save` is running. A change is then only noted in `changedWhileSaving`.
   */
  private saving = false;

  private changedWhileSaving = false;

  /**
   * The token that OMP on this computer has told us, see `useToken`.
   */
  private reported: { readonly url: string; readonly token: string } | undefined;

  readonly onDidChange = this.changed.event;

  constructor(
    @Inject(IExtensionContext) context: ExtensionContext,
    @Inject(ExtensionSettings) private readonly settings: ExtensionSettings,
  ) {
    this.secrets = context.secrets;
    this.subscriptions = [
      settings.onDidChangeGatewayUrl(() => this.reportChange()),
      // Also fires in the other windows, which share the token.
      this.secrets.onDidChange((event) => {
        if (event.key === TOKEN_KEY) {
          this.reportChange();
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
    if (this.reported?.url === url) {
      return this.reported.token;
    }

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
   * Saves the address and the token for it. An empty token removes the stored one, for
   * gateways that run without one.
   *
   * What is already stored isn't written again, because everyone would connect anew for nothing.
   * If something changes, `onDidChange` fires only once both are saved. Between the two,
   * there is no token for the new address, so an attempt to connect would fail.
   */
  async save(url: string, token: string): Promise<void> {
    this.saving = true;

    try {
      await this.settings.setGatewayUrl(url);
      await this.storeToken(normalizeUrl(url), token.trim());
    } finally {
      this.saving = false;

      if (this.changedWhileSaving) {
        this.changedWhileSaving = false;
        this.changed.fire();
      }
    }
  }

  /**
   * Uses this token for the address instead of the stored one, until either is changed.
   * Returns whether it is another one than before.
   *
   * It is not stored, because windows on this computer and on remote ones share the stored
   * token, while `127.0.0.1` is another computer for each of them. They would replace each
   * other's token again and again.
   */
  async useToken(url: string, token: string): Promise<boolean> {
    const changed = (await this.getToken(url)) !== token;
    this.reported = { url: url, token: token };
    return changed;
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }

    this.changed.dispose();
  }

  private async storeToken(url: string, token: string): Promise<void> {
    const entry = token === "" ? undefined : JSON.stringify({ url: url, token: token });

    if (entry === (await this.secrets.get(TOKEN_KEY))) {
      return;
    }

    if (entry === undefined) {
      await this.secrets.delete(TOKEN_KEY);
    } else {
      await this.secrets.store(TOKEN_KEY, entry);
    }
  }

  /**
   * Reports a change, or remembers it until `save` is done.
   */
  private reportChange(): void {
    this.reported = undefined;

    if (this.saving) {
      this.changedWhileSaving = true;
    } else {
      this.changed.fire();
    }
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
