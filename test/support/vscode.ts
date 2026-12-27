/**
 * The runtime parts of the `vscode` module that the tested code uses.
 */
import manifest from "../../package.json" with { type: "json" };

export class LanguageModelTextPart {
  constructor(readonly value: string) {}
}

export class LanguageModelThinkingPart {
  constructor(
    readonly value: string | string[],
    readonly id?: string,
    readonly metadata?: Record<string, unknown>,
  ) {}
}

export class LanguageModelToolCallPart {
  constructor(
    readonly callId: string,
    readonly name: string,
    readonly input: object,
  ) {}
}

export class LanguageModelToolResultPart {
  constructor(
    readonly callId: string,
    readonly content: unknown[],
    readonly isError?: boolean,
  ) {}
}

export class LanguageModelDataPart {
  constructor(
    readonly data: Uint8Array,
    readonly mimeType: string,
  ) {}

  static text(value: string, mimeType: string) {
    return new LanguageModelDataPart(new TextEncoder().encode(value), mimeType);
  }

  static json(value: unknown, mimeType: string) {
    return LanguageModelDataPart.text(JSON.stringify(value), mimeType);
  }

  static image(data: Uint8Array, mimeType: string) {
    return new LanguageModelDataPart(data, mimeType);
  }
}

export class LanguageModelError extends Error {
  code = "";

  static make(code: string, message: string = "") {
    return Object.assign(new LanguageModelError(message), { code: code });
  }

  static NoPermissions(message?: string) {
    return LanguageModelError.make("NoPermissions", message);
  }

  static NotFound(message?: string) {
    return LanguageModelError.make("NotFound", message);
  }

  /**
   * VS Code has it, but its typings don't.
   */
  static RateLimited: ((message?: string, retryAfter?: number) => Error) | undefined = (message, retryAfter) =>
    Object.assign(LanguageModelError.make("RateLimited", message), { retryAfter: retryAfter });

  static Blocked(message?: string) {
    return LanguageModelError.make("Blocked", message);
  }
}

export const LanguageModelChatMessageRole = { User: 1, Assistant: 2 };
export const LanguageModelChatToolMode = { Auto: 1, Required: 2 };
export const InputBoxValidationSeverity = { Info: 1, Warning: 2, Error: 3 };
export const ConfigurationTarget = { Global: 1, Workspace: 2 };

export class EventEmitter<T> {
  private listeners = new Set<(value: T) => void>();
  event = (listener: (value: T) => void) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };

  fire(value: T) {
    this.listeners.forEach((listener) => listener(value));
  }

  dispose() {
    this.listeners.clear();
  }
}

/**
 * The user's settings during a test, by their full name. Tests change them directly.
 */
export const settings = new Map<string, unknown>();

/**
 * The settings of the workspace, which win over those of the user.
 */
export const workspaceSettings = new Map<string, unknown>();

const settingChanged = new EventEmitter<{ affectsConfiguration: (section: string) => boolean }>();

const defaults: Record<string, { default: unknown }> = manifest.contributes.configuration.properties;

export const workspace = {
  getConfiguration: (section: string) => ({
    // Like VS Code, it passes on `null`, and knows the defaults in `package.json`.
    get: (key: string, fallback?: unknown) => {
      // For `"ompChatProvider": 5`, VS Code finds nothing, not even the default.
      if (settings.has(section)) {
        return fallback;
      }

      const name = `${section}.${key}`;
      const value = workspaceSettings.has(name) ? workspaceSettings.get(name) : settings.get(name);
      return value === undefined ? defaults[name]?.default : value;
    },
    inspect: (key: string) => ({ globalValue: settings.get(`${section}.${key}`) }),
    update: async (key: string, value: unknown, target?: number) => {
      const changed = target === ConfigurationTarget.Workspace ? workspaceSettings : settings;

      if (value === undefined) {
        changed.delete(`${section}.${key}`);
      } else {
        changed.set(`${section}.${key}`, value);
      }

      settingChanged.fire({ affectsConfiguration: (other) => other === `${section}.${key}` });
    },
  }),
  onDidChangeConfiguration: settingChanged.event,
};

/**
 * A list or an input box. Like VS Code, it shows only one at a time: showing one hides
 * the one before. `visible` is the one on screen. `onShow` lets a test play the user.
 */
export class QuickInput {
  static visible: QuickInput | undefined;
  static onShow: ((input: QuickInput) => void) | undefined;
  readonly accepted = new EventEmitter<void>();
  readonly triggered = new EventEmitter<unknown>();
  readonly hidden = new EventEmitter<void>();
  readonly changed = new EventEmitter<string>();
  readonly onDidAccept = this.accepted.event;
  readonly onDidTriggerButton = this.triggered.event;
  readonly onDidHide = this.hidden.event;
  readonly onDidChangeValue = this.changed.event;
  title = "";
  placeholder = "";
  value = "";
  password = false;
  valueSelection: unknown;
  busy = false;
  buttons: unknown[] = [];
  items: any[] = [];
  activeItems: any[] = [];
  selectedItems: unknown[] = [];
  validationMessage: unknown;

  show() {
    const previous = QuickInput.visible;
    QuickInput.visible = this;
    previous?.hidden.fire();
    QuickInput.onShow?.(this);
  }

  dispose() {
    if (QuickInput.visible === this) {
      QuickInput.visible = undefined;
    }

    this.hidden.fire();
  }
}

export const QuickInputButtons = { Back: {} };

export const version = "1.151.1";
export const env = {};
export const lm = { registerLanguageModelChatProvider: () => ({ dispose() {} }) };

export const window = {
  createOutputChannel: () => ({
    debug() {},
    info() {},
    warn() {},
    error() {},
  }),
  createStatusBarItem: () => ({
    name: "",
    text: "",
    tooltip: undefined,
    command: undefined,
    show() {},
    dispose() {},
  }),
  createQuickPick: () => new QuickInput(),
  createInputBox: () => new QuickInput(),
  showWarningMessage: async (..._items: unknown[]): Promise<unknown> => undefined,
  showInformationMessage: async (..._items: unknown[]): Promise<unknown> => undefined,
  withProgress: async (_options: object, task: () => Promise<unknown>): Promise<unknown> => task(),
  showErrorMessage: async (..._items: unknown[]): Promise<unknown> => undefined,
};

export class MarkdownString {
  constructor(readonly value: string) {}
}

export const LogLevel = {
  Off: 0,
  Trace: 1,
  Debug: 2,
  Info: 3,
  Warning: 4,
  Error: 5,
};

export const ProgressLocation = { Window: 10 };
export const StatusBarAlignment = { Left: 1, Right: 2 };
export const QuickPickItemKind = { Separator: -1, Default: 0 };

export const commands = {
  registerCommand: (_command: string, _callback: () => unknown) => ({ dispose() {} }),
  executeCommand: async (_command: string): Promise<unknown> => undefined,
};
