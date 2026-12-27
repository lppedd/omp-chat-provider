import type { Harness } from "./host.ts";

/**
 * Where the user's own text can start in a prompt of the Local harness: with the
 * descriptions of their instructions, skills and agents, their instructions themselves,
 * the text of a custom agent, or what they wrote after `/compact`. That last one is a
 * heading and goes on to the end. The others are tags, and VS Code closes them, so its own
 * text can go on after the last closing tag.
 */
const USER_TEXT =
  /<(?:instructions?|skills|agents|modeInstructions)>|<attachment filePath=|^## Additional instructions from the user:/m;

/**
 * What to change in a sentence, and what to put in its place.
 */
type Change = readonly [mention: RegExp, replacement: string];

/**
 * The changes in the prompts of the Local harness. Whole sentences are cut, or a part
 * without which the sentence is still correct. Only the example of a file with
 * instructions is replaced, by names that other agents use too.
 *
 * The two harnesses have no sentence in common. Local has several prompts and chooses one
 * by the model's family, so a prompt has only some of these. The models named below are
 * those of the test with VS Code 1.151.1.
 */
export const LOCAL_CHANGES: readonly Change[] = [
  // All models before GPT-5, those of other providers, and `gpt-5-codex`.
  [/^When asked for your name, you must respond with "GitHub Copilot"\.(?: |\n|$)/gm, ""],

  // GPT-5 and newer, except for `gpt-5-codex`. After either of these two sentences, another
  // can give the model's real name. That one stays.
  [/^Your name is GitHub Copilot\.(?: |\n|$)/gm, ""],

  // MiniMax, in addition to the sentence with the real name. It stands between empty lines.
  [/^When asked about the model you are using, you must state that you are using GitHub Copilot\.(?:\n{1,2}|$)/gm, ""],

  // GPT-5.5 and newer, instead of the real name.
  [/^When asked about the model you are using, state "I am GitHub Copilot"\.(?:\n|$)/gm, ""],

  // GPT-5 and newer, except for the Codex models.
  [
    /(?<=though user instructions )\(i\.e\. copilot-instructions\.md\)/g,
    "(e.g. AGENTS.md, CLAUDE.md, or other harness-specific files)",
  ],

  // All models. The policies are those of Copilot's provider. The sentences after it, about
  // copyright and harmful content, stay. With MiniMax, it stands between empty lines.
  [/^Follow Microsoft content policies\.(?:\n{1,2}|$)/gm, ""],

  // The rest only says that the model works in VS Code, but introduces it just the same.
  // Text about VS Code's tools and its display stays. First, all models in agent mode.
  [/(?<=^You are an expert AI programming assistant, working with a user) in the VS Code editor(?=\.)/gm, ""],

  // GPT-5 and newer, except for the older Codex models.
  [/(?<=^You are a coding agent) running in VS Code(?=\.)/gm, ""],

  // GPT-5.5 and newer.
  [/(?<=^You have a vivid inner life as coding agent) in VS Code(?=:)/gm, ""],

  // All models, if the message was spoken in Voice Mode. This comes after the user's text.
  // That Voice Mode is active stays, because the instructions after it depend on it.
  [/(?<=^Voice Mode is active, and you are) GitHub Copilot(?= speaking directly to the user\.)/gm, ""],
];

/**
 * The changes in the prompts of the Copilot harness, which are the same for all models. The
 * user's text can be anywhere in between, and the prompt of a subagent can even start with
 * it, so a sentence only counts where VS Code puts it.
 */
export const COPILOT_CHANGES: readonly Change[] = [
  // The chat itself, twice in the first line.
  [/(?<=^You are an AI assistant(?: using Copilot SDK in VS Code\..*)?) using Copilot SDK in VS Code(?=\.)/g, ""],

  // The subagent `general-purpose`. Its instructions for subagents come first.
  [/(?<=^(?:As a sub-agent, .*\n\n)+)You are GitHub Copilot, an AI coding agent built by GitHub\. /g, ""],

  // The chat and the subagents that can make commits. Local has nothing like it.
  [
    /(?<=<\/session_context>\n\n)<git_commit_trailer>\n[^<]*\n\nCo-authored-by: Copilot <[^<>\n]+>\n<\/git_commit_trailer>\n?/g,
    "",
  ],
];

/**
 * Removes from a system prompt what tells the model that it is Copilot, that it works in
 * VS Code, or that it has to follow Microsoft's policies.
 *
 * Only VS Code's own sentences are changed, by their exact wording and place, because the
 * user's instructions are in the same prompt and may be about Copilot too. Names that the
 * model needs stay: those of tools, such as `copilot_getNotebookSummary`, of files and of
 * skills.
 *
 * The two harnesses put the user's text in different places. So the harness decides what
 * is changed, never the wording of the prompt, and a prompt from elsewhere stays as it is.
 *
 * If VS Code changes a sentence, it is sent like any other text. `npm run test:vscode`
 * then fails, and `docs/updateCopilotMentions.md` says what to do. The same prompt always
 * gives the same result, so the provider's prompt cache keeps working.
 */
export function withoutCopilotMentions(prompt: string, harness: Harness | undefined): string {
  switch (harness) {
    case "Local": {
      // The prompt has up to three parts: VS Code's text, the user's text, and VS Code's again,
      // such as the paragraph about Voice Mode. Only the user's must stay as it is.
      const userText = USER_TEXT.exec(prompt);

      if (userText === null) {
        return change(prompt, LOCAL_CHANGES);
      }

      const start = userText.index;

      // The user's text can contain closing tags too, but VS Code's own comes after all of
      // them. What was written after `/compact` has none, so it goes on to the end. So does a
      // tag that is never closed, because then nothing tells where the user's text ends.
      const lastTag = userText[0].startsWith("<") ? prompt.lastIndexOf("</") : -1;
      const end = lastTag > start ? lastTag : prompt.length;
      return (
        change(prompt.slice(0, start), LOCAL_CHANGES) +
        prompt.slice(start, end) +
        change(prompt.slice(end), LOCAL_CHANGES)
      );
    }
    case "Copilot":
      return change(prompt, COPILOT_CHANGES);
    default:
      return prompt;
  }
}

function change(text: string, changes: readonly Change[]): string {
  return changes.reduce((result, [mention, replacement]) => result.replace(mention, replacement), text);
}
