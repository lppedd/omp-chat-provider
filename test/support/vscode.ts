/**
 * The runtime parts of the `vscode` module that the tested code uses.
 */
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
  showQuickPick: async (_items: unknown[], _options?: unknown): Promise<unknown> => undefined,
  showWarningMessage: async (..._items: unknown[]): Promise<unknown> => undefined,
  showInformationMessage: async (..._items: unknown[]): Promise<unknown> => undefined,
};
