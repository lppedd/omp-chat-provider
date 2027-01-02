# Move to a newer VS Code

Much of this extension depends on behaviour of VS Code that isn't documented, and that can change with every version. This guide is for an
AI assistant or a person who finds out whether the extension still works with a newer VS Code, and moves the tests and the findings in
these documents to it.

**Tested with VS Code: 1.151.1** (Copilot Chat 0.79.0)

VS Code updates itself, so users soon have a new version. Follow this guide when a new minor version is out, such as 1.152, and when
someone reports a problem with a newer one. Insiders shows earlier what will change, see [step 3](#3-run-the-tests).

## The three rules

1. **Never replace the old version number everywhere.** It means different things in different places, see [step
   5](#5-change-the-version-numbers). A finding only gets the new number once it has been checked again.
2. **Keep the oldest version working.** That is the one in `engines.vscode` in `package.json`. What only newer versions have may be used,
   but never required.
3. **Never change a test only to make it pass.** First find out what changed in VS Code and what it means for users.

## 1. Get the versions

You need Node.js 22.18 or newer, and the `omp` binary that the project was tested with, see [updateOmp.md](updateOmp.md). Don't move to a
newer OMP at the same time, or a failure can have two causes. Run `npm ci` in the project first.

This is for Linux on x64. The live tests have not been run on other systems. Show the versions that there are:

```sh
REPO=https://packages.microsoft.com/repos/code
curl -fsSL $REPO/dists/stable/main/binary-amd64/Packages.gz | gunzip | grep -oE 'pool/main/c/code(-insiders)?/.*\.deb' | sort -V
```

You need the oldest version allowed, the one at the top of this file and the newest one. They don't have to be installed:

```sh
OLD=... # the version at the top of this file
NEW=... # the newest one

mkdir -p /tmp/vscode && cd /tmp/vscode
# Once for each version:
curl -fL -o code.deb $REPO/<path from the list>
dpkg-deb -x code.deb <version>
```

The executable is then `/tmp/vscode/<version>/usr/share/code/code`, or `…/code-insiders/code-insiders`. Also get the source code of both
versions. A tag is the version's number:

```sh
git init source && cd source
git remote add origin https://github.com/microsoft/vscode
git fetch --depth 1 origin tag $OLD tag $NEW --no-tags
```

Insiders has no tag. Its commit is in `resources/app/product.json`, next to the executable. Run `git fetch --depth 1 origin <commit>` and
`git tag insiders FETCH_HEAD`, and use `insiders` as `$NEW`. Unpack it into a folder that is also called `insiders`, because the commands
below use `$NEW` for both.

## 2. Read what changed in VS Code

The tests only cover what they were written for, so read the changes too, even if every test passes. Begin with the release notes, above
all what they say about chat, agents and language models. Those of 1.151 are at
https://raw.githubusercontent.com/microsoft/vscode-docs/main/release-notes/v1_151.md.

Then compare the code that the extension depends on. A version changes thousands of files, so only look at these:

```sh
git diff --stat $OLD $NEW -- <paths from the table>
```

`copilot/` stands for `extensions/copilot/src/`, `chat/` for `src/vs/workbench/contrib/chat/`, and `agentHost/` for
`src/vs/platform/agentHost/`.

| In VS Code                                                                                                                                                    | Here                                                                                          | Look for                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/vscode-dts/vscode.proposed.*.d.ts`: `chatProvider`, `languageModelThinkingPart`, `languageModelPricing`, `…RateLimit`, `…System`, `quickPickSortByLabel` | `src/chat/host.ts`, `src/wizard/panel.ts`                                                     | Fields that are renamed, gone or now official                                                                                                                                                                                        |
| `src/vs/workbench/api/common/extHostLanguageModels.ts`, and what `extHostTypeConverters.ts` and `extHostTypes.ts` say about messages                          | `src/chat/host.ts`, `models.ts`, `request.ts`                                                 | `requestInitiator` and the fields of a model. A new `checkProposedApiEnabled` or `isProposedApiEnabled` around something we use: we can't enable proposals                                                                           |
| `src/vs/workbench/api/browser/mainThreadLanguageModels.ts`                                                                                                    | `src/chat/models.ts`                                                                          | That VS Code still sets `isBYOK` for models of other extensions. Without it, no model of ours reaches the Copilot harness                                                                                                            |
| `copilot/platform/endpoint/vscode-node/extChatEndpoint.ts`, `../common/statefulMarkerContainer.tsx`, `../common/endpointTypes.ts`                             | `src/chat/replay.ts`, `convert.ts`, `test/support/harness.ts`                                 | What the Local harness does with a reply on its way back: markers, thinking, `_conversationId`. New types of data parts, which `HOST_MIME_TYPES` in `convert.ts` lacks                                                               |
| `copilot/extension/prompts/node/panel/toolCalling.tsx`                                                                                                        | The same                                                                                      | When earlier thinking and markers are left out                                                                                                                                                                                       |
| `copilot/extension/prompts/node/agent/agentPrompt.tsx`, `agentConversationHistory.tsx`                                                                        | `OPENING_TAG` and `typedText` in `src/chat/history.ts`                                        | The tags around the user's message in Agent mode. Some models have a tag of their own: `git grep resolveUserQueryTagName $NEW`                                                                                                       |
| `copilot/extension/prompts/node/panel/conversationHistory.tsx`, `chatVariables.tsx`                                                                           | The same                                                                                      | The tags in Ask mode, and how much of the history it has                                                                                                                                                                             |
| `copilot/extension/prompts/node/agent/summarizedConversationHistory.tsx`, `backgroundSummarizer.ts`, `../../../intents/node/agentIntent.ts`                   | `src/chat/compaction.ts`, the summaries in `src/chat/history.ts`                              | The wording of the request and of the finished summary, when a chat is summarized, and `ignoreStatefulMarker`                                                                                                                        |
| `copilot/extension/prompts/node/agent/promptRegistry.ts` and the prompts next to it, `copilot/platform/endpoint/common/chatModelCapabilities.ts`              | `modelFamily` in `src/chat/models.ts`, `src/chat/copilotMentions.ts`                          | By which names a model is recognized: `modelFamily` must fit them. For the texts, see [updateCopilotMentions.md](updateCopilotMentions.md)                                                                                           |
| `agentHost/node/copilot/byokLmProxyService.ts`, `byokResponsesTranslation.ts`, `agentHost/common/agentHostByokLm.ts`                                          | `src/chat/replay.ts`, `response.ts`, `convert.ts`, `test/support/harness.ts`                  | What the Copilot harness keeps of a reply: ids of thinking, `encrypted_content`, the order of the parts, and how neighbours with the same id are joined (`push`)                                                                     |
| `agentHost/node/copilot/copilotReasoningTiming.ts`, and who calls it: `copilotAgentSession.ts`, `mapSessionEvents.ts`                                         | `invisibleText` and `thinkingId` in `src/chat/response.ts`                                    | When thinking keeps its time in a reopened Copilot chat: whether `completeMessage` is still only called for the last message of a reply, and what `hasSavedMessageText` compares                                                     |
| `chat/browser/agentSessions/agentHost/agentHostByokLmHandler.ts`, `agentHostLanguageModelProvider.ts`                                                         | `src/chat/response.ts`, `convert.ts`, `models.ts`, `test/support/harness.ts`                  | How thinking with the same id is joined (`_appendReasoningOutput`), and when several replies become one message (`_toChatMessages`). Which fields of a model reach the Copilot harness, such as `contextSize` and `isUserSelectable` |
| `agentHost/node/agentHostSessionTitleController.ts`, `agentHostUtilityModelService.ts`, `agentHost/common/titleGenerationConfiguration.ts`                    | `outputLimit` in `src/chat/request.ts`, `src/extension/utilityModels.ts`                      | Which model writes the title of a chat, and with which limit                                                                                                                                                                         |
| `chat/browser/utilityModelContribution.ts`, `chat.shared.contribution.ts`, `copilot/extension/prompt/vscode-node/endpointProviderImpl.ts`                     | `src/extension/utilityModels.ts`                                                              | The settings for utility models, and what happens if one is empty. For their jobs, look at who asks for them: `git grep "'copilot-utility" $NEW -- extensions/copilot/src`                                                           |
| `chat/browser/widget/chatListRenderer.ts`, `chatContentParts/chatThinkingContentPart.ts`, `chat/common/model/chatModel.ts`                                    | `src/chat/response.ts`                                                                        | How thinking is grouped, and what an empty part does                                                                                                                                                                                 |
| `chat/browser/widget/input/modelPicker/modelPickerTabbedWidget.ts`, `asQualifiedName` in `chat/common/languageModels.ts`                                      | `distinctName` in `src/chat/models.ts`                                                        | Whether the rows of the model picker still leave out our `detail` (`suppressVendorInDetail`). If both harnesses show it, the name no longer needs the provider. How custom agents and settings name a model                          |
| `src/vs/base/browser/markdownRenderer.ts`, `src/vs/base/browser/ui/hover/hoverWidget.css`                                                                     | `src/quota/quotaTable.ts`, `src/extension/statusBar.ts`, `priceTable` in `src/chat/models.ts` | Which HTML and which styles are allowed. What isn't allowed disappears without a word                                                                                                                                                |
| `src/vs/workbench/api/common/extHostQuickOpen.ts`                                                                                                             | `src/wizard/panel.ts`                                                                         | `sortByLabel`                                                                                                                                                                                                                        |
| `src/vs/workbench/api/node/proxyResolver.ts`                                                                                                                  | `src/gateway/http.ts`                                                                         | How Node's modules and `fetch` are replaced                                                                                                                                                                                          |

If a file is gone, search for a name from it with `git grep <name> $NEW`, and correct this table.

### Copilot's runtime

The Copilot harness is only partly in this source code. Its history, its summaries and most of its prompts come from Copilot's runtime, a
binary file that VS Code contains: `runtime.node` in the package `@microsoft/copilot-sdk-…`. VS Code's release notes don't describe its
changes. Its version is `copilotRuntimeVersion` in VS Code's `package.json`, and has the number of a version of Copilot CLI. So read what is
between the two in the [changelog of Copilot CLI](https://github.com/github/copilot-cli/blob/main/changelog.md), above all about resumed
sessions, compaction, reasoning and BYOK, which is what VS Code calls models like ours. We don't know whether it lists everything.

Then count the wordings that we depend on in both versions:

```sh
cd /tmp/vscode

for version in $OLD $NEW; do
  runtime=$(find $version -name runtime.node -size +1M)

  for text in '<current_datetime>' '<system_reminder>' '<system_notification>' 'conversation history has been summarized' \
    'Here is a summary of the prior context' read_agent read_bash read_powershell COPILOT_STRIP_REASONING_ON_RESUME; do
    echo "$version: $(LC_ALL=C grep -aoF -- "$text" "$runtime" | wc -l) × $text"
  done
done
```

If one is missing in the new version, `src/chat/history.ts` needs the new wording. Only `COPILOT_STRIP_REASONING_ON_RESUME` isn't used
there: if that is missing, find out whether Copilot still drops the thinking when it reopens a chat, and correct
[architecture.md](architecture.md). Another number only means that something around it has changed. If all are still there, this proves
little, so the live tests matter more in this harness.

## 3. Run the tests

Change nothing in the project yet. Run these in its root folder:

```sh
npm run check
npm run package
OMP_BIN=/path/to/omp VSCODE_BIN=/path/to/code xvfb-run -a node test/live/vscode.ts
VSCODE_BIN=/path/to/code xvfb-run -a node test/live/prompts.ts /tmp/vscode/prompts
```

The last two are `npm run test:vscode` and `npm run capture:prompts` without packaging again. Run the third with the oldest version
allowed, the old one and the new one. Two of these runs can go on at the same time. Then run the fourth with the new version, by itself,
because it starts four VS Codes. [updateCopilotMentions.md](updateCopilotMentions.md) explains its report.

`npm run check` uses a stand-in for VS Code, so it says nothing about the new version. It shows that the project was fine before.

**Insiders has other defaults than the stable version.** So a failure there doesn't always mean that the stable version will have it too.
`git grep "quality !== 'stable'" $NEW -- src` shows many of them. VS Code can also change defaults by experiments. Settings for which it
does that have `experiment` in their definition, or the tag `onExp` in the `package.json` of Copilot Chat. The tests use a new profile that
isn't signed in, and turn telemetry off, which also stops the experiments of VS Code itself. So they don't show what other users get.

If a live test fails, run it again with the old version. If that fails too, the new VS Code isn't the cause. Set `SCREENSHOTS` to an
existing folder to see what VS Code showed.

| What you see                                                                                     | What it usually means                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Timed out waiting for the driver extension`                                                     | VS Code was too slow or hung, its extensions didn't start, or another program uses the same port, which is rare. Run it again. If it comes back, read VS Code's log below the error                                                                                                                                                                                                                                                                                   |
| A list of problems with the reasoning that isn't empty, or `lost part of the history`            | **The most serious one:** thinking or signatures don't return unchanged, so real providers can reject the chat. Compare what `stack.requests` recorded with both versions, then the rows about `replay.ts` in step 2                                                                                                                                                                                                                                                  |
| `did not reopen the chat` or `kept the reasoning itself`, both with `so this run proves nothing` | Copilot no longer drops the thinking when it reopens a chat, or notes it in another way in its `events.jsonl`. With the first message, it may also no longer reopen a chat when its tools change. Find out which. The saved copies are still needed for the older versions                                                                                                                                                                                            |
| `Timed out waiting for the request for a summary`                                                | VS Code words it differently. Correct `SUMMARY_REQUESTS` in `test/live/stack.ts`. In Local, also correct `src/chat/compaction.ts`. Then check the finished summaries in `src/chat/history.ts`, because no test notices if their wording changes                                                                                                                                                                                                                       |
| `The summary was stored in the prompt cache`                                                     | Probably, the system prompt of Local's request for a summary has changed. Correct `SUMMARY_SYSTEM_PROMPT` in `src/chat/compaction.ts`                                                                                                                                                                                                                                                                                                                                 |
| `Timed out waiting for three requests in …`                                                      | Often, VS Code has renamed the tool that the scripted model calls. Correct `TOOL_CALLS` in `test/live/stack.ts`                                                                                                                                                                                                                                                                                                                                                       |
| `Timed out waiting for the title from the user's model`                                          | In Insiders 1.152, this is a default: the chat's own model writes the title, with a tool. To see the rest of the test, add `"chat.agentHost.experimental.titleGeneration": "utility"` to the settings in `test/live/vscode.ts`, and don't commit that. If it happens in a stable version, the README and the texts about the small utility model are no longer right. An experiment can already turn it on for users of a stable version, which the test doesn't show |
| A request that names Copilot, VS Code or Microsoft                                               | Follow [updateCopilotMentions.md](updateCopilotMentions.md)                                                                                                                                                                                                                                                                                                                                                                                                           |
| `doesn't show the thinking of each reply as one group`                                           | Look at a picture of the chat. Either the groups have changed for users, or only the name `chat-persistent-reasoning`, by which the test counts them                                                                                                                                                                                                                                                                                                                  |
| Something in a list, a message or the tooltip isn't found, or a command doesn't exist            | Look at the picture. If it looks right, VS Code has renamed a CSS class or a command that only the test uses. Correct the test                                                                                                                                                                                                                                                                                                                                        |

## 4. Change the code, if necessary

- **Nothing failed, and step 2 showed nothing that matters:** leave `src/` as it is, apart from version numbers.
- **VS Code changed a wording or a form:** accept the new one and the old one, because users may still have the older version. Add a test
  for both, and bring `test/support/harness.ts` up to date, which imitates what both harnesses do with a reply. Only the chat decides what
  a saved copy is recognized by, so after a change in `src/chat/history.ts`, also try a chat that was saved before it.
- **VS Code removed a feature that isn't in the published typings:** the models must still work without it. `src/chat/host.ts` shows how
  to ask whether it is there.
- **Such a feature became official:** it can replace our own type in `host.ts` as soon as `@types/vscode` has it. Its minor version must not
  be newer than that of `engines.vscode`, or `npm run package` fails.
- **VS Code added something useful:** that is a feature of its own, not part of this move. Describe it in [knownGaps.md](knownGaps.md).
- **A gap was closed in VS Code:** go through [knownGaps.md](knownGaps.md), above all the moved chats and the smaller limits, and open the
  issues that it links to. Correct what is no longer true.
- **VS Code keeps the time of thinking in reopened Copilot chats**, as [issue 355386](https://github.com/microsoft/vscode/issues/355386)
  asks: correct that point in [architecture.md](architecture.md). Once the oldest version allowed has the fix too, two things in
  `src/chat/response.ts` may no longer be needed: the empty string that `invisibleText` returns right after thinking in Copilot chats, and
  that new thinking and the state of the whole reply take over the id of the thinking before them. But the blank line before new thinking
  must stay, and `show` only adds it if the ids are equal. Before you remove anything, try it without these, with all rows about thinking in
  ["What to try by hand"](testing.md#what-to-try-by-hand).
- **The old form can't be supported any longer:** raise `engines.vscode`. This locks out users, so ask the maintainer first. The version is
  also in `test/live/driver/package.json`, `package-lock.json`, the README (in a sentence, and in the text, the image and the link of the
  badge), [testing.md](testing.md) and [knownGaps.md](knownGaps.md). Add a line to `CHANGELOG.md`, and remove what only the older versions
  needed.

After a change in `src/`, run `test/live/vscode.ts` again with the new version and the oldest one allowed.

## 5. Change the version numbers

Find them all, then decide for each one by what it means:

```sh
git grep -nF "$OLD" -- ':!package-lock.json'
git grep -nF "0.79.0" -- ':!package-lock.json' # The version of Copilot Chat in the old VS Code
```

The new version of Copilot Chat is in `extensions/copilot/package.json` of the source code.

| Meaning           | Where                                                                                                                                                                         | When to change it                                                                                                                |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Tested with**   | The top of this file, `testing.md`, "Few setups were tested" in `knownGaps.md`, `version` in `test/support/vscode.ts`, and Copilot Chat's version in the second command above | When `test/live/vscode.ts` passes with the new version and the oldest one allowed. Only for a stable version, never for Insiders |
| **Compared with** | The top of `updateCopilotMentions.md`, `src/chat/copilotMentions.ts`, `test/live/prompts.ts`, and the tests of the mentions in `test/provider.test.ts`                        | When you have followed [updateCopilotMentions.md](updateCopilotMentions.md), also if nothing had to be changed                   |
| **Written from**  | `test/support/harness.ts`, and the check of the styles in `test/quotas.test.ts`                                                                                               | When you have compared the files that they name, or `markdownRenderer.ts` for the styles                                         |
| **Found with**    | The first lines of `architecture.md`, `knownGaps.md`, `summaryRequests.md` and `tokenCounts.md`, and sentences in them that name the version                                  | When you have checked the findings, see below                                                                                    |
| **Seen with**     | Comments in `src/chat/`, such as "(live, VS Code 1.151.1)", and in `.vscode/launch.json`                                                                                      | Each one only when you have tried exactly this again                                                                             |
| **At least**      | `engines.vscode`, and the places in step 4 that name it                                                                                                                       | Only if the older versions can't be supported any longer                                                                         |
| **Since**         | Sentences such as "since version 1.143", older entries of `CHANGELOG.md`, and the table of extensions in `tokenCounts.md`, also its row about Copilot Chat                    | Never. They say when something began, or what was compared                                                                       |

### Checking the findings

The documents mark what was tried as **(live)**, and what was only read as **(source)**. Most of these findings are about VS Code. The lists
below have the most important ones, not all. Search the documents for `(live` and `(source` to find the others.

**A live test checks these**, so they hold if it passes with the new version:

- that Copilot drops the reasoning when it reopens a chat, and that the saved copies bring it back,
- answers with the same text, one of them to a message that was sent again,
- that OMP gets the original ids of tool calls from a reopened Copilot chat, but not whether Copilot still changes them,
- the `_conversationId` in the Copilot harness,
- the requests for a summary after `/compact`, and whether they use the prompt cache,
- which utility model writes the titles of Copilot chats and commit messages, and that the Copilot harness only reads the user's settings,
- thinking that follows other thinking as one group in Local,
- the size of the bars in the tooltip, and that they have a color.

**For these, look at the code.** If it hasn't changed since the old version, the finding still holds. If it has, read it again, or try it
again if the finding is marked as live.

| Finding                                                                                                                        | Document                          | Code in VS Code                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Copilot Chat leaves out markers in the request for a summary in the background, and then those of the replies that it has kept | `architecture.md`                 | `ignoreStatefulMarker` in `agentIntent.ts`, `summarizedAtRoundId` in `extChatEndpoint.ts`                                                               |
| It only keeps what follows the first `<summary>`, and adds where to find the whole chat                                        | `architecture.md`, `history.ts`   | `extractSummary` and `appendTranscriptHintToSummary` in `summarizedConversationHistory.tsx`                                                             |
| It gives a reply after a summary the thinking of an earlier one                                                                | `architecture.md`                 | `requiresLeadingThinkingBlock` in the same file                                                                                                         |
| It holds back the last word of a text until a space follows it                                                                 | `architecture.md`                 | `copilot/extension/linkify/common/linkifier.ts`                                                                                                         |
| Ask mode sends up to 32K tokens of earlier messages                                                                            | `architecture.md`                 | `TokenLimit` in `prompts/node/panel/conversationHistory.tsx`                                                                                            |
| VS Code only uses the count of messages for the breakdown in the context indicator                                             | `tokenCounts.md`                  | `extChatTokenizer.ts` next to `extChatEndpoint.ts`, and who calls its `countMessageTokens` and `countMessagesTokens`, above all `promptTokenDetails.ts` |
| Copilot chats show hidden models, and drop `contextSize`                                                                       | `architecture.md`, `knownGaps.md` | `isUserSelectable` in `agentHostLanguageModelProvider.ts`, `listModels` in `agentHostByokLmHandler.ts`                                                  |
| A reopened Copilot chat can lack the time of thinking, such as the "1s" in "Thought for 1s"                                    | `architecture.md`                 | `completeMessage` and `hasSavedMessageText` in `copilotReasoningTiming.ts`, and who calls them. Also open the issue that the document links to          |
| Neither harness sets `isError` for a tool that failed                                                                          | `knownGaps.md`, `host.ts`         | `extChatEndpoint.ts`, `agentHostByokLmHandler.ts`                                                                                                       |
| The title of a Copilot chat has a limit of 32 tokens, and no other small request has one                                       | `architecture.md`, `request.ts`   | `MAX_TITLE_TOKENS` in `agentHostSessionTitleController.ts`, and who else sets `maxTokens`                                                               |
| VS Code calls all prices "credits", and only shows its table with a certain account                                            | `architecture.md`                 | `chat/browser/widget/input/modelPicker/`, `chat/browser/chatManagement/chatModelsWidget.ts`                                                             |
| In tooltips, what follows a line is moved 4 pixels up                                                                          | `architecture.md`, `statusBar.ts` | `.monaco-hover hr` in `hoverWidget.css`                                                                                                                 |
| `managementCommand` is deprecated, but still works                                                                             | `knownGaps.md`                    | `languageModelChatProviders` in `chat/common/languageModels.ts`                                                                                         |

**These have to be tried**, because their code is in Copilot's runtime, or is spread over too many files:

- The rows of ["What to try by hand"](testing.md#what-to-try-by-hand) about saved copies, which copy belongs to which reply, forked chats,
  stopped replies, how thinking is shown, the time of thinking, discarded thinking, the tooltip, the lists, and errors of a provider.
- Both carriers of the reasoning. The live test doesn't notice if one is lost, because the saved copies replace it. In a Copilot chat and in
  a Local chat in Agent mode, let the model call tools, clear the copies with **Check Saved Thinking**, and send another message without a
  restart: the request still contains the thinking of all replies, with its signatures.
- The `_conversationId` in Local. Without it, Ask mode loses all reasoning, so the row about which copy belongs to which reply shows it.
- Copilot's `<current_datetime>`, which must stay the same when a chat is reopened, and its `<system_reminder>`. Look at the requests of a
  Copilot chat before and after a restart.
- What Copilot adds itself when a subagent in the background is done: the log must not warn about missing thinking.
- The finished summary in the next message, in both harnesses: `LOCAL_SUMMARY`, `COPILOT_SUMMARY` and `SUMMARY_HINT` in `history.ts` must
  fit it.

To try something, let `test/live/stack.ts` and `test/live/window.ts` start a gateway with scripted providers and a VS Code with a new
profile. Git ignores `scripts/local/`, so a file there, such as `scripts/local/tryVscode.ts`, is a good place. Run `npm run package`
first:

```ts
// OMP_BIN=… VSCODE_BIN=… xvfb-run -a node scripts/local/tryVscode.ts
import { mkdtemp, readFile } from "node:fs/promises";
import { startStack } from "../../test/live/stack.ts";
import { startWindow, until } from "../../test/live/window.ts";

const MODEL = "anthropic/claude-opus-5-6";
const { version } = JSON.parse(await readFile("package.json", "utf8"));
const stack = await startStack();
const window = await startWindow({
  binary: process.env.VSCODE_BIN!,
  vsix: `omp-chat-provider-${version}.vsix`,
  workspace: await mkdtemp("/tmp/workspace-"),
  settings: { "ompChatProvider.gatewayUrl": stack.url, "telemetry.telemetryLevel": "off" },
  modelGroups: [{ name: "OMP Chat Provider", vendor: "omp-chat-provider" }],
});
const { run } = window;

try {
  void run("ompChatProvider.setToken").catch(() => {});
  await until("the box for the token", () =>
    window.page.evaluate(`document.querySelector('.quick-input-widget input')?.type === 'password'`),
  );
  await window.page.type(stack.token);
  await window.page.press("Enter", 13);

  // Signed out, a new profile has Copilot Chat disabled, and Local chats are part of it.
  await until("the commands", async () => (await run("commands")).includes("workbench.extensions.action.enableAll"));
  await run("workbench.extensions.action.enableAll");
  await until("Copilot Chat", async () => (await run("commands")).includes("github.copilot.git.generateCommitMessage"));

  // For a Copilot chat, write `agent-host-copilotcli` in place of `local` and as the vendor,
  // `omp-chat-provider/${MODEL}` as the id, and leave out the mode.
  await run("workbench.action.chat.openNewChatSessionInPlace.local", "sidebar");
  const chat = { mode: "ask", modelSelector: { vendor: "omp-chat-provider", id: MODEL } };
  await until("the model", () =>
    run("workbench.action.chat.open", { ...chat, query: "draft", isPartialQuery: true }).then(
      () => true,
      () => false,
    ),
  );
  await run("workbench.action.chat.open", { query: "Hi", blockOnResponse: true });
  console.log(JSON.stringify(stack.requests.at(-1)?.messages, null, 2)); // What OMP sent to the provider.
} finally {
  await window.stop();
  await stack.stop();
}
```

`test/live/vscode.ts` shows how to restart VS Code and open the chat again, and how to send a message again.

If a finding is no longer true, correct the document, and whatever was decided because of it. If it is only true for the older versions,
say so.

## 6. Finish

1. Search for the old version once more. Only these may be left: places that say "at least" or "since", examples, the findings that you
   couldn't check, and what you explain in your report.
2. Run `npm run format:fix` and `npm run check`. If you changed `src/` or `test/`, run the live tests once more.
3. Add a line to `CHANGELOG.md` only if users notice something.
4. Commit. If nothing in `src/` works differently, use `test: move to VS Code <new version>`. Otherwise, put each fix into a commit of its
   own first, as [CONTRIBUTING.md](../CONTRIBUTING.md) describes.

If you only tried Insiders, commit no version numbers. Report what will change, and correct the code early if the old and the new form can
both be supported.

Then report:

- the old and the new version, that of Copilot Chat in them, and that of OMP,
- which commands passed or failed with each of them,
- what changed in VS Code that concerns the extension, or that nothing did,
- what you changed because of it,
- which findings you tried, which you only read in VS Code's source code, and which you could not check.
