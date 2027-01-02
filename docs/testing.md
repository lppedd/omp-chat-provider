# Testing

| Command                   | OMP gateway                 | VS Code                | Needs                   |
| ------------------------- | --------------------------- | ---------------------- | ----------------------- |
| `npm test`                | Mock                        | Stand-in               | Nothing                 |
| `npm run test:gateway`    | Real, scripted provider API | Stand-in               | `OMP_BIN`               |
| `npm run test:vscode`     | Real, scripted provider API | Real, with the `.vsix` | `OMP_BIN`, `VSCODE_BIN` |
| `npm run capture:prompts` | Mock                        | Real, with the `.vsix` | `VSCODE_BIN`            |

`npm run check` includes `npm test`. No test needs an account, and nothing is sent to a real provider.

## Live tests

```sh
OMP_BIN=/path/to/omp npm run test:gateway
OMP_BIN=/path/to/omp VSCODE_BIN=/path/to/code xvfb-run -a npm run test:vscode
```

- `OMP_BIN` is the `omp` binary. The tests start `omp auth-broker` and `omp auth-gateway` in a temporary home directory.
- `VSCODE_BIN` is VS Code's own executable, not the `code` script. The test packages the `.vsix` first and uses temporary profiles, so
  your own VS Code stays as it is.
- `xvfb-run` is only needed on a computer without a display.
- Set `SCREENSHOTS` to an existing folder to keep pictures.
- If VS Code ends in the middle of the test, `test:vscode` fails and prints the end of VS Code's log, which also says with which exit
  code or signal VS Code ended. If VS Code hangs, this takes a few minutes at most. If it doesn't start, its log is in the error.
- So far, these tests have only been run on Linux.

Both variables take other versions too. The tests start OMP with the option `--no-extensions`, which it has since 19.8.12. To move the
project to a newer OMP, follow [updateOmp.md](updateOmp.md), and to a newer VS Code, [updateVscode.md](updateVscode.md).

`npm run capture:prompts` is not a test of the whole extension. It compares VS Code's system prompts, also those of subagents, with
the sentences that we remove. [updateCopilotMentions.md](updateCopilotMentions.md) says when to run it, and how to read its report.

## How the tests are built

- `test/support/vscode.ts` is a small stand-in for the `vscode` module, which exists only inside VS Code. Tests import from `vscode`,
  as the extension does, so that the types are the official ones. Vitest puts the stand-in in its place. Import from the file itself
  only what the official types lack, such as `settings` or `LanguageModelThinkingPart`, or what a test uses in a way that they don't allow.
- `test/support/gateway.ts` is the mock gateway, and `test/support/client.ts` connects the extension's components to a gateway without
  VS Code.
- `test/extension.test.ts` runs the real `activate`, with the stand-in and the mock gateway.
- `test/live/stack.ts` starts the real broker and gateway against scripted APIs of Anthropic, Kimi and OMP's own pass.
- `test/live/vscode.ts` and `test/live/prompts.ts` run without a build step, because Node 22.18 and newer ignore types. This only works
  for types that can simply be left out, so use no enums or parameter properties in them and the files they import.
- `test/live/driver/driver.cjs` is a tiny extension that lets the test run VS Code's commands. It stays JavaScript, because VS Code
  loads it.

## Checks on GitHub

- `.github/workflows/ci.yml` runs for every pull request, every push to `main` and every version tag: formatting and lint, and at the
  same time types, `npm test` and the package. If the latter pass, the gateway tests follow. All of it runs on Linux.
- The gateway tests are `npm run test:gateway`, with the OMP version named in `ci.yml`.
- `npm run test:vscode`, `npm run capture:prompts` and `npm run compare:omp` don't run there. Run them by hand, as
  [CONTRIBUTING.md](../CONTRIBUTING.md), [updateVscode.md](updateVscode.md), [updateCopilotMentions.md](updateCopilotMentions.md) and
  [updateOmp.md](updateOmp.md) say.
- For a version tag, such as `v0.7.0`, the build also keeps the `.vsix` as an artifact of the run for 90 days. The tag must match the
  version in `package.json`. To make the `.vsix` again, start the workflow by hand for the tag. The `.vsix` is there before the gateway
  tests end, so wait until the whole run has passed, and then attach it to the GitHub release by hand.

## What the tests cover

Last run with VS Code 1.151.1 and 1.151.0, the oldest version allowed, and OMP 19.8.14, on Linux and not signed in to GitHub.

### `npm run test:vscode`

- Entering the token, the model list, and changes of the address and the utility model in `settings.json`.
- Chats with several turns and two tool rounds per turn in the Local and Copilot harnesses, with every Claude thinking signature returned
  exactly. In Local, blocks of thinking that follow each other appear as one group.
- The Copilot chat again after Copilot reopened it, and after a restart of VS Code, with the reasoning of all turns intact. The test also
  checks that Copilot did strip the reasoning, so that it cannot pass by accident. Three answers have the same text, after one of the
  messages was edited and sent again, and each gets its own reasoning back.
- A Copilot chat with an OpenAI model over two turns and after a restart of VS Code, with its reasoning, the ids and phases of its messages
  and the ids of its tool calls unchanged.
- Two Local chats with an OpenAI model that start the same, each with a name of its own in all its requests.
- `/compact` in both harnesses: Copilot's request uses the prompt cache, and Local's stays out of it.
- VS Code's prompt unchanged by default, and without the mentions of Copilot with `removeCopilotMentions` on, with a Claude model in the
  Local harness and an OpenAI model in both. This fails if VS Code has a new wording with the full name. Then follow
  [updateCopilotMentions.md](updateCopilotMentions.md).
- The utility model set from the menu, without a change of the small one, then highlighted in the list, and unset again. A warning if
  the workspace has its own, and the title of a Copilot chat from the user's model even then. A commit message generated by the small
  one, while the other is a different model.
- The token count of a full HD image, asked through VS Code's API for a high-resolution and an older Claude model.
- **Check Saved Thinking** from the menu: the size, both entries still there after typing and no deletion with Enter, and no folder after
  clearing.
- The glyph in the status bar, and quotas and saved resets in its tooltip and the list. The tooltip's bars have their color and size.

### `npm run test:gateway`

Tool chats with returned thinking for a newer and an older Claude model, an OpenAI model's replies, the names of Local chats,
parallel tool calls, a tool call that is cut off at the output limit, images in a format that OMP refuses, thinking that Anthropic or OpenAI
reports as dropped, and quotas. The history of both harnesses is imitated.

### Only against the mock gateway

Hanging and breaking connections, text after a cut-off tool call, answers that look the same or were stopped, forks after a
summary, redacted thinking, Gemini signatures, images, cancellation, provider errors, and quotas with account names, accounts that look
the same, balances or shared limits. Also OMP's record of a chat's tools for OpenAI's models (`responsesToolControls`), because OMP only
writes it for the official addresses, which the scripted API doesn't have. And the `status` of tool calls with a ChatGPT login, for the same
reason. It was tried by hand with a scripted ChatGPT behind a proxy, in both harnesses of a real VS Code.

Text that OMP has discarded, because the model repeated itself, a text turned out to be thinking or the connection to ChatGPT broke. It was
tried by hand with the real gateway and scripted providers, in both harnesses of a real VS Code.

Blocks that OMP has moved in the finished reply, and line breaks that arrive after the answer. Both were tried by hand with a scripted Devin
behind CLIProxyAPI, in both harnesses of a real VS Code.

OMP itself drops redacted thinking for any endpoint other than the official one (`wrapLeakedThinkingStream`), so the scripted API cannot
cover it.

### Only compared with OMP's code

The tokens of images, for all models in OMP's catalog that accept them (`npm run compare:omp`). They were not compared with real bills.

## What to try by hand

No test covers these in a real VS Code. They worked when they were last tried, so try them again if you change the code behind them.

| After a change of                       | Try                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The connection or the token             | Two windows and two gateways: a new address never gets the old token, and a new token reaches the other window                                                                                                                                                                                                                                                                                                                                                                                     |
| `src/gateway/http.ts`                   | A gateway behind `http.proxy`, and an `https://` gateway whose certificate only the system knows. A system certificate file that can't be read to its end: models still load over `http://`, and `https://` fails after 15 seconds                                                                                                                                                                                                                                                                 |
| The settings                            | `null`, an empty text, a number and an address with a password as the gateway's address. The status bar and the menu say what is wrong, and the password is in no log                                                                                                                                                                                                                                                                                                                              |
| The menu, its lists and input boxes     | Every way through it with the Back arrow and Escape, also with a slow gateway or a second command in between. The panel never closes between two steps, and the stored token stays hidden                                                                                                                                                                                                                                                                                                          |
| The tooltip                             | Long account names, several accounts, limits at 90% and 100%, no quotas, and notices above the quotas, in light, dark and high contrast themes. An open tooltip doesn't flicker while the extension tries to reconnect                                                                                                                                                                                                                                                                             |
| What happens when the gateway goes away | Stop it during a chat and start it again: the error icon appears, and goes away while the next reply is still arriving. Without a chat, **Retry Connection** in the menu and in the Command Palette brings the models back                                                                                                                                                                                                                                                                         |
| The saved copies of replies             | A long Local chat with a low `github.copilot.chat.summarizeAgentConversationHistoryThreshold`, until VS Code summarizes it in the background: the request for the summary contains the thinking of all replies. So do later requests for the replies that are still there, also if the turn had a single round of tool calls before the summary started. In a Copilot chat whose provider reports 730,000 tokens, an answer that arrives before the summary still has its thinking after a restart |
| Which copy belongs to which reply       | A chat in Ask mode, also one that was in Agent mode before, with Claude and with Grok: later requests contain the thinking of all replies that they show                                                                                                                                                                                                                                                                                                                                           |
| Forked Copilot chats                    | Fork a chat with `/fork`, and the fork again, with Claude and with a GPT model, and then restart VS Code: later requests contain the thinking of all replies                                                                                                                                                                                                                                                                                                                                       |
| Replies that are stopped                | Stop a reply of Claude and of a GPT model while its text arrives, in Agent and in Ask mode: later requests that have its text also contain its thinking                                                                                                                                                                                                                                                                                                                                            |
| How thinking is shown                   | Replies with several blocks of thinking, with thinking that has no text, and with line breaks after the answer, in both harnesses: no empty line or group appears, and the answer is there once. The same after a restart. `npm run test:vscode` only checks that blocks in a row are one group in Local                                                                                                                                                                                           |
| The time of thinking                    | A Copilot chat in which a reply has thinking and then one tool call with a signature, as from Gemini. After a restart, the thinking of the next reply still has its time, such as "Thought for 1s". That of the reply with the call loses it, which is [VS Code's own mistake](https://github.com/microsoft/vscode/issues/355386)                                                                                                                                                                  |
| Discarded thinking                      | A reply that OMP starts over during its first block of thinking. In both harnesses, the new thinking starts on a line of its own, and in Copilot chats, it keeps its time after a restart. Also a Copilot chat in which OMP starts a reply over twice: first it has a text, then only thinking, and at last only a tool call with a signature. Clear the copies with **Check Saved Thinking**, and send another message without a restart: the request doesn't contain the discarded text          |
| The names of models                     | Several providers with a model of the same name: both harnesses list them with the provider. Add such a provider while a chat is open: the chat goes on with the same model                                                                                                                                                                                                                                                                                                                        |
| Errors of a provider                    | A scripted 429 with a wait: chats in both harnesses say when to try again. A reply that OMP starts over and that then ends with an error, in a Copilot chat: the next request doesn't contain the discarded thinking                                                                                                                                                                                                                                                                               |

## Not tried

Tool chats and returned thinking with a real provider, anything while signed in to Copilot, and anything on macOS. See
[knownGaps.md](knownGaps.md) for details and for what is worth trying.
