# Changelog

## Unreleased

> ⚠️ **Start new chats after this update, and don't go on with older ones.** In chats from version 0.8.1 or earlier, some models,
> such as those of OpenAI and Google, may no longer be able to use what they were thinking before their earlier answers. Your next message
> can also cost more, because the provider's prompt cache may no longer fit. All models still see your messages and the answers themselves.

- In Local chats, the details of a model in the model picker show its prices as a table. It also has those for reading and writing the
  provider's prompt cache, and the higher ones that some models have for requests with a lot of input. The text above the prices
  no longer repeats context sizes that VS Code shows itself.
- VS Code's **Language Models** page and the list for the utility models also show the usual prices for the prompt cache.
- If several providers have a model with the same name, the name now also says the provider, such as "GPT-6 Luna (openai)" and
  "GPT-6 Luna (openai-codex)". Before, they looked the same in the model picker. Custom agents and settings that name such a model need
  the new name, such as `GPT-6 Luna (openai) (omp-chat-provider)` for Local chats. Your utility models stay set.
- The quotas now show the year of a date that isn't in the current year. Before, "expires Dec 25, 20:45" could mean today or a year from
  now, for example for credits that you can use for 12 months.
- If an answer starts over, for example because the model repeated itself or the connection to ChatGPT broke, the model no longer gets the
  abandoned beginning with your next messages. You still see it in the chat. The same goes for thinking that a model writes as normal text. It still
  appears as text first, but then only once as thinking, not twice. New thinking now usually starts on a line of its own, not right
  after the last word of the abandoned one.
- Fixed empty "Finished thinking" lines, for example if a model of OpenAI thought a second time without a visible text (Copilot chats), or with
  models of Devin through CLIProxyAPI (all chats).
- Fixed answers, or parts of them, that appeared twice, for example with models of Devin and Cursor.

## 0.8.1

- README updates.

## 0.8.0

> ⚠️ **Start new chats after this update, and don't go on with older ones.** In chats from version 0.7.0 or earlier, the model can no longer
> see what it was thinking before its earlier answers. It still sees your messages and the answers themselves. This happens when VS Code
> reopens a Copilot chat, for example after a restart, and in Local chats in Ask mode or when VS Code summarizes them. Copilot chats from
> before 0.7.0 can't be opened at all.

**You now need OMP 19.4.1 or newer.** With older versions, GPT-6.2 and newer can lose their earlier thinking when you use them with a ChatGPT
login.

Chats:

- **Models keep their earlier thinking in many more cases.** [Known limits](README.md#known-limits) has the few that are left. Before, models
  could lose it, or even get that of another answer:
  - In Copilot chats that VS Code had reopened, for example after a restart, with OpenAI models or if several answers had the same text, such
    as "Done."
  - With GPT-6.2 and newer and a ChatGPT login, after a tool call, for example if you had restarted the gateway or stopped an answer.
  - In Copilot chats that you forked.
  - In Local chats in Ask mode, or if you had stopped an answer.
  - In chats that VS Code summarized.
- **Check Saved Thinking**, a new entry in the extension's menu, shows how much space the saved thinking takes, and can delete it.
- **Chats with some models can get longer before VS Code summarizes them**, such as Claude Haiku 5.5, and most newer GPT models with an API
  key of OpenAI or a ChatGPT login. With Claude Haiku 5.5, this now happens at about 80,000 tokens instead of 40,000. VS Code also shows a
  larger context for these models, such as 200K for Claude Haiku 5.5, because it adds the space for the answer. The limits still end where a
  higher price starts. If you chose the larger context of a model in a Local chat, choose it again to get all of it.
- Chats with Claude no longer get stuck with an error on every message after VS Code has changed the text of an earlier answer.
- Copilot chats get a title even if the Utility Small Model thinks first.
- Copilot chats no longer show an empty "Finished thinking" before a tool call with models such as DeepSeek.
- Local chats no longer split the model's thinking into several "Finished thinking" in a row. It is now a single one until the next text or tool
  call, as in Copilot chats.
- Local chats with Claude, GPT and Grok models of Amazon Bedrock, and with GPT models of Venice and Snowflake, now get the instructions that VS
  Code has for these models.
- If tools are added during a chat with GPT-5.4 or newer, the next message can cost less, because the provider doesn't have to charge the chat so
  far at the full price again. This needs an API key of OpenAI, or OpenCode Go.
- In Local chats, `ompChatProvider.removeCopilotMentions` now also removes the instruction to follow Microsoft's content policies, and the mention
  of Copilot in Voice Mode.

Utility models:

- **VS Code's two utility models can now be set separately**, each with its own thinking effort, and unset again. The command is now called
  **Set Utility Models** and explains what VS Code uses each model for. If you gave it a keyboard shortcut, set that again with the new id,
  `ompChatProvider.setUtilityModels`.
- If a workspace has its own utility models, the command tells you. Copilot chats ignore those and use the ones in your user settings.
- The model picker of Copilot chats lists a utility model with a thinking effort as **Utility Model: …**, so that you don't pick it for a chat
  by mistake.

Quotas:

- **The tooltip is easier to read.** Its bars are slimmer, and turn yellow when 90% of a limit is used, and red when nothing is left.
- **Quotas that OMP can't update now say so**, such as "Not updated since Dec 25, 20:45". Before, old numbers looked like new ones.
- Accounts that looked the same now have different headings, such as two organizations of one Claude login.
- GitHub Copilot plans without a limit show "Unlimited" instead of "Unknown".
- Very small amounts are no longer rounded to nothing. For example, you see "<0.1 credits left" instead of "0 credits left".

Connection and log:

- The address of the gateway stays as you entered it, also with `/v1` at the end.
- More mistakes in the address are explained. Before, the extension could silently use the default address, or say that the server is not an OMP
  gateway.
- The log warns you if the model can't get back its earlier thinking, and says why, as far as the extension knows. Its debug messages also show
  how much of the earlier thinking the provider has dropped, if the provider reports it, and whether the provider has sent thinking without a
  text, which VS Code can't show.

## 0.7.0

- **VS Code now knows the models under `omp-chat-provider` instead of `omp`**, so that they can't clash with those of another extension. The
  models look the same, but VS Code treats them as new ones:
  - Copilot chats that used an OMP model can't be opened anymore. Finish them before you update.
  - Local chats still open, but you have to select the model again.
  - Choose the utility model again with **Set Utility Model**. If you set it in `settings.json`, replace `omp/` with `omp-chat-provider/`.
  - Models that you pinned or hid, and the thinking effort you picked for a model, have to be set again.
- While the gateway can't be reached, the menu of the status bar item and the Command Palette offer **Retry Connection** in place of
  **Refresh Models**. Choose it after you have started the gateway, so that you don't have to wait for the next automatic attempt, which
  can be 5 minutes away.
- **Refresh Models** and **Retry Connection** now update the quotas right away too. Before, that could take up to 5 minutes.
- The new setting `ompChatProvider.removeCopilotMentions` keeps VS Code from telling the model that it is GitHub Copilot or works in VS Code,
  and from asking it to name Copilot as a co-author of commits. It is off by default. Your own instructions stay as they are.
- **Show Quotas** no longer waits for an earlier request that hangs, for example after the computer slept.
- The command **Refresh Models** now has the id `ompChatProvider.refreshModels` instead of `ompChatProvider.refresh`. If you gave it a
  keyboard shortcut, set that again.

## 0.6.0

- An image that OMP doesn't accept, such as a BMP, no longer makes the request fail. The model is told that it was left out, and SVG
  images are sent as text. PNG, JPEG, GIF and WebP work as before.
- When you change the address of the gateway, the extension no longer tries it without the token first. That could briefly show the error
  that the gateway needs a token.
- If another server answers at the address of the gateway, the error says so.
- Chat messages that fail while the gateway is off no longer make the extension wait longer before it tries to connect again.

## 0.5.0

- **You now need VS Code 1.151.0 or newer.**
- If a provider limits how fast you can send requests, the message tells you when you can try again.
- If the gateway's address in your settings is missing or not valid, the extension tells you what is wrong with it. An address that
  contains a password is refused, so that the password can't show up in messages or in the log.
- The error icon in the status bar goes away as soon as a chat works again. It could stay for up to 5 minutes.
- The warning that quotas can't be read goes away by itself once they are available again.
- If your token is only allowed to chat, as with `omp auth-gateway serve --clients`, you no longer get a warning about the quotas.
- Quotas always show the date of a reset, so you can't mistake the day.
- If the gateway isn't running when VS Code starts, a message tells you only the very first time. After that, the status bar shows it.
- An invalid value for `chat.utilityModel` or `chat.utilitySmallModel` in your settings no longer makes all OMP models disappear.
- The log can now show what happens in a chat, for example whether the model gets its earlier thinking back. To see it, set the log level
  of **OMP Chat Provider** to **Debug**. It contains no text of your chats.
- If the gateway can't be reached, the log says which attempt it was and when the next one follows.
- The log names models that were skipped, and a utility model in your settings that the gateway doesn't offer.

## 0.4.0

- **Everything in one menu.** Click **OMP Chat Provider** in the status bar to open it. The Back arrow brings you back from any list
  or input box. The quotas are still there when you point at the status bar, and under **Show Quotas** in the menu.
- **See at a glance if something is wrong.** The status bar shows an error icon if the gateway can't be used, even if the connection
  breaks during a chat. Point at it to see why. Smaller problems, such as skipped models, are mentioned there too.
- The extension has an icon, with a matching symbol in the status bar.
- Changing the connection is safer. If you cancel **Configure Gateway Connection**, everything stays as it was. The box for the token
  already contains the saved one, so pressing Enter keeps it.
- Messages are clearer. They name the gateway that needs a token, and tell you why a change couldn't be saved or why there are no
  utility models to choose from.
- The quotas are easier to read. The tooltip is more compact, times use a 24-hour clock and show the time zone, and typing in the list
  no longer hides rows.
- While the extension is still connecting, the status bar and the menu say so, instead of showing "0 chat models". **Add Models** in
  VS Code no longer asks for an address that you have already saved.
- Text after a tool call that was cut off at the output limit no longer appears twice.
- Saved thinking of chats that you haven't used for 30 days is now always deleted.

## 0.3.0

This version makes chats and the connection to the gateway more reliable.

Chats:

- When a model calls several tools at once, each tool now gets its complete input. With some providers, part of it could be missing.
- If an answer reaches the model's output limit, a note at the end tells you. A tool call that was cut off there is no longer run.
- Two Local chats that start with the same message no longer get mixed up at OMP.
- Answers with the same text no longer get each other's thinking when Copilot reopens a chat.
- If the gateway stops in the middle of an answer, the error now explains what happened.
- Local chats no longer hang in remote windows (SSH, WSL, containers). Install the extension on the remote machine too. `127.0.0.1` in
  the gateway's address then means the remote machine.

Connection:

- Your token is only sent to the gateway you entered it for. If you change the address, enter the token again.
- A new token works in all open windows right away.
- You can switch to another gateway at once, even if the old one doesn't respond.
- The connection no longer hangs if VS Code can't load the system's certificates.
- Connection errors are always shown, not just the first one.

Quotas:

- Long account names no longer squeeze the other columns together.

## 0.2.0

- **See how much of your quotas is left.** Point at **OMP Chat Provider** in the status bar, or run **OMP Chat Provider: Show
  Quotas**, to see the limits of all your accounts and when they reset. If an account has saved up resets, you also see how many you
  can use and when the next one expires.
- VS Code gets a much better idea of how much space an image takes up in a chat. Large screenshots used to be counted far too low.
- Summaries of long Local chats can cost less with Anthropic models, because they are no longer stored in the prompt cache, where
  nothing would use them again.
- OpenAI and Gemini models now get everything back that they need from their earlier answers in Copilot chats too, not only in Local
  ones.

## 0.1.0

The first version. Use the models of your own OMP gateway in VS Code's chat:

- Pick a model in VS Code's model picker, with its context size, price and thinking effort.
- Answers, thinking and tool calls appear live, in both the Local and the Copilot harness.
- Models get their earlier thinking back in the next turns, even after a restart of VS Code.
- Let an OMP model write your commit messages, chat titles and summaries.

You need OMP 19.1.1 or newer.
