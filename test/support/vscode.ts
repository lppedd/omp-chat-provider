/**
 * The runtime parts of the `vscode` module that the tested code uses.
 */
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

  static make(code: string, message = "") {
    return Object.assign(new LanguageModelError(message), { code: code });
  }

  static NoPermissions(message?: string) {
    return LanguageModelError.make("NoPermissions", message);
  }

  static NotFound(message?: string) {
    return LanguageModelError.make("NotFound", message);
  }

  static Blocked(message?: string) {
    return LanguageModelError.make("Blocked", message);
  }
}

export const LanguageModelChatMessageRole = { User: 1, Assistant: 2 };
export const LanguageModelChatToolMode = { Auto: 1, Required: 2 };
export const InputBoxValidationSeverity = { Info: 1, Warning: 2, Error: 3 };
export const ConfigurationTarget = { Global: 1 };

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

export const workspace = {
  getConfiguration: (section: string) => ({
    get: (key: string, fallback: unknown) => settings.get(`${section}.${key}`) ?? fallback,
    update: async (key: string, value: unknown) => void settings.set(`${section}.${key}`, value),
  }),
};

export const window = {
  createStatusBarItem: () => ({
    name: "",
    text: "",
    tooltip: undefined,
    command: undefined,
    show() {},
    dispose() {},
  }),
  showQuickPick: async (_items: unknown[], _options?: unknown): Promise<unknown> => undefined,
  showInputBox: async (_options?: unknown): Promise<string | undefined> => undefined,
  showWarningMessage: async (..._items: unknown[]): Promise<unknown> => undefined,
  showInformationMessage: async (..._items: unknown[]): Promise<unknown> => undefined,
};

export class MarkdownString {
  constructor(readonly value: string) {}
}

export const StatusBarAlignment = { Left: 1, Right: 2 };
export const QuickPickItemKind = { Separator: -1, Default: 0 };
export const commands = { executeCommand: async (_command: string): Promise<void> => {} };
