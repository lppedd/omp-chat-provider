# Changelog

## Unreleased

- **You now need OMP 19.4.1 or newer.** With older versions, GPT-6.2 and newer can lose their reasoning when you use them with a ChatGPT login.
- **VS Code's two utility models can now be set separately**, each with its own thinking effort. Before, both got the same model. The command
  is now called **Set Utility Models** instead of **Set Utility Model**. It explains what VS Code uses each model for, highlights the one
  that is set, and can also unset it. Its id is now `ompChatProvider.setUtilityModels`. If you gave it a keyboard shortcut, set that again.
- If a workspace has its own utility models, **Set Utility Models** now tells you so. Copilot chats ignore those and use the ones in your user
  settings, which now also works for a model with a thinking effort.
- In the model picker of Copilot chats, a utility model with a thinking effort is now called **Utility Model: …**, so that you don't pick it by
  mistake.
- **Check Saved Thinking**, in the menu of the status bar item and in the Command Palette, shows how much space the saved copy of the models'
  thinking takes, and can delete it. Your chats stay, but the model then lacks the deleted thinking in reopened Copilot chats, and in
  Local chats in Ask mode or when VS Code summarizes them.
- `ompChatProvider.removeCopilotMentions` now covers more of what VS Code tells the model in Local chats. It is no longer told to follow
  Microsoft's content policies, or that it is GitHub Copilot when you use Voice Mode. As examples of files with your instructions, it now
  reads "AGENTS.md, CLAUDE.md, or other harness-specific files".
- **Chats with some models can now get longer before VS Code summarizes them.** These are Claude Haiku 5.5, most newer GPT models with an
  API key of OpenAI, nearly all with a ChatGPT login, and a few others. A chat with Claude Haiku 5.5, for example, was summarized at about
  40,000 tokens, and now at about 80,000. The limits still end where a higher price starts. For these models, VS Code
  now shows a larger context than before, such as 200K for Claude Haiku 5.5, because it adds the space for the reply. If you chose the
  larger context of a model in a Local chat, choose it again to get all of it.
- If tools are added during a chat with GPT-5.4 or newer, the chat so far can stay in the prompt cache, so that it isn't charged at the full
  price again. This is only for models used with an API key of OpenAI, or with OpenCode Go, not for a ChatGPT login or another address of
  OpenAI's API. Copilot chats profit less often, because VS Code may change its instructions to the model at the same time.
- An address of the gateway that ends with `?` or `#` is refused with the reason. Before, the extension said that the server is not an OMP
  gateway.
- If the settings contain something like `"ompChatProvider": 5`, the extension now says that no address of the gateway is set, and notices
  when you correct it. Before, it silently used the default address.
- If you only write the address of the gateway in another way in `settings.json`, such as with `/v1` at the end, a working connection stays
  as it is.
- The address of the gateway is saved as you entered it, and its box shows it that way. Before, a `/v1` at the end was removed. It works with
  and without it.
- **Copilot chats with OpenAI models keep their reasoning when VS Code reopens them.** It does so after a restart, but also when the tools
  change during a chat.
- **Chats keep the reasoning of answers with the same text**, such as two that say "Done.", when VS Code reopens a Copilot chat, and in Local
  chats in Ask mode or when VS Code summarizes them. Before, the model could lose its thinking behind all of these answers, or get that of
  another one, if you had edited a message or sent it again, if the chat had been compacted, or if a subagent had given the same answer. In
  Local chats, the model can still lose the thinking behind an answer if you send its message again and get the same answer.
- **An answer that arrives while VS Code summarizes the chat keeps its reasoning.** Before, the model could lose its thinking behind this answer: in
  Local chats until the next summary, and in Copilot chats once VS Code had reopened them.
- **Local chats keep the model's thinking behind an answer that you stopped.** Before, the model saw such an answer without it. Thinking that
  wasn't complete yet when you stopped is still left out, and after a restart of VS Code, some of these answers lack theirs again.
- **Copilot chats that you fork keep the model's thinking.** Before, the model lost its thinking behind all answers from before the fork.
- **GPT-6.2 and newer no longer lose their earlier reasoning when you use them with a ChatGPT login.** They could lose it after a tool call, for
  example when you had restarted the gateway or stopped an answer.
- **A chat with Claude can go on after VS Code has changed the text of an earlier answer.** Before, every further message could fail with an error, if
  the model had been thinking again in the middle of that answer.
- **The log now says when the model can't get back its thinking behind earlier answers**, which answers these are, and why, as far as the
  extension knows. It is a warning, so you see it without debug messages.
- The thinking that version 0.7.0 saved is no longer used. So in chats that you began before this update, the model can't see its thinking
  behind older answers once VS Code reopens a Copilot chat, and in Local chats in Ask mode or when VS Code summarizes them. The chats go on,
  and new answers keep their thinking.
- **Local chats with Claude, GPT and Grok models of Amazon Bedrock, and with GPT models of Venice and Snowflake, now get VS Code's instructions
  for these models.** Before, VS Code didn't recognize them and used its general instructions.
- Premium requests or AI credits that a GitHub Copilot plan doesn't limit are shown as "Unlimited" instead of "Unknown".
- Very small amounts in the quotas no longer look like nothing. For example, 0.04 credits are shown as "<0.1 credits left" instead of
  "0 credits left".
- **Quotas of accounts that looked the same now have different headings**, in the tooltip and in the list. Two organizations of one Claude
  login show their names, two workspaces of one ChatGPT login the beginning of their ids, and two API keys of one provider are numbered.
- **The quotas in the tooltip are easier to read.** The bars are slimmer and more exact, and turn yellow when 90% of a limit is used, and
  red when nothing is left. There is some space between the accounts.
- **Quotas that OMP can't update now say so**, such as "Not updated since Dec 25, 20:45". OMP then repeats the last numbers of
  the account for up to 24 hours. Before, they looked like new ones.
- With many models that OMP reaches through an OpenAI-compatible API, such as DeepSeek, Copilot chats no longer show an empty "Finished
  thinking" before a tool call, and the saved copy of the thinking no longer contains the input of tool calls, such as the text of an edited
  file.
- **Copilot chats get a title even if the Utility Small Model thinks first.** Before, the thinking of many models, such as OpenAI's, could use
  up the 32 tokens that VS Code allows for a title, and your first message stayed the title.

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
