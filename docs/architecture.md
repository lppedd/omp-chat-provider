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
  `gatewayConnection.ts` connects and knows the state. `settings.ts` checks the extension's own settings, and
  `storedGatewayEndpoint.ts` has the address and the token.
- `src/wizard/`: everything that asks the user in a list or an input box. `managementWizard.ts` has the steps, `panel.ts` shows them, and
  `rows.ts` has the rows of the longer lists.
- `src/gateway/`: address and token, HTTP client, SSE events, validation, errors. No `vscode` import.
- `src/chat/provider.ts`: the interface between VS Code's chat and everything else.
- `src/chat/models.ts`, `registry.ts`: OMP catalog rows to VS Code models, and the current list of them.
- `src/chat/convert.ts`, `request.ts`: VS Code history to OMP messages. `response.ts`: OMP events to VS Code parts.
- `src/chat/codexHistory.ts`: works around a flaw of OMP with ChatGPT logins, see [Requests](#requests).
- `src/chat/compaction.ts`: recognizes the one kind of summary request that needs special treatment.
- `src/chat/copilotMentions.ts`: removes from the system prompt what tells the model that it is Copilot, if the user wants that.
- `src/chat/replay.ts`: carries reasoning state through VS Code's history. Read its header first.
- `src/chat/savedStates.ts`: saves that state on disk too, for what VS Code loses, and finds it again. `history.ts` finds out what
  a reply is recognized by, for saving and for finding it, and knows VS Code's wordings. `replyStore.ts` keeps the files.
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
- The compiler does not check that the token fits the parameter's type, or that a component is registered. `test/extension.test.ts` fails
  if one that others need is missing in `src/extension.ts`. A new `INoticeSource` needs a check of its own there, because nothing else fails
  without it. Register new components in `test/support/client.ts` too if tests need them.
- A component listens itself to what it depends on, such as settings, and disposes its listeners. It exists only once something asks for it,
  so `src/extension.ts` must create, directly or through others, whatever has to listen from the start.
- `deactivate` disposes the container, which calls `dispose()` on every component it has created. VS Code waits for it, so a `dispose()` may
  return a promise. It must not log after its first `await`, because VS Code closes the log in the meantime.
- The container does not dispose registered values, such as the log. They belong in `context.subscriptions`.
- Functions without state, such as those in `convert.ts`, stay plain functions.
- Objects that live for one request, such as `GatewayClient` and `ResponseWriter`, are created where they are used.

## Reasoning between turns

### The two carriers

- **There are two carriers.** The Local harness keeps one `stateful_marker` data part per reply and drops historical thinking. The Copilot
  harness drops markers but keeps `encrypted_content` of thinking parts. Both are written.
- The marker prefix is `omp-chat-provider`, never a model id: the Agent Host would read an id as a `previous_response_id` and leave out
  earlier history. A history that starts at a lone marker is refused rather than answered without context.
- Thinking part ids start with `rs_`, because the Agent Host only keeps such ids. Each block has the id of its place in the reply, because the
  Agent Host merges neighbours with equal ids.

### How thinking is shown

- **New thinking has the id of the discarded thinking at the same place, and a blank line before it** (`show` in `src/chat/response.ts`). Without
  the blank line, VS Code shows both as one text, as in "Let meHm" (live in both harnesses). With another id, the new thinking would lose its time
  when VS Code reopens a Copilot chat (live), see below. This only works if the new thinking has the place of what was shown last. Otherwise, for
  example if OMP starts over during the second block of thinking, Local can show the new thinking without a line break (live).
- **The state of a thinking block follows it in a part without text.** In Local chats, VS Code shows the thinking after an empty part as a new
  group, but in Copilot chats, blocks that follow each other are one group (both live). So in Local, this part has a blank line instead if
  there is thinking right before it. Without thinking before it, the blank line would appear as an empty group (live). All of this also goes for
  a block that has no text at all, as OpenAI's models can send: only its state is passed on.
- **In Copilot chats, the text of that part is an empty list, except right after other thinking.** With an empty string, Copilot shows an empty
  group if the reply already had other thinking or another state (live), because it puts a blank line between two texts of thinking, even if they
  are empty (live). This also concerns the states of tool calls. Right after other thinking, the blank line stays in the same group, so nobody
  sees it, and it keeps the time of the next reply, see the next point (live).
- **A reopened Copilot chat can lack the time of thinking**, such as the "1s" in "Thought for 1s" (live). This is
  [issue 355386](https://github.com/microsoft/vscode/issues/355386) of VS Code. Copilot's runtime splits a reply into several messages, for example
  if a tool call follows a text, or if other thinking, visible or hidden, or a call with a state follows thinking. It also does so if the state of
  the whole reply follows the text, see below (all live). VS Code only compares the last message with what it has measured. So the thinking of such a
  reply loses its time. If the last message has no text at all, the next reply loses its time too, because VS Code adds it to what it has already
  measured (source). An empty string as the text of a state prevents the second loss, because Copilot turns it into a blank line. But if a text or a
  tool call is before the state, this line appears as an empty group, so we don't send it there (live). Nor can we prevent the split if a tool call
  follows a text, because the text is already shown when the call comes. A line break after the call would save the time of the next reply, but VS
  Code then no longer groups the calls (live).
- **Line breaks are only passed on right after other thinking** (`show` in `src/chat/response.ts`), because VS Code would show them as an empty
  group (live in both harnesses). With OpenAI's Responses API, OMP adds two at the end of each part of the thinking. CLIProxyAPI reports that
  end only after the answer for some of its models (live, CLIProxyAPI 8.1.43 with a scripted Devin). Such line breaks still go back to the
  model if they are part of the finished reply.
- **When a tool call starts, an empty part ends the thinking in Local chats.** The call itself is only passed on when the reply is complete.
  Until then, VS Code would show the thinking as still going on, as it does in Copilot chats (both live).

### What OMP discards or moves

- **Text that OMP has discarded isn't sent back** (`forgetDiscarded` in `src/chat/response.ts`). OMP can replace what it has already sent of a
  reply, for example if the model repeats itself, if the connection to ChatGPT breaks, or if a text turns out to be thinking (all live). VS Code
  can't take back text, so the user still sees both. But the state says for each text where it starts in what VS Code shows (`start`) and how
  long it is. Only these parts go back.
  VS Code also uses the whole text itself, for a summary or as the answer of a subagent in Local chats (live).
- **If OMP has discarded or moved blocks, a Copilot chat also gets the state of the whole reply** (`reportWholeReply` in
  `src/chat/response.ts`). VS Code can't take back or move the states of single blocks that it already has. If only these were left, because the
  saved copy is missing, the discarded thinking would go back to the model, and moved thinking would follow the answer (live). Claude doesn't
  accept a message that ends with thinking. The tool calls after it then have no states of their own: one at the place of discarded thinking
  has the same id, so Copilot would only keep the state of this call, and a discarded text would go back to the model (live).
  A reply that ends with an error gets this state too, because an open Copilot chat also sends what was shown of it (live), and nothing is saved
  for it.
- **Copilot can merge several replies into one message** (source), if no message of the user and no tool result is between them. We have never
  seen it. With the length of all its text (`textLength`), which the state of each whole reply has, the reply can be cut out again and rebuilt
  by itself (`fromThinkingParts` in `src/chat/convert.ts`, tried with the mock gateway).
- **Blocks that OMP has only moved aren't shown again** (`followMoves` in `src/chat/response.ts`). For most providers, OMP leaves out thinking
  without a text until it is complete. If the answer has started by then, the thinking comes after it, and only the finished reply has it
  before the answer. CLIProxyAPI causes this with some of its models, because it can end the thinking after the answer (live, OMP 19.9.1 and
  CLIProxyAPI 8.1.43 with a scripted Devin). OMP's own providers for Devin and Cursor also move blocks, as do some replies of Claude and
  Gemini (tried with OMP's code and scripted answers). Each block is looked up by itself, so one that has changed doesn't make the others appear
  again. An image is recognized by its data.
- **Thinking can still appear twice if OMP stops a model that repeats itself while it thinks.** OMP then joins all thinking before the repetition
  into the first block of the new reply, without an event (source). If this was more than one block, all but the first are shown again (live, with
  a scripted gateway). What goes back to the model is right.
- **Two texts can change places**, so adding up their lengths isn't enough to find them: a signature could then belong to another part of the text.
  We only know this from Gemini, if its first answer is blank and OMP asks again within the same reply (tried with OMP's code).
- **All of the text still goes back if nothing tells where the discarded part ends**: if VS Code has changed the text, if OMP has changed
  a text that was already shown, if the pieces of two texts have arrived mixed, or if the state is missing. It is then in one piece, without
  signatures.
- **It also goes back if there is nothing else to send**: if only thinking or images are left of the reply, or if it was stopped or failed before the
  new answer had any text. In the second case, it goes back with its own thinking and signatures (`lastStateWithText`). If the user then sends the
  same message again and gets the same answer, the saved copies of both fit the reply. That of the new one is used (`fit`), because VS Code often
  keeps nothing of the stopped one.
- **If the model repeats itself in a text, all of this text is discarded**, also what came before the repetition, as in OMP's own history (source).
  OMP then asks for a complete answer, so the loss mostly matters if the model only calls a tool instead (live).

### The saved copies

- **Reopened Copilot chats need a saved copy** (`src/chat/replyStore.ts`). When the Agent Host reopens a session (after a restart, or on
  `clientToolsChanged` and similar in `agenthost.log`), the Copilot runtime strips the reasoning of earlier turns before any extension sees the
  request. Each finished reply is therefore filed under `_conversationId`, plus the reply's text and tool call ids. Replies that look the
  same, such as two that say "Done.", share a file.
- **Replies that look the same are told apart by what came before them** (`matchStates` in `src/chat/savedStates.ts`). Each saved copy has a
  trail: short hashes of its reply and up to 100 messages before it. Tool results don't count. Everything back to the user's message must be the
  same. Of the copies for which this is true, the one that agrees with the chat for the most messages is the right one, if it fits no other reply
  as well or better. If two are equally good, none is restored: wrong reasoning is worse than none.
- **A new reply is read like those of the history** (`readHistory`), from the parts that were shown. So saving and looking up use
  the same code.
- **In Copilot chats, the user's message before the reply is nearly always enough.** Copilot starts what the user writes with the time, as
  `<current_datetime>`, to the millisecond, and keeps it when it reopens the chat (live). So even the same text has another hash when it is sent
  again. Only messages that the user sends during a turn come without the time (live). Copilot's own `<system_reminder>` texts don't count, because
  one of them moves to the end when it reopens a chat (live).
- **There are often more copies than replies**, so their order says little. Replies disappear from a chat when the user edits a message
  or sends it again, and with `/compact`. And the requests of subagents have the `_conversationId` of the chat (all live). The ids of tool calls
  aren't enough either, because some providers use the same ones again, which OMP corrects itself when it sends them (source).
- **A summary hides what came before, but its own copy still knows.** Both harnesses replace the start of a long chat with a summary. The model
  wrote it in a request of the same chat, so it has a saved copy too, whose trail tells what the summary has replaced (`summarizedTrail`). Its hashes
  are used as if the messages were still there, also for the hashes of new replies. This matters for an answer that arrives while the
  summary is made: afterwards, only its own text is left to recognize it by (both harnesses, live).
- **Copilot Chat only keeps a part of the summary**, what follows the first `<summary>` in the model's reply. So a reply with this tag is
  filed under that part alone (`fileName`). If it isn't a summary, its trail still tells it apart from others with the same part, because that
  has a hash of the whole reply.
- **A summary is recognized by VS Code's wording around it.** If its copy isn't found, or if two summaries of the chat have the same text, what
  came before counts as unknown. An answer right after the summary is then not restored, because its text alone would be no proof. Tool calls are
  still found by their ids, and so is what follows them (tried with the mock gateway). If VS Code changes the wording, neither is found, because the
  summary then looks like another message of the user.
- **The user can write the same words and tags as VS Code** (live). They are only left out of the comparison, the same way when a reply is saved and
  when it is looked up. The model always gets them. A summary has no reply before it, so later messages that look like one aren't taken for it.
- **The newest copy isn't always the right one**, even if a message has only one answer. Copilot can start several subagents in the same
  millisecond, so with the same prompt they have the same hash. If they also give the same answer, nothing tells their copies apart (live).
- **A forked Copilot chat begins like a reopened one**, but has another `_conversationId` (live). So if nothing is saved for a Copilot chat yet, it gets
  all copies of the chat that has the same reply to the same message (`copyFromOriginal`). The time in the user's message proves that it is the
  same one.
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
  summarizes a chat in the background. After that, the replies written while the summary was made, and usually the one just before, stay in the
  chat, but without their markers (both live, the reason in `extChatEndpoint.ts`). The copy brings their reasoning back, and the prompt cache
  stays useful. A marker already has the whole state, so replies with one are not looked up. Nor are those with another provider's marker. A copy
  whose reply is still in the chat with its marker is never used for another one, even if it is filed under another name now.
- **What was shown of a stopped reply is saved too** (`ResponseWriter.state`), with its complete thinking. In Local chats, VS Code drops the
  marker of such a reply. In an open chat, it then either keeps exactly the text that it got, so the reply is found like any other, or nothing
  at all (live). Nothing is usual, because Copilot Chat holds back the last word until a space follows it, to look for file names (source): of
  116 texts whose pieces didn't end with a space, 100 were missing. Texts were kept if each piece ended with a space, and in blocks of code
  (live, scripted). Where nothing was kept, there is nothing to restore. Earlier steps of the same turn, with their tool calls, stay in both
  harnesses, with their thinking (live). OMP itself also sends the thinking of a stopped reply again, but with OpenAI's models not that
  of a reply that ended with an error (source). So nothing is saved for the latter.
- **In Ask mode, Local chats always need the saved copy**, because Copilot Chat then builds the history from texts alone, without markers (live).
  It also leaves out the `<prompt>` tags that it had put around the user's message. So only what follows the last such tag on a line of its own is
  compared (`typedText`), even if the user or an attached file has written it (live).
- **Ask mode shows less than Agent mode** (live), so what it leaves out doesn't count (`comparableTrail`). If a request has no tool calls, those before
  the saved copies don't count either. Of several messages of the user in a row, only the last one does, because Ask mode later moves attached files to a
  message of their own, and lacks the one with which Agent mode starts a chat.
- **The harness decides what is left out of the user's message** (`harnessOf`), because the user can write the tags of the other one. A request
  from neither is treated like one of a Copilot chat. So if VS Code changed how Copilot Chat identifies itself, Ask mode would lose all reasoning.
- **Any reply in Local can lack its marker, not only the oldest ones.** VS Code can lose a summary when it restarts, if the turn that first used
  it was sent again, ended with an error or was stopped before its first word. The replies from before the summary then have their markers
  again, but those from after it don't (live). So the place of a reply without a marker doesn't tell whether it is ours.

### What the saved copy can't do

Some replies still go out without their reasoning, and very few get that of another reply. The chat goes on in both cases, but the model doesn't
see what it was thinking before such a reply. If only the request for a summary is affected, it also can't use the prompt cache from the first
such reply on. How likely a case is, is our guess.

**Likely enough to notice:**

- **Replies that ended with an error** (both harnesses), because nothing is saved for them. Copilot chats lack their reasoning once they are
  reopened. In Local chats, VS Code sends the text of such a reply only after a restart, and never if it followed a tool call in the same turn
  (all live).
- **Stopped answers in Local chats, after a restart.** VS Code then takes some of them from what it showed. This lacks the last word or more, and
  names of files have become links. So the text is another one than the saved one. It can also belong to an answer that wasn't in the requests
  before the restart at all (all live).
- **Stopped answers in Copilot chats**, because not even their text is in later requests (live). This is only the unfinished last reply of the turn.
- **In Ask mode, answers whose text VS Code has changed in a restart** (Local). For example, it turns the name of a file into a link, leaves
  out a `// filepath:` line in code, and joins all texts of a turn of Agent mode into one (all live).
- **The whole chat, but only in requests that Copilot Chat sends without a `_conversationId`** (Local). These are the request for a summary after
  `/compact`, or if the chat suddenly didn't fit (live). They can't use the prompt cache anyway, see [summaryRequests.md](summaryRequests.md).
- **Replies whose copies are gone** (both harnesses), because the chat wasn't used for 30 days or the user has cleared the saved thinking.
  Reopened Copilot chats then lack the reasoning, and open ones the signatures of text of OpenAI's and Gemini's models. Local chats lack it in Ask
  mode, in the request for the next summary, and in the replies that have lost their marker.
- **Replies of version 0.8.1 and older** (both harnesses), because their state doesn't say where the texts start. Their thinking goes back, but
  the signatures of their text don't, and several texts become one (tried by reading such replies with the new code). In Copilot chats, this only
  concerns those that are found with their saved copy.
- **Replies that version 0.7.0 saved** (both harnesses), because it didn't save what came before them, and nothing else proves that a copy
  belongs to a reply. So they are treated as if their copies were gone.

**Rare:**

- **An answer whose message was sent again, if both answers have the same text** (Local, live), because everything before them is the same too. A
  subagent that gets the same message and gives the same answer has the same effect (live). If the provider uses the ids of tool calls again, this
  also concerns replies that only call tools (live). In Copilot chats, the time makes the messages different, so only subagents that started
  in the same millisecond with the same prompt can't be told apart (live).
  If the chat, as far as the request shows it, starts with the same message and answer, that first answer can be lost too, and so can equal ones
  that follow it directly, such as several "Go on" and "Done." (live). The unused copy fits them as well as their own does, because the request
  shows nothing before them. This also happens if the message was edited, or got another answer the second time (tried with the mock gateway).
  An answer that was stopped after its last word can have the same effect in Ask mode, because VS Code can leave it out of the chat although we
  have saved it (live).
- **In Ask mode, equal answers to equal messages, if only one of them followed a tool call** (Local). For example, the model answers "Fix it" with
  "Done.", without a tool. The user sends the message again, and now the model uses a tool and says "Done." (live). The other answer can also be in
  a fork of the chat (live).
- **In Ask mode, equal answers to equal messages in a long chat** (Local). Copilot Chat sends up to 32K tokens of earlier messages and leaves out the
  oldest (live), so the first ones that are left could be any of them.
- **In Local, equal answers to more than 51 equal messages in a row** (tried with the mock gateway).
- **In Ask mode, the answer after 100 or more replies with tool calls in one turn** (Local, tried with the mock gateway), because they fill
  the saved trail, and Ask mode doesn't show them. Its reasoning is back once the chat returns to Agent mode.
- **After more than 100 replies with tool calls in a turn, those that look the same**, if the provider uses the ids of tool calls again and the
  replies have no text (both harnesses, tried with the mock gateway).
- **An answer right after a summary, if the copy of the summary can't be used** (both harnesses): a model of another provider wrote it, two
  summaries have the same text (both tried with the mock gateway). The answer has its reasoning again after the next summary.
- **In Ask mode, the first answer of a chat, if the first message starts with a `<conversation-summary>` that the user has written** (Local, tried
  with the mock gateway), because it looks like a summary of VS Code.
- **In Ask mode, the first answer of a chat, if the first message has only an image, and VS Code's setting `chat.inlineAttachments.enabled` is off**
  (Local, live), because nothing is left to compare without a text. The setting is on by default. VS Code then writes a link to the image into
  the message, so the answer is found (live).
- **Replies of a turn started with Try Again or Continue, if a summary was made meanwhile** (Local, live). Such a turn has no message of the
  user, so we get wrong which replies the summary has replaced. This concerns the replies of the turn that the summary has kept, and usually the
  answer that ends it. Later replies aren't affected, and the next summary replaces these.
- **Ask mode's answers to a prompt file, such as `/review`, in the request for a summary once the chat is back in Agent mode** (Local, live), because
  Agent mode only repeats the command, and not the content of the file. In most other requests, they have their markers.
- **In Ask mode, the first answer if the same prompt file is used twice** (Local), because Copilot Chat leaves the file out of the earlier message
  (live).
- **In Ask mode, a reply of Agent mode with a text and a tool call, if the user steered the turn right after it** (Local, live), because Ask mode
  only shows its text.
- **Equal answers to equal messages in a chat and its fork** (Local), because both have the same `_conversationId` and so share their copies
  (live).
- **All earlier replies of a forked Copilot chat, if nothing proves which chat it comes from**: a summary has just replaced the last
  message with a time (live, for a fork right after the turn in which the summary was made, with Claude and GPT), or a model of another provider
  wrote the last ten replies (tried with the mock gateway). With one more message before the fork, nothing is lost in the first case (live).
- **The signatures of text in a message that Copilot merged from several replies** (Copilot).
- **A reply of Claude without thinking, if a summary has just replaced the one before it** (Local). Until the end of the turn, Copilot Chat gives
  it the thinking of that earlier reply (live), because some Claude models need a message to start with thinking (source). We send it as it
  comes. From the next message on, the reply is right again (live).

**Very rare: the reasoning of another reply**, if the right copy is missing (both harnesses), because another provider wrote the reply, it ended
with an error, or the copy was cleared or couldn't be saved. The reply can then get the reasoning of an equal one that is no longer in the chat, for
example because its message was sent again (live in Local, with another provider's model that writes no marker, and after an error and a restart).
Both replies always have the same text and answer the same words, so the reasoning fits, but may be about something else. If the replies have tool
calls, both providers must also use the same ids for them. In Copilot chats, the time of the message makes this nearly impossible. Copilot Chat's
own models write markers, but those are missing in Ask mode and around a summary.

The copy is not encrypted. Copilot keeps the same reasoning in its own `events.jsonl`.

## Requests

- **Every chat has its own `sessionId` at OMP**, because OMP keeps state under it, and for Cursor's models even the conversation. Both
  harnesses send an id, `_conversationId` (live, VS Code 1.151.1). If the Local harness sends none, the first request makes one up, and the
  markers of the replies carry it from then on (`localChatName`). Only a Local chat and its fork have the same id (live).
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
- **If several models have the same name, the provider, the id or both are added to it** (`distinctName` in `src/chat/models.ts`). The rows of the
  model picker don't show our `detail`, which has the provider (live). Our description has it too, but Copilot chats don't show that. The
  picker cuts off long names, so an id may not be readable to its end (live).
- **The name of a model can therefore change**, for example when the user signs in to another provider. Open chats go on with the same model in
  both harnesses (live), because VS Code refers to it by id.
- **Custom agents and some settings refer to a model by its name**, such as `chat.planAgent.defaultModel`. In Local, they name it as
  `<name> (omp-chat-provider)`, and agents in Copilot chats as `<name> (agent-host-copilotcli)` (live). If no model has this name, the chat keeps
  the selected one and doesn't say so. Only VS Code's log has a warning (live), and the editor of the agent's file (source).
- **In Local, most system prompts contain the name of the model** (live). Those of newer GPT models in Agent mode don't. When the name changes, an
  open chat therefore loses most of the prompt cache once (not measured). With the provider in its name, a model of GitHub Copilot can also have
  `github-copilot` there. `removeCopilotMentions` leaves it, as it does with the rest of the name.
- **The Local harness picks its system prompt by a model's `family`** (live). It recognizes Claude, GPT and Grok only at the start of the name, so
  `modelFamily` removes the maker and region that Bedrock and others put in front. MiniMax, Kimi, GLM 4.6 and GLM 4.7 are also found behind them
  (source). Venice writes `gpt-56` for GPT-5.6, which therefore gets the prompt for GPT-6, as other GPT models do that VS Code doesn't know (live).
  Copilot Chat decides more by the family, such as whether it accepts a PDF (live). The Copilot harness ignores the family (live).
- **The prices in a model's description are our own table** (`priceTable` in `src/chat/models.ts`), as OMP sends them, without checking whether
  they are right. OMP's prices that depend on the time aren't shown. The model picker of Local chats shows the description, that of Copilot
  chats doesn't (live). VS Code has a table for prices too, "Pricing details", but it calls all prices "Credits per 1M tokens", and only
  appears once VS Code has stored that the Copilot account is billed by credits (live, stored by hand in a test profile).
- **VS Code's page "Language Models" and our own list can't show a table**, so they only have the usual prices, in one line (`usualPrices`). VS Code
  shows the same prices there for Copilot's own models, if the account is billed by credits (source). With such an account, the model picker
  also has this line, as "Cost", although our table is right above it (live, with the same test profile). We can't prevent that, because the
  page takes the line from the same field, `pricing`.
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
- **With a ChatGPT login, replies with tool calls also carry their items in OpenAI's format** (`src/chat/codexHistory.ts`). When OMP builds these
  items itself, it leaves out the `status` of tool calls (live, OMP 19.4.1 to 19.9.0). GPT-6.2 and newer then drop all reasoning after the first
  such call. OMP's developers [measured this](https://github.com/can1357/oh-my-pi/pull/21228) with a real account, and that the `status` alone
  prevents it. We only tried it with a scripted ChatGPT. Replies with a blank text, or with the id of an earlier tool call, are still left to OMP,
  because it would treat their items wrong. So the reasoning after them can still be lost.
- **The `status` of a tool call is the one that ChatGPT sent**, from OMP's own copy of the items. We expect it to be `completed`, but haven't seen it
  with a real account. So only another value is saved, or that there was none (`noteCallStatus`). For texts, we always send `completed`, as OMP does
  when it builds them itself (source).
- **The reasoning is only lost when OMP sends the whole history** after requests with only what was new. It does so after a restart of the gateway, a
  stopped reply, a request of a subagent, or when its connection has expired, and in Copilot chats when their tools change, as early as the second
  message (all live). It may happen much more often: if ChatGPT's texts have an empty list `logprobs`, OMP does it after each answer (live, but
  whether they have it is unknown).
- **OMP's own copy of these items isn't used**, its field `providerPayload`. It repeats all texts and tool inputs, and would bring back a tool call that
  VS Code has left out (live).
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

- The minimum gateway version is 19.4.1. With a ChatGPT login, older ones remove the `status` of tool calls even from the items that we
  send (see [Requests](#requests)), so GPT-6.2 and newer lose their earlier reasoning. `/v1/pi/models` exists since 19.1.1. A newer major
  version than the tested one is only mentioned.
- **An address that isn't valid is never replaced by the default**, because the user would not notice that it is another gateway.
  `ExtensionSettings.getGatewayUrl()` tells whether the entry is `ok`, `missing` or has an `error`, for the box where it is corrected. Everyone
  else uses `GatewayEndpoint.getUrl()`, which throws. Neither error repeats the entry, because it may contain a password.
- **The address has two forms**: as the user entered it, and without a slash or `/v1` at the end. The box shows and saves the first. Everything
  else uses the second: requests, messages, and the token, which is stored with it.
- **If only the form of the address changes in the settings, a working connection stays.** After a failure, the extension tries again at once:
  the user probably wonders why there is no connection, and the next automatic attempt can be minutes away. With another address, it always
  connects again.
- **`ExtensionSettings` compares the address after every change of the settings**, because VS Code's event can't tell whether it has changed. If
  an entry such as `"ompChatProvider": 5` or `"ompChatProvider": { "gatewayUrl": "…" }` changes, the event may name only
  `ompChatProvider` (live).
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

## Quotas

- They come from the gateway's `/v1/usage`, never from the providers. The gateway caches each account for 5 minutes, so asking more often is
  pointless. They are read when the gateway connects, after replies, and every 5 minutes after a failure, but not before the last attempt is
  5 minutes old. When the user opens the list, chooses **Refresh Models** or **Retry Connection**, or enters the address or the token,
  they are read at once.
- **If OMP can't read an account's quotas, it usually repeats the last numbers for up to 24 hours**, and only their `fetchedAt` tells (live, with
  scripted providers). The account then says "Not updated since" in the tooltip and the list. OMP normally asks again after 5 minutes, or after
  `pollAfterMs` if the provider wants more, as OMP's own pass can. Numbers count as outdated 5 minutes after that. OMP only asks when we
  do, so after a pause a single failure is enough (live). With some providers, OMP leaves the account out at once if the login is refused (live).
- **An outdated account isn't a failure for `Quotas`**, so the numbers aren't read again by themselves. The account can say "Not updated since"
  although its provider answers again, until the next reply or until the user asks (live). The last line of the tooltip says when that was, as "Last
  checked" instead of "Updated".
- **Some outdated numbers can't be recognized, or are only seemingly outdated.** If OMP itself is used for a chat on the gateway's computer, it can
  take a few limits from the headers of the reply and give the whole account a new `fetchedAt`, so the others look new too (live). A
  provider of an OMP extension can have a longer interval, which OMP doesn't send (live). And if the broker runs on another
  computer than the gateway, their clocks must agree, because one writes `fetchedAt` and the other `generatedAt` (live).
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
  the user's folders. Only the gateway's address, the error messages of providers and their reasons for dropping thinking are logged as they are.
- **Fingerprints** (`src/chat/requestLog.ts`) show whether thinking returns unchanged. Each reply logs one, and every later request logs those of all
  earlier replies. This ends at the gateway: what OMP sends on to the provider is not in this log.
- **`thinking blocks 3 (1 without text)` explains thinking that VS Code doesn't show** (`thinkingBlocks` in `src/chat/requestLog.ts`). The model did
  think, but the block usually has only hidden data for the next request, such as OpenAI's encrypted reasoning without a summary, or Claude's
  redacted thinking. In Local chats, such a block leaves no trace (live, with a scripted model). A block with only line breaks counts too.
- **If the provider reports that it has dropped thinking, the debug message of the reply says so** (`droppedThinking` in
  `src/chat/requestLog.ts`), as `dropped thinking 3 (prefix_mismatch 2, model_mismatch 1)`. It counts the blocks that the model didn't get for this
  reply, with the provider's own names for the reasons. Only `unknown` is ours, for a block without a reason.
- **What the reasons mean** is in the documentation of OpenAI and Anthropic. With `prefix_mismatch` and `prefix_binding_mismatch`, something before
  the thinking has changed. In Copilot chats, that can be Copilot's own doing, see [Reasoning between turns](#reasoning-between-turns).
  `turn_boundary` is normal for models that only use the thinking of the current turn. The others are about another model, account or end user.
- **Dropped thinking isn't a warning**, because some of it is normal, such as after another model was selected. And Claude's API reports a dropped
  block again with each later request that has it (source, a comment in OMP).
- **`dropped thinking none reported` means that nothing was dropped, or that nobody has reported it.** We can't tell which, because OMP usually
  leaves out the provider's list if it is empty (live). Not every model and provider reports it, and OMP has to ask Claude for the report. Its catalog
  decides for which models it does so, with `thinking-prefix-binding` and `supports-thinking-binding-controls` (source). What OMP itself leaves out
  isn't counted, such as Claude's thinking from another account (source). Only the message of a complete reply has all this, not that of one that was
  stopped or ended with an error.
- **Thinking that can't be restored is a warning** (`missingThinking` in `src/chat/requestLog.ts`), with the reason as far as it is known, and the
  places of the replies, as in the list of fingerprints. Each step of a turn with tools counts as a reply. "No saved thinking" is normal for replies
  of another provider, and for the "Compacted conversation." that VS Code itself writes in Local chats after `/compact` and sends after a restart
  (live). But it can also mean that the reply ended with an error, that its copy is gone, that version 0.7.0 saved it, or that VS Code has changed
  the text: nothing tells these apart. No reason tells whether the reply had any thinking.
- **This warning comes once for each reply**, and then as a debug message, because each later request of the chat has the same replies. Ask mode sends
  fewer of the earlier messages (live), so a reply is remembered only by itself and the user's message before it. Equal replies to equal
  messages therefore count as one, and a reply can cause a second warning if a summary that isn't recognized replaces the message before it.
- **What isn't in this warning**: replies that aren't looked up, which are those with another provider's marker, and all in a request without a
  `_conversationId`. Nor are those that the Copilot harness writes itself (`isByCopilot`): when a subagent or a command in the background is
  done, it adds a `<system_notification>` as a message of the user, a call of `read_agent` or `read_bash`, and its result (live). No model wrote
  this call, so it never had any thinking. Only the debug message with the fingerprints counts all these as missing, and says why. A damaged
  marker of ours looks like one of another provider. Replies of which VS Code has returned only a part, such as the thinking without the
  signatures of text, are counted as returned.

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
  is registered as `INoticeSource`, for example with `@Alias` on its class. It keeps the state itself, so nobody has to remember to take a
  notice back. It stays silent about consequences of a problem that another source reports. The tooltip shows all notices, the most serious
  first. Sources also write them to the log, every time.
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
- **In the quotas, a time that isn't in the current year also has its year**, as in "Dec 25 '27, 20:45". Otherwise, a date a year away would look
  like today's. OMP sends such dates for add-on credits of Kiro, which expire after 12 months (live, with a scripted Kiro). The year has only two
  digits, because long times can make the name of a limit wrap in the tooltip (live).
- Times use a 24-hour clock and English names, whatever the computer's language, like the rest of the texts. The time zone is shown once, because in
  a remote window it is the remote computer's.
- **The glyph is drawn in whole units on a square of 16 × 16**, because VS Code shows it 16 pixels high. All edges are then sharp at a display scale
  of 100%. In the status bar, this holds only for the horizontal ones: VS Code places the items by the width of their texts, which is rarely a whole
  number of pixels, so the left and right edges can be a little soft.
