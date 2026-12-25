# Changelog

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
