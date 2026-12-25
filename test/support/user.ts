import { QuickInput, QuickInputButtons } from "./vscode.ts";

/**
 * Stands for a click on the Back arrow.
 */
export const GO_BACK = Symbol("go back");

/**
 * What the user does at one step: enters a text, picks the first row whose label contains
 * the text, clicks the Back arrow, or presses Escape with `undefined`.
 */
export type Answer = string | typeof GO_BACK | undefined;

/**
 * Plays a user who answers every list and input box that is shown, in this order. Without a
 * further answer, the user presses Escape. `steps` has the title of every step that was
 * shown, with a "←" if it had a Back arrow, `shown` has what was in it, and
 * `values` the text that was already entered.
 */
export function scriptedUser() {
  const answers: Answer[] = [];
  const steps: string[] = [];
  const shown: QuickInput[] = [];
  const values: string[] = [];

  const answer = async (input: QuickInput): Promise<void> => {
    steps.push(input.buttons.length > 0 ? `← ${input.title}` : input.title);
    shown.push(input);

    do {
      await new Promise((resolve) => setImmediate(resolve));
    } while (input.busy);

    values.push(input.value);

    const next = answers.shift();

    if (next === undefined) {
      input.hidden.fire();
    } else if (next === GO_BACK) {
      input.triggered.fire(QuickInputButtons.Back);
    } else {
      input.value = next;
      input.selectedItems = input.items.filter(({ label }) => label.includes(next)).slice(0, 1);
      input.accepted.fire();
    }
  };

  QuickInput.onShow = (input) => void answer(input);
  return {
    answers: answers,
    steps: steps,
    shown: shown,
    values: values,
  };
}
