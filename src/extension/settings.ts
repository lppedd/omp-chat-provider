import { isDeepStrictEqual } from "node:util";
import type { Disposable } from "vscode";
import type { EndpointChange } from "../gateway/endpoint.ts";
import { ConfigurationTarget, EventEmitter, InputBoxValidationSeverity, workspace } from "vscode";

/**
 * What the names of this extension's settings start with.
 */
const SECTION = "ompChatProvider";

/**
 * What the user has entered for a setting.
 */
export type Setting<Value> =
  | {
      readonly status: "ok";

      /**
       * What was entered, as text. The user finds it unchanged in the box for the setting.
       */
      readonly entered: string;

      /**
       * What the extension uses. It can differ from what was entered, such as an address
       * without its `/v1`.
       */
      readonly value: Value;
    }
  | { readonly status: "missing" }
  | {
      readonly status: "error";

      /**
       * What was entered, as text. Show it only in the box where the user corrects it,
       * because it may contain a password.
       */
      readonly entered: string;

      /**
       * What is wrong with it, for the user. It never repeats what was entered.
       */
      readonly reason: string;
    };

/**
 * This extension's own settings, as listed in `package.json`.
 *
 * VS Code doesn't check what is in `settings.json`. Every setting is therefore checked
 * here, and TypeScript lets nobody use the value without asking for the outcome.
 */
export class ExtensionSettings {
  private readonly gatewayUrlChanged = new EventEmitter<EndpointChange>();
  private readonly subscription: Disposable;

  /**
   * The outcome of `getGatewayUrl` after the last change of the settings.
   */
  private lastGatewayUrl = this.getGatewayUrl();

  /**
   * Fires if the user has changed the entry, and tells whether the extension uses another
   * address now.
   */
  readonly onDidChangeGatewayUrl = this.gatewayUrlChanged.event;

  constructor() {
    // The event can't tell whether the address has changed. If an entry such as
    // `"ompChatProvider": 5` is removed, it names only `ompChatProvider`.
    this.subscription = workspace.onDidChangeConfiguration(() => {
      const last = this.lastGatewayUrl;
      const url = this.getGatewayUrl();

      if (!isDeepStrictEqual(url, last)) {
        this.lastGatewayUrl = url;
        const isSame = url.status === "ok" && last.status === "ok" && url.value === last.value;
        this.gatewayUrlChanged.fire(isSame ? "rewritten" : "replaced");
      }
    });
  }

  /**
   * The gateway's address.
   *
   * Without an entry in the settings, VS Code returns the default from `package.json`,
   * which is where `omp auth-gateway serve` listens unless it is told otherwise.
   * If the entry is empty or wrong, the default is not used,
   * because the user would not notice that it is another gateway.
   */
  getGatewayUrl(): Setting<string> {
    // VS Code finds nothing, not even the default, if the settings have something other than
    // an object under `ompChatProvider`, such as a number.
    const entry = workspace.getConfiguration(SECTION).get<unknown>("gatewayUrl");

    if (entry == null || (typeof entry === "string" && entry.trim() === "")) {
      return { status: "missing" };
    }

    const entered = typeof entry === "string" ? entry : JSON.stringify(entry);
    const problem = checkUrl(entered);
    return typeof problem === "string"
      ? {
          status: "error",
          entered: entered,
          reason: problem,
        }
      : {
          status: "ok",
          entered: entered,
          value: normalizeUrl(entered),
        };
  }

  /**
   * Saves the address in the user's settings as it was entered, unless it is already there.
   */
  async setGatewayUrl(url: string): Promise<void> {
    const current = this.getGatewayUrl();
    const entered = url.trim();

    if (current.status === "ok" && current.entered.trim() === entered) {
      return;
    }

    await workspace.getConfiguration(SECTION).update("gatewayUrl", entered, ConfigurationTarget.Global);
  }

  /**
   * Whether to remove from VS Code's system prompt what tells the model that it is Copilot.
   * Anything but `true` counts as off, which is the default.
   */
  removesCopilotMentions(): boolean {
    return workspace.getConfiguration(SECTION).get<unknown>("removeCopilotMentions") === true;
  }

  dispose(): void {
    this.subscription.dispose();
    this.gatewayUrlChanged.dispose();
  }
}

/**
 * Brings an address into the form the client expects. A trailing `/v1` is removed,
 * because OpenAI-compatible programs want it in the address and people copy it from there.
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

  // An empty query or fragment, as in "http://host/#", is not in `search` or `hash`, but it
  // would still swallow the path of every request.
  if (url.username !== "" || url.password !== "" || /[?#]/.test(value)) {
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
