import type { InputBox, InputBoxValidationMessage, QuickPick, QuickPickItem } from "vscode";
import { InputBoxValidationSeverity, window } from "vscode";

interface StepOptions {
  /**
   * The heading at the top.
   */
  readonly title: string;
}

export interface PickOptions<Item> extends StepOptions {
  /**
   * The grey text in the empty input box.
   */
  readonly placeholder: string;

  /**
   * The rows. While a promise is pending, the list is empty and shows a progress bar.
   */
  readonly items: readonly Item[] | Promise<readonly Item[]>;
}

export interface InputOptions extends StepOptions {
  /**
   * The text below the input box.
   */
  readonly prompt: string;

  /**
   * The text that is already there.
   */
  readonly value?: string;

  /**
   * Shows dots instead of the text.
   */
  readonly password?: boolean;

  /**
   * Checks the text whenever it changes. A plain string is an error, and the text can't be
   * entered until it is gone. A message can also be just a warning.
   */
  readonly validate?: (value: string) => string | InputBoxValidationMessage | undefined;
}

/**
 * Shows the extension's lists and input boxes, which are the steps of the wizard.
 *
 * Every step ends with an answer, or with `undefined` if the user closed it.
 *
 * VS Code has a single place for all lists and input boxes. If a step is shown while the one
 * before is still open, only the content changes. If that one closes first, VS Code closes
 * the whole panel and fades in a new one, which looks slow. The wizard therefore shows the
 * next step right after an answer. If that step first has to load something, it takes a
 * promise.
 */
export class Panel {
  /**
   * Shows a list to pick from.
   */
  async pick<Item extends QuickPickItem>(options: PickOptions<Item>): Promise<Item | undefined> {
    const { placeholder, items } = options;
    const picker = window.createQuickPick<Item>();
    picker.placeholder = placeholder;
    picker.matchOnDescription = true;

    const fill = (loaded: readonly Item[]): void => {
      picker.items = loaded;
    };

    // There is no selected row if the filter leaves none.
    return this.show(picker, options, items, fill, () => picker.selectedItems[0]);
  }

  /**
   * Asks for a text. Unlike a list, the input box stays open when the user clicks
   * elsewhere, for example to copy the text from a terminal.
   */
  async input(options: InputOptions): Promise<string | undefined> {
    const { prompt, value = "", password = false, validate } = options;
    const box = window.createInputBox();
    box.prompt = prompt;
    box.password = password;
    box.ignoreFocusOut = true;

    const check = (): boolean => {
      const message = validate?.(box.value);
      box.validationMessage = message;
      return (
        message === undefined || (typeof message !== "string" && message.severity !== InputBoxValidationSeverity.Error)
      );
    };

    const fill = (text: string): void => {
      box.value = text;
      check();
    };

    box.onDidChangeValue(check);
    return this.show(box, options, value, fill, () => (check() ? box.value : undefined));
  }

  /**
   * Shows a list or an input box and waits for its answer.
   *
   * `fill` puts the content into it, at once or when it is loaded. `read` returns the answer
   * when the user presses Enter, or `undefined` if there is none yet.
   *
   * It is closed a moment after the answer, when the next step, if there is one, has already
   * taken its place.
   */
  private async show<Content, Answer>(
    input: QuickPick<QuickPickItem> | InputBox,
    { title }: StepOptions,
    content: Content | Promise<Content>,
    fill: (content: Content) => void,
    read: () => Answer | undefined,
  ): Promise<Answer | undefined> {
    input.title = title;

    try {
      return await new Promise<Answer | undefined>((resolve, reject) => {
        input.onDidAccept(() => {
          const answer = input.busy ? undefined : read();

          if (answer !== undefined) {
            resolve(answer);
          }
        });
        // The user closed it, or another command has shown something else.
        input.onDidHide(() => resolve(undefined));

        if (content instanceof Promise) {
          input.busy = true;
          content.then((loaded) => {
            fill(loaded);
            input.busy = false;
          }, reject);
        } else {
          fill(content);
        }

        input.show();
      });
    } finally {
      setTimeout(() => input.dispose());
    }
  }
}
