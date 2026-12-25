# Changelog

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
