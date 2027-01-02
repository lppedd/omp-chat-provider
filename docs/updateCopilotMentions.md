# Update the mentions of Copilot from VS Code

VS Code's system prompts tell every model that it is GitHub Copilot. If the user turns on
`ompChatProvider.removeCopilotMentions`, `src/chat/copilotMentions.ts` removes this by its exact wording, so it has to follow
when VS Code changes a sentence. This guide is for an AI assistant or a person who does that.

**Compared with VS Code: 1.151.1** (Copilot Chat 0.79.0), and also 1.151.0 and 1.152.0 Insiders of 2026-12-16

Follow it when a new VS Code is out, or when `npm run test:vscode` fails in `assertNoMentions`. Until then nothing breaks: a
sentence with a new wording is sent to the model as VS Code wrote it.

It is also one step of [updateVscode.md](updateVscode.md), which moves the whole project to a newer VS Code.

## What is changed, and what stays

| Text                                                            | Harness | What happens                                                           |
| --------------------------------------------------------------- | ------- | ---------------------------------------------------------------------- |
| The model's name or identity is GitHub Copilot                  | Local   | The sentence is cut                                                    |
| "Follow Microsoft content policies."                            | Local   | The sentence is cut                                                    |
| The sentences after it, about copyright and harmful content     | Local   | Stay                                                                   |
| The model's real name, such as "you are using GPT-5.4"          | Local   | Stays                                                                  |
| `(i.e. copilot-instructions.md)`                                | Local   | Becomes `(e.g. AGENTS.md, CLAUDE.md, or other harness-specific files)` |
| "Voice Mode is active, and you are GitHub Copilot speaking …"   | Local   | Only the name is cut, the sentence stays                               |
| The sentences after it, about answers that are read aloud       | Local   | Stay, because they make spoken answers better                          |
| The model works in VS Code, where the prompt introduces it      | Both    | Only these words are cut, the sentence stays                           |
| "using Copilot SDK", in the first line of a chat                | Copilot | Only these words are cut                                               |
| "You are GitHub Copilot, …", in the subagent `general-purpose`  | Copilot | The sentence is cut                                                    |
| The request to name Copilot as a co-author of commits           | Copilot | The whole block is cut                                                 |
| Names of tools, paths and variables, the descriptions of skills | Both    | Stay, because the model needs them                                     |
| Text about VS Code's display and its tools                      | Both    | Stays, because it is true for our models too                           |
| Everything the user wrote, even if it quotes these sentences    | Both    | Stays                                                                  |

## Where the texts come from

The Local harness has several prompts and chooses one by the model's id. In the Copilot harness, a chat begins with the same sentence for
all models, and only later sections depend on the model. Its subagents have prompts of their own, and one that the user wrote starts
with the user's text. The two harnesses have no sentence with a mention in common.

| Text                          | In VS Code's source, https://github.com/microsoft/vscode                                                  | In the installed app, under `resources/app`                            |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Name and identity, Local      | `extensions/copilot/src/extension/prompts/node/base/copilotIdentity.tsx`                                  | `extensions/copilot/dist/extension.js`                                 |
| Voice Mode, Local             | `agentPrompt.tsx` in the folder below                                                                     | The same file                                                          |
| The other sentences, Local    | `extensions/copilot/src/extension/prompts/node/agent/`                                                    | The same file                                                          |
| Which model gets which prompt | `promptRegistry.ts` in that folder, and the files next to it                                              | The same file, search for `familyPrefixes`                             |
| First line of a chat, Copilot | `src/vs/platform/agentHost/node/copilot/prompts/systemMessage.ts`, and `promptRegistry.ts` for the models | `out/vs/platform/agentHost/node/agentHostMain.js`                      |
| Subagents, Copilot            | Not there. They come from Copilot's runtime                                                               | `runtime.node` of `@microsoft/copilot-sdk-…`                           |
| Co-author of commits, Copilot | Not there. VS Code only turns it on, with `coauthorEnabled`                                               | `runtime.node` of `@microsoft/copilot-sdk-…`, in pieces, so capture it |

The tag of a version is its number, such as `1.151.1`. A single file can be read at
`https://raw.githubusercontent.com/microsoft/vscode/<version>/<path>`.

## Steps

1. Get the new VS Code. On Linux, the `.deb` files are in https://packages.microsoft.com/repos/code/pool/main/c/, in `code` and
   `code-insiders`. Nothing needs to be installed:

   ```sh
   dpkg-deb -x code_<version>_amd64.deb /tmp/vscode
   ```

   The executable is then `/tmp/vscode/usr/share/code/code`. Try Insiders too, because it shows early what the next version changes.

2. Capture the prompts and compare them with our changes. This takes about a minute, and needs neither OMP nor an account:

   ```sh
   VSCODE_BIN=/path/to/code xvfb-run -a npm run capture:prompts -- /tmp/prompts
   ```

   The script (`test/live/prompts.ts`) starts chats with models of all known families in both harnesses, and for some models also in
   other modes, in Voice Mode and with subagents. The workspace has instructions, a skill and agents that quote our sentences. For each
   chat, the folder gets the prompt before and after our changes. Run it for one VS Code at a time. On a slow computer, a window can take
   too long, and is then started once more.

3. Read the report. The command fails unless the last four parts are empty. Correct WRONG first, because changed quotes also
   appear as NEW lines.

   | Part                              | Meaning and what to do                                                                                                              |
   | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
   | Lines that are changed or removed | What we change now, and for which models. Correct the comments in `copilotMentions.ts` if they differ                               |
   | NEW                               | A line names Copilot, VS Code or Microsoft, and nothing covers it. Go on with step 4                                                |
   | WRONG                             | We changed the user's own text. VS Code probably moved it. Correct `USER_TEXT` or the place                                         |
   | UNUSED                            | No prompt has this wording. Often the other half of a NEW line. If not, see step 5                                                  |
   | MISSING                           | The quotes in this place of the workspace were in no prompt, so WRONG says nothing about it. VS Code probably has a new form for it |

4. Decide about every NEW line with the first table of this guide, and read the prompt around it:
   - To change it, correct or add an entry in `LOCAL_CHANGES` or `COPILOT_CHANGES`. Name the models or the agent in the comment.
   - To keep it, add it to `ACCEPTED` in `test/live/prompts.ts` with the reason. Make the expression so narrow that it can't hide
     a sentence about the model's identity.
   - If it fits none of the rows, ask the maintainer.

5. Keep an entry that is UNUSED while `engines.vscode` in `package.json` allows a version that needs it. Say so in its comment, and
   expect the command to report it. Remove it once no allowed version has it.

6. Look for model families that the script doesn't try. Compare the ids in the new source, `familyPrefixes` and the functions next to
   it, with `MODELS` in `test/live/prompts.ts`, and add one id for each new family. The subagents of the Copilot
   harness are listed in the description of its tool `task`, and in `SUBAGENTS` in the script. To try one quickly, put
   `MODELS=<id>,<id>` before the command. UNUSED then says nothing, because a few models never need all entries.

7. Compare some of the files before and after, at least one per harness and each changed sentence:

   ```sh
   git diff --no-index --word-diff /tmp/prompts/Local-agent-<model>.before.txt /tmp/prompts/Local-agent-<model>.after.txt
   ```

   What is left must read correctly, without half sentences or doubled empty lines.

8. Add the new wordings to `test/support/quotes.ts` and to the tests "without the mentions of Copilot" in `test/provider.test.ts`. Take
   them from the captured files, not from memory.

9. Run step 2 again, also with the oldest VS Code that `engines.vscode` allows. Then run `npm run format:fix`, `npm run check` and
   `npm run test:vscode`.

10. Write the new version at the top of this file and in `copilotMentions.ts`. Correct [architecture.md](architecture.md) if it says
    something that is no longer true. If a change was needed, add a line to `CHANGELOG.md` and commit as
    `fix: remove the mentions of Copilot in VS Code <version>`.

11. Report what changed in VS Code, what you decided about each NEW line, which versions ran live, and what you only read in source.

## Rules for the changes

- **Never search for the word "Copilot".** Match the whole sentence, or a part with a fixed beginning before it.
- **Never touch the user's text.** In Local, everything from the first match of `USER_TEXT` to the last closing tag is left alone. What
  comes after that tag, such as the paragraph about Voice Mode, is VS Code's again. In Copilot, the user's text can be anywhere, so each
  entry is bound to the very start of the prompt or to `</session_context>`.
- **The harness decides which entries apply**, never the wording of the prompt (`harnessOf` in `src/chat/host.ts`). Otherwise a new
  first line, or a subagent, would get the entries of the wrong harness, and they would change the user's text.
- **The same prompt must always give the same result**, without dates, counters or settings of the chat. Otherwise the provider's prompt
  cache is lost.
- **Change only the system prompt**, and only when the request is written. The code that recognizes requests for a summary and names
  Local chats needs VS Code's original text.

## Limits

- The script finds only lines with "Copilot", "VS Code", "Visual Studio" or "Microsoft". It can't find a sentence that means the same in other
  words, so read the start of one prompt per harness.
- It doesn't cover inline chat, or VS Code signed in to GitHub.
- It sends messages the way Voice Mode does, with the command `_chat.voice.acceptInput`, but nobody speaks. The modes ask and edit don't
  get the paragraph (live), and neither do chats if `agents.voice.agentProgress` is off (read in the source).
- Dictation tells the chat's model nothing (read in the source). Before the text gets into the input box, VS Code can ask the small
  utility model to correct it. That prompt doesn't name Copilot, so it isn't changed.
- If the user turns off `github.copilot.chat.customInstructionsInSystemMessage`, their instructions are a message of their own, and the
  paragraph about Voice Mode comes after it (read in the source). It is then not part of the system prompt and keeps the name.
- Some special prompts of Copilot Chat, such as those for project setup, start with "You are a Visual Studio Code assistant" or "You are a
  VS Code assistant" (read in the source). They are not changed.
- Copilot's runtime has a second form of the request for a co-author, "include the following trailers" (read in the runtime). No run has
  sent it, so it isn't removed. The script would report it as NEW.
- The script doesn't send `/compact`. In Local, the text that the user writes after it is part of the system prompt, under "Additional
  instructions from the user".
- VS Code can choose other prompts by experiments, such as `EnableAlternateGptPrompt` (read in the source, search for
  `getExperimentBasedConfig`). The script sees only what a new profile gets.
