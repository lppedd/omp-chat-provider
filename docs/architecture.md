# Architecture

How the extension is organized, and why it works the way it does. Facts about undocumented behaviour were found with VS Code 1.151.1 and
OMP 19.8.14.

VS Code has two ways to run a chat, and both use this extension's models. In the **Local harness**, the built-in Copilot Chat extension
runs the chat. In the **Copilot harness**, a separate process does (the Agent Host). They treat the chat's history differently, which
explains much of what follows.

## Scope

- The extension offers the models of a gateway that the user already runs. It never talks to a provider itself, and never sees a provider's
  login.
- It uses OMP's own routes, `/v1/pi/models` and `/v1/pi/stream`, because only they carry every detail of the models and return reasoning
  without loss. This protocol may change, so the gateway's version is checked and every answer is validated.
- Only chat models are shown.
- The token is kept in VS Code's SecretStorage.
- Reasoning goes back to the model unchanged, including Claude's thinking signatures, in both harnesses.

## Layout

- `src/extension.ts`: composition root. It registers every component in a di-wise-neo container and starts them.
- `src/injectionTokens.ts`: injection tokens for what the container cannot create, such as VS Code's `ExtensionContext`.
- `src/notices.ts`: what components tell the user in the status bar's tooltip.
- `src/time.ts`: how times are written for the user, always with the date.
- `src/shared.ts`: small functions that several of these use, such as checks of unknown data.
- `src/html.ts`: writes the HTML of the tooltip, and escapes every text in it.
- `src/log.ts`: how messages look in the log, and how errors are described there. See [Log](#log).
- `src/backgroundTask.ts`: work that is scheduled for later or running, such as reading the models and the quotas.
- `src/extension/`: settings, the connection and its setup, commands, the utility models, and the status bar item with its notices.
  `gatewayConnection.ts` connects and knows the state, and `retryWait.ts` how long to wait after a failure. `settings.ts` checks
  the extension's own settings, and `storedGatewayEndpoint.ts` has the address and the token.
- `src/wizard/`: everything that asks the user in a list or an input box. `managementWizard.ts` has the steps, `panel.ts` shows them, and
  `rows.ts` has the rows of the longer lists.
- `src/gateway/`: address and token, HTTP client, SSE events, validation, errors. No `vscode` import.
- `src/chat/provider.ts`: the interface between VS Code's chat and everything else.
- `src/chat/models.ts`, `registry.ts`: OMP catalog rows to VS Code models, and the current list of them.
- `src/chat/convert.ts`, `request.ts`: VS Code history to OMP messages. `response.ts`: OMP events to VS Code parts.
- `src/chat/compaction.ts`: recognizes the one kind of summary request that needs special treatment.
- `src/chat/copilotMentions.ts`: removes from the system prompt what tells the model that it is Copilot, if the user wants that.
- `src/chat/replay.ts`: carries reasoning state through VS Code's history. Read its header first.
- `src/chat/savedStates.ts`: saves that state for Copilot chats too and finds it again. `replyStore.ts` keeps the files.
- `src/chat/requestLog.ts`: what the log says about a request.
- `src/chat/host.ts`: VS Code features that exist at runtime but not in the published typings.
- `src/chat/tokens.ts`: estimates how many tokens a message has.
- `src/imageTokens/`: how many tokens an image costs, copied from OMP. To update it, follow [updateImageTokens.md](updateImageTokens.md).
- `src/quota/`: `quotas.ts` reads and keeps the quotas, `format.ts` words them for the tooltip and the list, and
  `quotaTable.ts` writes the table for the tooltip.
- `media/`: the drawings `icon.svg` (the extension's icon) and `glyph.svg` (the one in the status bar), and the files that
  `scripts/icons.mjs` makes from them. Only those go into the `.vsix`.
- `test/`: see [testing.md](testing.md).

## Components

- A component is a class with one job, registered in `src/extension.ts` with one instance per window. It gets what it needs through its
  constructor, with decorators: `@Inject(ModelRegistry) private readonly registry: ModelRegistry`. Don't use `inject()` in fields.
- The compiler does not check that the token fits the parameter's type, or that a component is registered. Register new components in
  `test/support/client.ts` too, or cover them in `test:vscode`, which starts the real container.
- A component listens itself to what it depends on, such as settings, and disposes its listeners. It exists only once something asks for it,
  so `src/extension.ts` must create, directly or through others, whatever has to listen from the start.
- `deactivate` disposes the container, which calls `dispose()` on every component it has created. VS Code waits for it, so a `dispose()` may
  return a promise. It must not log after its first `await`, because VS Code closes the log in the meantime.
- The container does not dispose registered values, such as the log. They belong in `context.subscriptions`.
- Functions without state, such as those in `convert.ts`, stay plain functions.
- Objects that live for one request, such as `GatewayClient` and `ResponseWriter`, are created where they are used.

## Reasoning between turns

- **There are two carriers.** The Local harness keeps one `stateful_marker` data part per reply and drops historical thinking. The Copilot
  harness drops markers but keeps `encrypted_content` of thinking parts. Both are written.
- The marker prefix is `omp-chat-provider`, never a model id: the Agent Host would read an id as a `previous_response_id` and leave out
  earlier history. A history that starts at a lone marker is refused rather than answered without context.
- Thinking part ids start with `rs_`, because the Agent Host only keeps such ids, and are unique per block, because it merges neighbours with
  equal ids.
- **Reopened Copilot chats need a saved copy** (`src/chat/replyStore.ts`). When the Agent Host reopens a session (after a restart, or on
  `clientToolsChanged` and similar in `agenthost.log`), the Copilot runtime strips the reasoning of earlier turns before any extension sees the
  request. Each finished reply is therefore filed under `_conversationId`, plus the reply's text and tool call ids. Replies that look the
  same, such as two that say "Done.", share a file.
- **Replies that look the same are told apart by what came before them** (`agreement` in `src/chat/savedStates.ts`). Each saved copy has short
  hashes of the 30 messages before its reply. The copy with the longest row of messages directly before it that are also in the chat is the right one,
  if it fits no other reply as well or better. If two are equally good, none is restored: wrong reasoning is worse than none.
- **In Copilot chats, the user's message before the reply is nearly always enough.** Copilot starts what the user writes with the time, as
  `<current_datetime>`, to the millisecond, and keeps it when it reopens the chat (live). So even the same text has another hash when it is sent
  again. Only messages that the user sends during a turn come without the time (live). Copilot's own `<system_reminder>` texts don't count, because
  one of them moves to the end when it reopens a chat (live).
- **There are often more copies than replies**, so their order says little. Replies disappear from a chat when the user edits a message
  or sends it again, and with `/compact`. And the requests of subagents have the `_conversationId` of the chat (all live). The ids of tool calls
  aren't enough either, because some providers use the same ones again, which OMP corrects itself when it sends them (source).
- **A summary hides what came before, but its own copy still knows.** Both harnesses replace the start of a long chat with a summary. The model
  wrote it in a request of the same chat, so it has a saved copy too, whose hashes tell what the summary has replaced (`summarizedPast`). They
  are used as if the messages were still there, also for the hashes of new replies. This matters for an answer that arrives while the
  summary is made: afterwards, only its own text is left to recognize it by (both harnesses, live).
- **A summary is recognized by VS Code's wording around it.** If its copy isn't found, what came before counts as unknown, and a reply is restored
  if only one copy fits. If VS Code changes the wording so that the summary itself isn't recognized, tool calls are still found by their ids, and so
  is what follows them, but not an answer right after the summary.
- **The newest copy isn't always the right one**, even if a message has only one answer. Copilot can start several subagents in the same
  millisecond, so with the same prompt they have the same hash. If they also give the same answer, nothing tells their copies apart (live).
- **Nothing that the extension sends could identify a reply without tool calls in a reopened chat.** The Agent Host makes up the ids of messages itself, and only
  passes on their role and content (source). Copilot's `events.jsonl` has our ids next to every reply with thinking (live), but it is a
  private file that contains the whole chat.
- **Reopening also changes the ids of tool calls**: `call_1|fc_1`, as OMP names those of OpenAI's models, becomes `call_1_fc_1` (live). So ids
  are compared by `comparableCallId`, and the original goes back to OMP for the call and its result. Otherwise the request would differ from
  the ones before it, and the prompt cache would be lost. Copilot can still change the start of a request itself: it adds a line to the
  system prompt when some tools arrive, and after a restart it moves its reminder of deferred tools to the end (live).
- **The same copy returns the signatures of text in open Copilot chats**: OpenAI's message id and phase, and Gemini's `thoughtSignature`. The
  Agent Host has no place for them. An open chat's thinking parts carry the random id of their reply, so the copy with that id is used. A reply
  without thinking has no id and is found as in a reopened chat. The signatures can't go into an empty thinking part, as those of
  tool calls do: they are known only after the text, so every answer would end with one.
- `COPILOT_STRIP_REASONING_ON_RESUME=false` in VS Code's environment stops Copilot from stripping. An extension cannot set it, and it is only
  mentioned in the runtime's type definitions, so nothing here depends on it.
- **Local chats need the saved copy around a summary.** Copilot Chat sends a `_conversationId` as well (live). It leaves out all markers when it
  summarizes a chat in the background. After that, the replies written while the summary was made, and usually the one just before, stay in
  the chat, but without their markers (both live, the reason in `extChatEndpoint.ts`). The saved copy brings their reasoning back, and the prompt
  cache stays useful. A marker already has the whole state, so replies with one are not looked up.
- **Any reply in Local can lack its marker, not only the oldest ones.** VS Code can lose a summary when it restarts, if the turn that first used
  it was sent again or ended with an error. The replies from before the summary then have their markers again, but those from after it don't (live).
  So the place of a reply without a marker doesn't tell whether it is ours.
- **In Local, a reply of another provider can get our reasoning** if it has the same text as one of ours that is no longer in the chat, or that
  has lost its marker, and answers the same words (live). If it has tool calls, their ids must be the same too, and if the provider uses the same
  ids again, the user's words don't matter (live). Local's messages only contain the date, not the time. This is accepted, because it is rare,
  and the reasoning fits the text.

What the saved copy can't do:

- It cannot restore turns that Copilot compacted or forked into another chat, nor replies with the same text to the same message if one was
  repeated or not saved, or if they are from different subagents. They go out without reasoning.
- The copy of a summary isn't found if a model of another provider wrote it. In Local, there is none either if `/compact` or a chat that suddenly
  didn't fit has caused the summary, because Copilot Chat sends these requests without a `_conversationId` (live). The answer right after the
  summary is then only restored if no other copy has the same text.
- Once the user has cleared the saved thinking, reopened Copilot chats lack the deleted reasoning, and open ones the signatures of text of
  OpenAI's and Gemini's models. Local chats only lack it around the next summary. Rarely, an answer from before gets the reasoning of a later one that has
  left the chat again, if both have the same text and the same words or tool call before them (source). A reply that could not be saved can cause
  the same.
- It is not encrypted. Copilot keeps the same reasoning in its own `events.jsonl`.
- A message that Copilot merged from several replies goes out without the signatures of its text.

## Requests

- **Every chat has its own `sessionId` at OMP**, because OMP keeps state under it, and for Cursor's models even the conversation. Both
  harnesses send an id, `_conversationId` (live, VS Code 1.151.1). If the Local harness sends none, the first request makes one up, and the
  markers of the replies carry it from then on (`localChatName`).
- **Some context windows are for the input alone** (`tokenLimits` in `src/chat/models.ts`), so the space for the reply isn't taken out of them.
  Either OMP lowered the window to the size from which the whole request costs more, unless its setting `extendedContext` is on, or the model is
  used with a ChatGPT login (source). The first case is recognized by a window that equals the threshold in the price. VS Code compacts a
  chat at about 80% of the input limit (live), but a large tool result can still take a request over the threshold.
- **For some models, this isn't recognized, or left out on purpose**, so they keep a smaller input than they could have. The rows of 12 models of
  GitHub Copilot don't have the threshold. The GPT-5 Codex models of other providers than the ChatGPT login have a window of 272K, which is
  only their input (source), but nothing except their names says so. The real window of Cursor's models can have the same size as the threshold.
  That of Devin's models is larger, according to OMP's changelog, so they aren't left out, but we have never seen their rows.
- **`maxContextWindowTokens` must be the sum of input and output.** The Copilot harness keeps the input within what the output leaves of it, and doesn't
  even send a request if that is nothing (live). So VS Code shows 200K for Claude Haiku 5.5, of which 100K are for the input.
- Model ids are `provider/id`, the only form the gateway resolves unambiguously.
- **The Local harness picks its system prompt by a model's `family`** (live). It recognizes Claude, GPT and Grok only at the start of the name, so
  `modelFamily` removes the maker and region that Bedrock and others put in front. MiniMax, Kimi, GLM 4.6 and GLM 4.7 are also found behind them
  (source). Venice writes `gpt-56` for GPT-5.6, which therefore gets the prompt for GPT-6, as other GPT models do that VS Code doesn't know (live).
  Copilot Chat decides more by the family, such as whether it accepts a PDF (live). The Copilot harness ignores the family (live).
- **Don't rename the vendor**, `omp-chat-provider`. VS Code saves it with every chat and setting that names a model. Copilot chats that used a model
  of the old name can't be opened anymore, not even to select another model (live).
- **VS Code has two utility models, and neither stands in for the other.** `chat.utilitySmallModel` does nearly all jobs, in both harnesses:
  chat titles (live), commit messages in Source Control (live) and descriptions of pull requests. `chat.utilityModel` does a few larger
  ones, only in the Copilot Chat extension, such as **Search with AI** and debug configurations. The Agent Host never gets this setting. A
  comment in VS Code says that it writes titles and summaries, but no caller does that. If one is empty, its jobs by default go to a
  GitHub Copilot model, or fail if the user is signed out. Signed out, Local chat also asks to set them if either is empty. (All of this
  from source, unless marked.)
- **Copilot chats ignore the utility models in a workspace's settings.** The Agent Host only gets `chat.utilitySmallModel` from the user's
  settings (live), because it serves all windows (source). So the provider also publishes the user's model if the workspace has another one.
- Utility models with a fixed effort are hidden copies of a model, `<id>:utility-<effort>`, because VS Code's setting holds only a model id.
  VS Code's settings editor doesn't list them, so it shows **Default** instead, and choosing that changes nothing (live). That's why our own
  list can unset a model.
- **The model picker of Copilot chats shows these copies too**, because the Agent Host ignores `isUserSelectable` (live). When the user sets
  another utility model or effort, the copy is gone, and a chat that uses it is stuck: its messages no longer reach us, a dialog asks to sign in
  to GitHub Copilot (tried only signed out), and after a restart the chat can't be opened (live). So the copies are named "Utility Model: …",
  which nobody takes for a model to chat with. They can't be hidden: `targetChatSessionType` would take them out of the picker, but the Agent Host looks up
  `chat.utilitySmallModel` in the same list, so chat titles would no longer get the user's model (live).
- **Picking another model repairs such a chat, but only with the next message**: VS Code doesn't save the choice before. After a restart, the
  copy must exist again first, or the chat can't be opened (live).
- **These copies are the only exact way to have an effort for small jobs.** Without them, we would have to recognize such jobs by what their
  requests lack, a `_conversationId` and tools. But some requests of Local chats lack both too, such as those of `/newNotebook` and
  `/setupTests` (live). Universal Chat Provider has such copies as well (source). The copies could be hidden if VS Code passed
  `isUserSelectable` on to the Agent Host. [Issue 340138](https://github.com/microsoft/vscode/issues/340138) is about other fields that it drops.
- **Requests for a summary keep their model, tools and effort**, because a change would make the prompt cache useless. Only Local's requests
  with a system prompt of their own are kept out of the cache. Read [summaryRequests.md](summaryRequests.md) before changing it.
- **The output limit for the title of a Copilot chat is not passed on** (`outputLimit` in `src/chat/request.ts`). It is 32 tokens (live), but
  OpenAI and others count the thinking too, and OMP adds room for it only with some models, such as Claude (live). Turning thinking off often
  doesn't help, because OMP then sends many models the lowest effort (live). The title is recognized as a request of VS Code itself (`core`)
  without a `_conversationId`. Its other requests like that, such as those of MCP servers, have no limit (source). The Local harness
  isn't affected, because it asks for titles without a limit (live). Limits of other extensions are still passed on (live).
- **Mentions of Copilot are removed by their exact wording** (`src/chat/copilotMentions.ts`), only if the user turns on
  `ompChatProvider.removeCopilotMentions`. Searching for the word would also change the user's instructions, and names that the model needs,
  such as the tool `copilot_getNotebookSummary` or the folder `.copilot`. VS Code 1.151.1 has four wordings in the Local harness, depending
  on the model. The Copilot harness has one for the chats of all models, and another for its subagent `general-purpose` (live, 33 models,
  the subagent with 3). The code also removes that the model works in VS Code, where the prompt introduces it, and that it has to follow
  Microsoft's content policies (live). The descriptions of VS Code's skills and tools stay. For a message from Voice Mode, most modes in
  Local add a paragraph, of which only the name is removed (live, with the message sent by a command). The user's instructions, skills and
  agents are in the same prompt, in other places in each harness. So the harness decides what is changed (`harnessOf`, by
  `requestInitiator`), and a sentence is only changed where VS Code puts it. Requests to count tokens are not changed: VS Code uses the
  count of its system prompt only for the breakdown in the context indicator.
  When VS Code changes its texts, follow [updateCopilotMentions.md](updateCopilotMentions.md).
- **Token counts are estimates** (`src/chat/tokens.ts`). VS Code uses those of plain text to decide what fits into the context, and those of
  messages only for the breakdown in the context indicator. Text is estimated with `tokenx`, images with OMP's formula for the model. When in
  doubt, count too much: too little can make a request exceed the model's limit. Only the thinking of finished turns is left out on purpose.
  [tokenCounts.md](tokenCounts.md) says why.

## Connection

- The minimum gateway version is 19.1.1, where `/v1/pi/models` appeared. A newer major version than the tested one is only mentioned.
- **An address that isn't valid is never replaced by the default**, because the user would not notice that it is another gateway.
  `ExtensionSettings.getGatewayUrl()` tells whether the entry is `ok`, `missing` or has an `error`, for the box where it is corrected. Everyone
  else uses `GatewayEndpoint.getUrl()`, which throws. Neither error repeats the entry, because it may contain a password.
- **`GatewayConnection.refresh` is satisfied with a recent answer, and `reconnect` always asks the gateway.** After a failure, the
  connection tries again by itself. Only these automatic attempts make the next wait longer.
- **`BackgroundTask` knows whether work is scheduled or running, and its owner decides when to do it.** `GatewayConnection` and `Quotas` have
  one each. Work that was stopped must not change or schedule anything, so it checks its signal before it does.
- The token is stored together with the address it was entered for, and is only sent there. `StoredGatewayEndpoint.save` stores both and
  reports it as one change, so that nobody connects without the token in between.
- `fetch` is not used, because VS Code's version of it can hang while it loads the system's certificates. `src/gateway/http.ts` has the details.
- A 401 counts as a rejected token only in the gateway's own form (`{"error":"unauthorized"}`). Provider 401s are shown as they are.
- OMP appends the provider's wait time to an error message, as ` retry-after-ms=<number>`. `modelRequestError` turns it into a sentence with the
  time, and VS Code gets the number. The Copilot harness repeats such a request 5 times before it shows the error.
- **There is no `extensionKind`**, so in remote windows the extension runs on the remote machine, next to Copilot Chat. VS Code shows an extension
  only the models that are offered in its own extension host. With `ui`, Copilot Chat finds none and Local chats never end. The price is that
  `127.0.0.1` means the remote machine.
- Signed out, Local chat needs the built-in Copilot Chat extension enabled, which VS Code turns off in a new profile. Without it, a Local chat
  asks to sign in and doesn't end until that is closed.

## Quotas

- They come from the gateway's `/v1/usage`, never from the providers. The gateway caches each account for 5 minutes, so asking more often is
  pointless. They are read when the gateway connects, after replies, and every 5 minutes after a failure, but not before the last attempt is
  5 minutes old. When the user opens the list, chooses **Refresh Models** or **Retry Connection**, or enters the address or the token,
  they are read at once.
- If the gateway refuses our token with a 403, as it does with the tokens of `--clients`, that is only information. They are then read again
  in all these cases, except every 5 minutes.
- **Only accounts that would have the same heading get more in it** (`accountTitles`), because a long heading hides the reset time in the
  list (live). They get the organization's name, or the beginning of its id if OMP doesn't know the name, and a number if that isn't enough.
  Claude's `accountId` is no help, because it is the same in all organizations of a user (source). The numbers follow the order of the
  gateway's answer, as in `omp usage`, so they can shift if OMP leaves an account out.
- Saved resets are only shown, because the gateway has no route to use one. That takes `omp usage reset`.

## Log

- **Every message starts with its section**: `[extension]`, `[connection]`, `[quotas]`, `[chat]` for the saved thinking, or
  `[chat request#12]`. A chat sends several requests, and the code after `chat` in their first message tells which of them belong together.
  VS Code adds the time and the level, and its filter finds a section or a number.
- **Levels**: `error` if something the user wants doesn't work, `warn` if it works with less, `info` for what a bug report always needs, and
  `debug` for the course of each request. There is no `trace`, so that people only have to be asked for one level.
- **What is done again and again goes through `OutcomeLog`** (`src/log.ts`). Failures in a row are numbered and keep their level, however many there are.
  Only the news that everything is still fine becomes a debug message.
- **Never log the text of a chat, thinking, names or input of tools, file paths or the token.** Errors go through `describeError`, which leaves out
  the user's folders. Only the gateway's address and the error messages of providers are logged as they are.
- **Fingerprints** (`src/chat/requestLog.ts`) show whether thinking returns unchanged. Each reply logs one, and every later request logs those of all
  earlier replies. This ends at the gateway: what OMP sends on to the provider is not in this log.

## Lists and input boxes

- **One wizard asks, and others act.** `ManagementWizard` is a loop over steps, and each step returns the next one, with the step that its Back
  arrow leads to. A step that the wizard starts with has no arrow. The answers go to `GatewaySetup`, `UtilityModels` and `ReplyStore`, which don't know
  the wizard. Two runs can overlap, so what belongs to one is in its states, never in a field.
- **All lists and input boxes go through `Panel`**, never through `window.showQuickPick` or `showInputBox`, which have no Back arrow. It is
  generic and knows none of the steps: an option that only makes sense for one of them doesn't belong there. A step shows its successor before
  it closes. Otherwise VS Code closes the panel and fades in a new one, which takes a quarter of a second.
- **Nobody closes the panel.** Each step closes itself a moment after its answer, and only itself, never what another command shows. So don't wait
  for anything between two steps, or the panel is closed and faded in again. Give the next step a promise instead. If that fails, the step closes
  itself too, and `Commands` shows the error.
- **The box for the token holds the stored one**, so that Enter keeps it, and an empty box can mean that the gateway needs none. VS Code selects
  it, so pasting replaces it. It is only filled in for the address it was entered for.
- **Typing hides nothing in two lists.** The quotas are only there to be read. In **Check Saved Thinking**, VS Code would otherwise highlight the
  best match, which can be the row that deletes. Every row has `alwaysShow`, and `sortByLabel`, which the typings lack, keeps the order and the
  account names.

## Status bar and notices

- **Notices** (`src/notices.ts`) tell the user what is wrong or good to know. A component that has something to tell implements `NoticeSource`, and
  `src/extension.ts` registers it as `INoticeSource`. It keeps the state itself, so nobody has to remember to take a notice back. It stays silent
  about consequences of a problem that another source reports. The tooltip shows all notices, the most serious first. Sources also write them to the
  log, every time.
- The status bar item shows only its glyph and name, on purpose: no numbers and no background colour. Only an error replaces the glyph, because then
  no model can be used. Anything more would annoy people who start their gateway only when they need it.
- A click opens the menu, as it is and without reading the quotas. The tooltip has the quotas already, and **Show Quotas** in the menu reads them
  again. It doesn't connect either: while the gateway can't be reached, the first entry is **Retry Connection**.
- **The Command Palette follows the menu**: it has either **Refresh Models** or **Retry Connection**. They are two commands that do the same, because
  VS Code allows one title per command. `Commands` sets the context key for the `when` conditions in `package.json`. Both commands still run while
  they are hidden, so keyboard shortcuts for them always work.
- **VS Code lets little HTML into the tooltip**, and leaves out the rest without a word (source). Styles are only allowed for a `<span>`, and only
  `color`, `background-color`, `display:inline-block` and `border-radius`, in this order. Cells can have a `width` and a `height`, but no
  padding, and their texts can't be kept on one line. So the space between columns is made of non-breaking spaces, that between accounts is
  an empty row, and each part of a bar is a colored `<span>` around an empty table, which gives it its size (live). Another empty
  table keeps the cell of a bar as wide as the bar, even if long texts make the table wider than the tooltip (live). The bar has no
  round ends, because its parts can't lie on top of each other: a `<span>` with another one inside is as high as a line of text (live).
- **The line between the notices and the quotas has an empty table after it**, which makes the space below the line. In its tooltips, VS Code
  moves what follows a line 4 pixels up (source). Paragraphs have enough space around them for that, but tables have none, so the quotas would
  overlap the line (live).
- The bars turn yellow at 90%, where OMP starts to warn too (source), and red at 100%. They have VS Code's colors for charts.
  The bars of its own chat have the color of the focus border instead of blue (source). In the dark high contrast theme, that is an orange which
  is hard to tell from the yellow and the red (live).
- **The tooltip and the Show Quotas list put their rows together separately**, from the same small functions in `format.ts`, because they show
  different things: the tooltip leaves out OMP's notes, and draws other bars.
- Times always have the date, as in "Dec 25, 20:45", because VS Code doesn't say when it opens the tooltip, so a text can still be there the next
  day. For the same reason, reset times are moments, not countdowns.
- Times use a 24-hour clock and English names, whatever the computer's language, like the rest of the texts. The time zone is shown once, because in
  a remote window it is the remote computer's.
- **The glyph is drawn in whole units on a square of 16 × 16**, because VS Code shows it 16 pixels high. All edges are then sharp at a display scale
  of 100%. In the status bar, this holds only for the horizontal ones: VS Code places the items by the width of their texts, which is rarely a whole
  number of pixels, so the left and right edges can be a little soft.
