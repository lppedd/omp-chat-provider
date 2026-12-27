import type { Disposable } from "vscode";
import { ConfigurationTarget, EventEmitter, InputBoxValidationSeverity, workspace } from "vscode";
import { nonEmptyString } from "../shared.ts";

/**
 * What the names of this extension's settings start with.
 */
const SECTION = "ompChatProvider";

/**
 * Where `omp auth-gateway serve` listens unless it is told otherwise. It is also the
 * default of the setting `ompChatProvider.gatewayUrl` in `package.json`.
 */
const DEFAULT_URL = "http://127.0.0.1:4000";

/**
 * What the user has entered for a setting.
 */
export type Setting<Value> =
  | { readonly status: "ok"; readonly value: Value }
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
  private readonly gatewayUrlChanged = new EventEmitter<void>();
  private readonly startGatewayChanged = new EventEmitter<void>();
  private readonly subscription: Disposable;
  readonly onDidChangeGatewayUrl = this.gatewayUrlChanged.event;

  /**
   * Fires when starting the gateway was turned on or off, or has to use another `omp`.
   */
  readonly onDidChangeStartGateway = this.startGatewayChanged.event;

  constructor() {
    this.subscription = workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`${SECTION}.gatewayUrl`)) {
        this.gatewayUrlChanged.fire();
      }

      if (event.affectsConfiguration(`${SECTION}.startGateway`) || event.affectsConfiguration(`${SECTION}.ompPath`)) {
        this.startGatewayChanged.fire();
      }
    });
  }

  /**
   * The gateway's address. Without an entry in the settings, it is the default. If the
   * entry is empty or wrong, the default is not used, because the user would not notice
   * that it is another gateway.
   */
  getGatewayUrl(): Setting<string> {
    const entry = workspace.getConfiguration(SECTION).get<unknown>("gatewayUrl", DEFAULT_URL);

    if (entry === null || (typeof entry === "string" && entry.trim() === "")) {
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
      : { status: "ok", value: normalizeUrl(entered) };
  }

  /**
   * Saves the address in the user's settings, unless it is the current one.
   */
  async setGatewayUrl(url: string): Promise<void> {
    const current = this.getGatewayUrl();
    const normalized = normalizeUrl(url);

    if (current.status === "ok" && current.value === normalized) {
      return;
    }

    await workspace.getConfiguration(SECTION).update("gatewayUrl", normalized, ConfigurationTarget.Global);
  }

  /**
   * Whether to remove from VS Code's system prompt what tells the model that it is Copilot.
   * Anything but `true` counts as off, which is the default.
   */
  removesCopilotMentions(): boolean {
    return workspace.getConfiguration(SECTION).get<unknown>("removeCopilotMentions") === true;
  }

  /**
   * Whether to start the gateway if it isn't running. Anything but `true` counts as off,
   * which is the default.
   */
  startsGateway(): boolean {
    return workspace.getConfiguration(SECTION).get<unknown>("startGateway") === true;
  }

  async setStartsGateway(starts: boolean): Promise<void> {
    await workspace.getConfiguration(SECTION).update("startGateway", starts, ConfigurationTarget.Global);
  }

  /**
   * Where the `omp` program is, or `undefined` if the extension should look for it.
   */
  getOmpPath(): string | undefined {
    return nonEmptyString(workspace.getConfiguration(SECTION).get<unknown>("ompPath"))?.trim();
  }

  dispose(): void {
    this.subscription.dispose();
    this.gatewayUrlChanged.dispose();
    this.startGatewayChanged.dispose();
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
