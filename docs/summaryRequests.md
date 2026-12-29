# Requests for a summary

How the extension treats Copilot's requests for a summary, and why. The facts were found with OMP 19.8.14 and VS Code 1.151.1
(with Copilot Chat 0.79.0). **(live)** was tried with the real programs and scripted model replies. **(source)** was only read in
the source code.

**The rule.** When a chat outgrows the context window, Copilot asks the model to summarize it ("compaction"). Such a
request holds almost the whole window. Send it with the model, the tools and the thinking effort that Copilot chose, always.
Only one kind gets a change: OMP is told not to store that request in the provider's prompt cache.

| Harness | When                                                                             | What the request looks like                               | Decision                                                        |
| ------- | -------------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------- |
| Local   | In the background, once the window is about 80% full                             | The chat unchanged, plus one message                      | Leave unchanged                                                 |
| Copilot | During a turn, at the start of the next one, or for `/compact`                   | The chat unchanged, plus one message                      | Leave unchanged, even if the cache may have expired             |
| Local   | The chat suddenly doesn't fit, and no background summary is ready; or `/compact` | Another system prompt, and no tools except for `/compact` | Same model, tools and effort, but send `cacheRetention: "none"` |

**Why the first two stay as they are.** Providers charge little for the part of a request that is the same as in a recent
one. The captured requests were identical to the chat request before them, up to the added message: same model, tools, system
prompt, history and effort, also with an effort chosen by the user (live). In the Local harness the summary even leaves at
the same moment as the next chat request. There, Copilot Chat leaves out our markers, so the thinking of earlier turns comes
from the saved copy. If the copy of a reply isn't found, the request differs from the chat from that reply on (live).
[architecture.md](architecture.md) says when that happens. Leaving out the tools would be expensive: they come first in the
prompt, so nothing after them could come from the cache. OMP doesn't repair that: without tools, its request shared no part
with the one before (live).

The input of a summary of 800,000 tokens costs this much at Anthropic's prices for Claude Opus 5.6 and Haiku 5.5 of
2026-12-23. This is calculated, not measured:

| Request                                         | Price |
| ----------------------------------------------- | ----- |
| Unchanged, chat still in the cache              | $0.17 |
| Without tools                                   | $4.00 |
| Haiku 5.5 instead                               | $0.50 |
| Unchanged, cache expired                        | $4.00 |
| Nothing in the cache, and nothing written to it | $3.20 |
| Haiku 5.5, nothing written to the cache         | $0.40 |

**Why the third gets `cacheRetention: "none"`.** It shares nothing with the chat, or only the tools for `/compact` (live). It
therefore always costs the full price, and Anthropic adds 25% for storing it, or 100% for the one hour that OMP uses with a
Claude subscription (source). Nothing reads that copy again. The gateway accepts the option, and OMP then sends no cache
markers to Anthropic (live). A client with limited rights may not set it, and OMP ignores it then (source).
These requests also lack all earlier thinking (live), because Copilot Chat sends them without the id by which we find the saved
thinking. That doesn't change what they cost.

**Why not a cheaper model.** It would only save money when nothing is in the cache, which is rare: the Local harness starts
early, so that the separate request is only a fallback, and an expired cache needs a break of minutes or more just before the
summary. In return, a weaker model would write the only memory that the rest of the chat has. The extension also can't know
whether a cache expired. Anthropic keeps it for 5 minutes or an hour, OpenAI for 30 minutes to 24 hours, and Gemini doesn't
say. Finally, OMP gives Haiku 5.5 a window of 100,000 tokens (live), although Anthropic allows 1M, so most of
these chats wouldn't fit.

**Why not a lower effort.** It only shortens the thinking, a few cents next to the input. For Claude Opus 5.6 and Sonnet 5.6,
OMP sends the change in a way that keeps the cache, but for Claude Opus 4.5 it changes the setting that clears the cache of the
conversation (live for what OMP sends, Anthropic's documentation for the effect). OpenAI also warns that a changed effort can
prevent reuse.

**How it works.** `src/chat/compaction.ts` recognizes the third kind by Copilot's wording, because nothing else marks it: the
system prompt must contain one sentence, and the last user message must start with another. Only the last message counts,
because old prompts stay in the history. If Copilot changes the wording, the request is sent like any other.
`npm run test:vscode` sends `/compact` in both harnesses and fails if the wording has changed. The automatic form of the third
kind, and the background summaries of the first, were tried by hand (live).

**What only a real account can show.** Real cache hits and real prices. The provider's reply says how many tokens came from the
cache. Do this once with a long chat: most of the summary's input should be cached in the first two kinds. If it isn't, or if
separate requests turn out to be common, decide again. For OpenAI and Gemini, only the documentation and OMP's source were
read. Their caches also need the same beginning, so the rule is the same.

Sources: [Anthropic](https://platform.claude.com/docs/en/build-with-claude/prompt-caching),
[OpenAI](https://developers.openai.com/api/docs/guides/prompt-caching) and
[Gemini](https://ai.google.dev/gemini-api/docs/caching).
