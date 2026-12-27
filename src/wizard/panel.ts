import type { InputBox, InputBoxValidationMessage, QuickPick, QuickPickItem } from "vscode";
import { InputBoxValidationSeverity, QuickInputButtons, window } from "vscode";

/**
 * The answer to a list or an input box when the user clicked the Back arrow.
 */
export const BACK = Symbol("back");
export type Back = typeof BACK;

interface StepOptions {
  /**
   * The heading at the top, next to the Back arrow.
   */
  readonly title: string;

  /**
   * Shows the Back arrow. Leave it out if there is no earlier step.
   */
  readonly canGoBack?: boolean;
}

export interface PickOptions<Item> extends StepOptions {
  /**
   * The grey text in the empty input box.
   */
  readonly placeholder: string;

  /**
   * The rows. While a promise is pending, the list is empty. VS Code adds a progress bar
   * if that takes longer than 0.8 seconds.
   */
  readonly items: readonly Item[] | Promise<readonly Item[]>;

  /**
   * Finds the row that is highlighted at first. Without it, or if it finds none, or if the
   * user has typed something while the rows were loading, this is the first one.
   */
  readonly isActive?: (item: Item) => boolean;

  /**
   * Whether typing hides the rows that don't match, as usual. If it is turned off, all
   * rows stay in place, and typing doesn't highlight another one. `isActive` has no
   * effect then.
   */
  readonly canFilter?: boolean;
}

export interface InputOptions extends StepOptions {
  /**
   * The text below the input box.
   */
  readonly prompt: string;

  /**
   * The text that is already there, and selected. While a promise is pending, the box is
   * empty. As for a list, VS Code adds a progress bar after 0.8 seconds.
   */
  readonly value?: string | Promise<string>;

  /**
   * Shows dots instead of the text.
   */
  readonly password?: boolean;

  /**
   * Checks the text whenever it changes. A plain string is an error, and the text can't
   * be entered until it is gone. A message can also be just a warning.
   */
  readonly validate?: (value: string) => string | InputBoxValidationMessage | undefined;
}

/**
 * Shows the extension's lists and input boxes, which are the steps of the wizard.
 *
 * Every step ends in one of three ways: with an answer, with `BACK`, or with `undefined`
 * if the user closed it. What to do about `BACK` is up to the wizard, which knows the
 * earlier step.
 *
 * VS Code has a single place for all lists and input boxes. If a step is shown while the
 * one before is still open, only the content changes. If that one closes first, VS Code
 * closes the whole panel and fades in a new one, which looks slow. The wizard therefore
 * shows the next step right after an answer. If that step first has to load something, it
 * takes a promise.
 */
export class Panel {
  /**
   * Shows a list to pick from.
   */
  async pick<Item extends QuickPickItem>(options: PickOptions<Item>): Promise<Item | Back | undefined> {
    const { placeholder, items, isActive = () => false, canFilter = true } = options;
    const picker = window.createQuickPick<Item>();
    picker.placeholder = placeholder;
    picker.matchOnDescription = true;

    if (!canFilter) {
      keepOrder(picker);
    }

    const fill = (loaded: readonly Item[]): void => {
      picker.items = canFilter ? loaded : loaded.map((item) => ({ ...item, alwaysShow: true }));
      const active = loaded.find(isActive);

      // If the user has already typed something, VS Code highlights the first match. Our row
      // may not match, and highlighting a hidden row would leave none highlighted, so that
      // Enter does nothing.
      if (active !== undefined && picker.value === "") {
        picker.activeItems = [active];
      }
    };

    // There is no selected row if the filter leaves none.
    return this.show(picker, options, items, fill, () => picker.selectedItems[0]);
  }

  /**
   * Asks for a text. Unlike a list, the input box stays open when the user clicks
   * elsewhere, for example to copy the text from a terminal.
   */
  async input(options: InputOptions): Promise<string | Back | undefined> {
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
      // Whoever was faster keeps the text.
      if (box.value === "") {
        box.value = text;
        box.valueSelection = [0, text.length];
        check();
      }
    };

    box.onDidChangeValue(check);
    return this.show(box, options, value, fill, () => (check() ? box.value : undefined));
  }

  /**
   * Shows a list or an input box and waits for its answer.
   *
   * `fill` puts the content into it, at once or when it is loaded. `read` returns the
   * answer when the user presses Enter, or `undefined` if there is none yet.
   *
   * It is closed a moment after the answer, when the next step, if there is one, has
   * already taken its place.
   */
  private async show<Content, Answer>(
    input: QuickPick<QuickPickItem> | InputBox,
    options: StepOptions,
    content: Content | Promise<Content>,
    fill: (content: Content) => void,
    read: () => Answer | undefined,
  ): Promise<Answer | Back | undefined> {
    const { title, canGoBack = false } = options;
    input.title = title;
    input.buttons = canGoBack ? [QuickInputButtons.Back] : [];

    try {
      return await new Promise<Answer | Back | undefined>((resolve, reject) => {
        input.onDidTriggerButton(() => resolve(BACK));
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

/**
 * Keeps all rows and separators in their place while the user types.
 *
 * VS Code sorts the rows by how well they match the text, and leaves out the separators
 * because they would lose their place. `sortByLabel` turns that off. The property exists
 * in all supported versions but not in the published typings. If VS Code ever removes it,
 * this does nothing: while there is text in the input box, the headings disappear, and
 * another row can be highlighted.
 */
function keepOrder(picker: object): void {
  Object.assign(picker, { sortByLabel: false });
}
