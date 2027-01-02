# Known gaps

What the extension doesn't do yet, why it matters and what was found out about it, so that the work can start from here.

The facts were found or checked again with OMP 19.8.14, VS Code 1.151.1 (with Copilot Chat 0.79.0) and Universal Chat Provider (UCP)
1.20.0, another extension that solves some of the same problems. Check them again before building on them if your versions are much newer.
**(live)** was tried with the real programs, with scripted model replies where a model was involved. **(source)** was only read in the
source code.

| Gap                                                                           | Importance               | Work            |
| ----------------------------------------------------------------------------- | ------------------------ | --------------- |
| [The gateway must be started by hand](#the-gateway-must-be-started-by-hand)   | High                     | Medium to large |
| [Subagents may use models outside OMP](#subagents-may-use-models-outside-omp) | Medium                   | Medium          |
| [No fast mode](#no-fast-mode)                                                 | Medium                   | Medium          |
| [Few setups were tested](#few-setups-were-tested)                             | Medium                   | Small per setup |
| [Moved chats lose their thinking](#moved-chats-lose-their-thinking)           | Medium                   | In VS Code      |
| [Models from `models.yml` are missing](#models-from-modelsyml-are-missing)    | Low, unless you use them | In OMP          |
| [PDFs don't reach the model](#pdfs-dont-reach-the-model)                      | Low                      | In OMP          |
| [Smaller limits](#smaller-limits)                                             | Low                      | Varies          |

When you close a gap, remove it here and correct the other documents.

## The gateway must be started by hand

**What is missing.** Two OMP processes must run before the models appear: the broker, which owns the logins, and the gateway, which is a client of
the broker. You also have to paste the gateway's token once.

**Why it matters.** It is the largest hurdle when setting up, and has to be repeated after every restart of the computer. The extension does cope
with a missing gateway: it keeps the last models and tries again after 10 seconds, then at growing intervals of up to 5 minutes.

**What was found out.**

- `omp auth-broker serve` offers the logins in OMP's own local database (source). `omp auth-gateway serve` refuses to start without a broker, but the
  environment variable `OMP_AUTH_BROKER_URL` is enough, so the user's OMP configuration would not have to change (live, `test/live/stack.ts` does it).
- `omp auth-gateway token` prints the token and creates it if needed (live). The extension could read it instead of asking.
- `omp auth-gateway stdio` looks like the ideal solution: one process without a broker, a port or a token, which also knows the models in
  `models.yml`. It started in under 3 seconds (live). But it returns each reply only when it is complete: a reply that took 3 seconds arrived in one
  piece at the end (live). That loses the live streaming, which is a main goal of this extension. If OMP adds streaming to it, this becomes the best
  way.

**How to close it.** An opt-in setting, for example `ompChatProvider.autoStart`. When the configured address is on this computer and nothing answers
there, start the broker and the gateway, and read the token. Never stop or replace processes that the extension didn't start.

**What makes it hard.**

- Several VS Code windows need one gateway together. They must not start two at the same moment, and closing one window must not end it for the others.
- VS Code started from the Dock or the start menu often has a different `PATH`, so `omp` may not be found. A setting for its path is needed.
- Ending processes works differently on Windows, so this has to be tried on each system.
- In remote windows, the extension runs on the remote computer, so the gateway would run there too.

## Subagents may use models outside OMP

**What is missing.** Copilot hands some work to subagents, for example to explore the code or to run commands. They have model settings of their own.
**OMP Chat Provider: Set Utility Models** only sets `chat.utilityModel` and `chat.utilitySmallModel`.

**Why it matters.** If you are signed in to Copilot, a subagent can use one of GitHub's models while your chat uses an OMP model. That uses your
Copilot allowance instead of your OMP accounts, and sends code to another provider than you picked.

**What was found out (source).** In the Local harness, these settings decide:

| Setting                                       | Default                                                   | To keep it within OMP                                         |
| --------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------- |
| `github.copilot.chat.executionSubagent.model` | `gpt-5.6-luna`                                            | `copilot-utility`, which means the utility model              |
| `github.copilot.chat.searchSubagent.model`    | empty: the chat's model. The subagent is off by default   | `copilot-utility`                                             |
| `chat.exploreAgent.defaultModel`              | empty: a fixed list of small, fast models in Copilot Chat | the utility model                                             |
| `chat.byokUtilityModelDefault`                | `copilot`                                                 | `mainAgent`: uses the chat's model if no utility model is set |

If the model for running commands isn't available, for example because you aren't signed in, Copilot uses the chat's model. So the problem mainly
concerns people who are signed in, and that was not tested.

For the Copilot harness, the models of the subagents `task` and `explore` are in `~/.copilot/settings.json`. UCP writes them there.

**How to close it.** First find out which model each subagent really uses when an OMP model is selected, by watching the requests in a live test while
signed in. Then let **OMP Chat Provider: Set Utility Models** offer to set these too. Ask before writing to `~/.copilot/settings.json`, because it
belongs to another program.

**Until then**, you can set these settings yourself.

## No fast mode

**What is missing.** Some providers answer faster for a higher price: Claude's fast mode, or the priority tier of OpenAI and Google. OMP offers it as
`/fast`. There is no way to choose it in VS Code.

**Why it matters.** It is a convenience for people who are willing to pay for speed. Nothing is broken without it.

**What was found out.**

- `/v1/pi/stream` already accepts it: with `options.serviceTier: "priority"`, OMP sent `speed: "fast"` to Anthropic (live). The other values are
  `auto`, `default`, `flex` (slower and cheaper), `scale` and `ultrafast` (source).
- The gateway accepts the option only with its main token. With a client token limited by `--clients`, it is dropped without an error (source).
- The difficult part is to know which models have it. `/v1/pi/models` has a field `serviceTiers`, but for all 47 chat models of the test gateway it was
  missing, including Claude Opus 5.6 (live). OMP fills it for providers that publish such a list, such as Codex, and for Devin (source).
- For Claude Haiku 4.5, OMP sent `speed: "fast"` as well (live). If Anthropic refuses, OMP repeats the request without it (source). So a wrong choice
  costs time, but the chat goes on.

**How to close it.** Add a choice "Speed" with "Standard" and "Fast" to the model picker, next to the thinking effort (`configurationSchema` in
`src/chat/models.ts`), and pass it on in `src/chat/request.ts`. Offer it if `serviceTiers` contains `priority`, and for families of models known to have
it. The price shown in the picker would be wrong for fast requests, so the choice should say that it costs more. Never turn it on by default.

## Few setups were tested

**What is missing.** The live tests ran on Linux with VS Code 1.151.0 and 1.151.1 and OMP 19.8.14. On Windows 10, the connection, the quotas and short
chats were tried by hand.

| Not tested                                | What could go wrong                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Longer chats on Windows, macOS as a whole | Little: the extension has no code for a certain system. File paths of saved thinking are the first thing to check                                                                                                                                                                                                                                         |
| Remote windows (SSH, WSL, containers)     | The extension runs on the remote computer, so `127.0.0.1` means that one. Only the reason for this was run live: with Copilot Chat in another extension host, Local chats never end                                                                                                                                                                       |
| Newer VS Code versions                    | The features that are missing from the published typings can change without notice                                                                                                                                                                                                                                                                        |
| OMP other than 19.8.12 and 19.8.14        | Little. With 19.4.1, the oldest version allowed, the connection, the model list and tool chats with Claude Sonnet 4.5 worked (live, without VS Code, and with `--no-extensions` removed from `test/live/stack.ts`). Quotas were only read from Kimi, because the other scripted account doesn't work with that version. The other tests need newer models |

**How to close it.** To try newer versions, follow [updateVscode.md](updateVscode.md) and [updateOmp.md](updateOmp.md). The live tests may need
changes for other systems. On GitHub, everything runs on Linux, and `npm run test:vscode` doesn't run at all.

## Moved chats lose their thinking

**What is missing.** A Local chat can go on in the Copilot harness, with **Continue In** > **Copilot** below the chat input. The chat then loses its
model, and the new requests contain only the text of the earlier messages. The other direction doesn't exist: VS Code doesn't offer Local as a target.

**Why it matters.** Signed out, the first message after the move ends in a GitHub sign-in window (live). What happens when signed in was not tested.
Copilot might use one of GitHub's models, which sends the chat to another provider than you picked. The model also no longer knows what its tools
returned, so it may repeat work.

**What was found out.** VS Code doesn't move the chat. It creates a new Copilot chat and copies the history into it.

- **The model is lost** because VS Code passes on its id without the vendor, `anthropic/claude-opus-5-6` instead of
  `omp-chat-provider/anthropic/claude-opus-5-6` (source). The Agent Host then waits 10 seconds for a model with that id and goes on without it
  (live, in its log).
- **Thinking, signatures of text, tool calls and their results are missing** in the requests, with a Claude and with an OpenAI model (live). VS Code
  copies the text of the thinking, but not our data (source). The chat still shows the tool calls.
- **The copies on disk can't help.** The new chat has another `_conversationId`, so they are not found (live). They aren't copied as for a
  fork either, because the messages of a Local chat have no time that proves which chat they come from (source). A search in all chats would
  only help up to the first tool call. From there on, the replies of a turn arrive as one message without its tool calls, which matches no saved
  reply, and the thinking belongs to those calls (source).
- **New replies are not affected.** Their thinking returns unchanged (live).

**How to close it.** Only VS Code can do that. The first step would be to report the lost model there.

**What you can do.** The chat is copied when you send the first message, so you can't correct the model before that. Close the sign-in window, select
the OMP model and send the message again. If the earlier tool results matter, stay in the Local chat, which keeps everything.

**How to try it again.** Send the message with Enter in the chat input. The command `workbench.action.chat.open` takes another way, without the
history.

## Models from `models.yml` are missing

**What is missing.** OMP lets you add your own models and providers in `~/.omp/agent/models.yml`, such as a local server. They work in OMP itself but
don't appear in VS Code.

**Why.** `omp auth-gateway serve` ignores this file on purpose: it could otherwise lead the shared logins of the broker to another address (source,
`createGatewayModelRegistry`). The extension can only show what the gateway lists.

**What you can do.**

- Write the provider as an OMP extension instead. Since 19.8.12, the gateway can load them, with the setting `auth.gateway.extensions` or
  `omp auth-gateway serve -e <file>` (source, OMP's changelog; not tried).
- For a local model, use another VS Code extension or VS Code's own model management next to this one.
- Ask OMP's authors for a way to include the file. `omp auth-gateway stdio` does include it (live), but can't stream, see
  [above](#the-gateway-must-be-started-by-hand).

## PDFs don't reach the model

**What is missing.** Text files and images in the formats PNG, JPEG, GIF and WebP reach the model. For any other attachment, such as a PDF or a BMP
image, the model only gets a note that something was left out.

In the Local harness, a PDF doesn't even reach the extension, and the model gets no note (live). VS Code marks the file in yellow, but not for Claude,
GPT-5 and GPT-6: it takes for granted that they get the PDF, and then loses it on the way to the extension (live with Claude, otherwise source).

**Why.** OMP's own message format has text, images, audio and references to videos, but no documents (source, `UserContentBlock` in OMP's `types.ts`).

**What you can do.** Convert the PDF to text or images, or let the model read it with a tool. Closing the gap needs a new kind of content in OMP.

## Smaller limits

- **Some thinking can't be restored** in reopened Copilot chats, and in Local chats in Ask mode or, rarely, after a summary. The chat works, but the model
  doesn't see that thinking, or, very rarely, sees that of another answer with the same text. All known cases are in
  [What the saved copy can't do](architecture.md#what-the-saved-copy-cant-do), except [moved chats](#moved-chats-lose-their-thinking).
- **Failed tools aren't marked as failed.** OMP has a field `isError` for tool results. VS Code has one too, outside its published API, but neither
  harness sets it for the requests that reach the extension (source): Local leaves it out in `extChatEndpoint.ts`, and Copilot in
  `agentHostByokLmHandler.ts`. The extension passes it on, so this starts to work once VS Code sets it. Until then, the model only reads the error in the
  tool's text. Don't guess from that text, because a file that a tool read successfully can contain the word "ERROR" too.
- **`managementCommand` is deprecated.** VS Code wants extensions to describe their settings in `configuration` instead, in the same
  `languageModelChatProviders` entry of `package.json`. It then asks for the values itself and passes them on as `options.configuration` when it wants
  the models (source). That field isn't in the published typings yet, and the quotas would need the address and the token too, so the extension keeps
  `managementCommand` for now.
- **Copilot chats always use the larger context of a model** if it has two, as most GPT models with a ChatGPT login do. We offer the choice as
  `contextSize`, but that harness drops it (live), so a chat with GPT-6.2 Sol is only summarized at about 700,000 tokens (live). VS Code has to
  pass the choice on: [issue 333017](https://github.com/microsoft/vscode/issues/333017), with a fix in
  [pull request 341913](https://github.com/microsoft/vscode/pull/341913), which was not in its `main` on December 27, 2026. That fix reads our
  `contextSize` as it is, with its default, so nothing has to change here (source). Don't work around it with a `maxContextWindowTokens` made for
  the smaller context: Copilot respects that (live), but it would also limit the larger choice once the fix is there (source).
- **Token counts are estimates.** See `src/chat/tokens.ts`, [tokenCounts.md](tokenCounts.md) for thinking and
  [updateImageTokens.md](updateImageTokens.md) for images.
- **No web search by the provider itself.** OMP's `/v1/pi/stream` has no option for it (source). The tools of VS Code and MCP servers work
  as usual.
- **No image generation, dictation or embeddings.** The gateway has routes for them, but the extension only covers chat.
