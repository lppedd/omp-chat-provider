# Token counts and thinking

Which thinking `estimateTokens` (`src/chat/tokens.ts`) counts, and why. The facts were found with OMP 19.8.14 and VS Code 1.151.1.
**(live)** was tried with the real programs, scripted model replies and scripted usage. **(source)** was only read in the source
code. For images, see [updateImageTokens.md](updateImageTokens.md).

**The rule.** Thinking that VS Code passes as a part of its own is counted. Thinking inside our `stateful_marker` is not.

| Chat    | Turn in progress                                                              | Finished turns                               |
| ------- | ----------------------------------------------------------------------------- | -------------------------------------------- |
| Local   | Replies with tool calls have the marker and a thinking part, which is counted | Only the marker is left, which isn't counted |
| Copilot | VS Code never asks for a count, not even in a chat that it compacts           | The same                                     |

A reply with about 3,000 tokens of thinking in a Local chat counted as 3,040 during its turn, and as 31 afterwards (live).

**What the count changes.** Only the breakdown in the context indicator of Local chats (source). It doesn't change when a chat is
compacted:

- Local chats were compacted at the same request with thinking counted, without it, and with the marker counted as text (live).
- Counting every message 1,000 times too high didn't make VS Code compact a chat either (live).
- What matters there is the usage that the last reply reported, and the estimate of plain text, which VS Code asks for separately.
  Counting plain text 20 times too high did make it compact the chat (live).

**Why thinking parts are counted.** During a turn, the model gets its thinking back while it works, so the thinking takes up space.

**Why the marker isn't.** We send the thinking of finished turns too, but whether it takes up space depends on the model. According to
their documentation, newer Claude models count it, older ones drop it, and OpenAI's API ignores it. Any single rule would be wrong for
some models. For newer Claude models, the breakdown therefore shows too little.

**Why not the same rule for both.** Counting the marker would mean unpacking it, and would be too high for models that drop old
thinking. Counting neither would be simpler, but too low for every model during a turn. Decide again if VS Code starts to use the
count of messages for more than the breakdown.

**What other extensions do.** This is a sample found through web searches in December 2026, not a complete list. The code that counts
was run on the same messages, outside VS Code and with a simple stand-in for some tokenizers.

| Extension                                                                                     | Thinking parts                                       | Marker                  |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ----------------------- |
| [DeepSeek V4 for Copilot](https://github.com/vizards/deepseek-v4-for-copilot) 0.10.0          | Counted                                              | Not counted             |
| [OAIProxy](https://github.com/lqdflying/OAIProxy) 0.1.64                                      | Counted if the model is set to get its thinking back | Not counted             |
| [OAI Compatible Copilot](https://github.com/JohnnyZ93/oai-compatible-copilot) 0.4.2           | Counted                                              | At most 200 tokens      |
| [Better Copilot Chat](https://github.com/OEvortex/better-copilot-chat) 0.6.0                  | Counted                                              | It has none             |
| [Unify Chat Provider](https://github.com/smallmain/vscode-unify-chat-provider) 8.15.0         | Not by default, but counted by its other tokenizers  | Not counted             |
| [Z.AI Copilot Chat](https://github.com/ltmoerdani/zai-copilot-chat) 0.8.0                     | Not counted                                          | It has none             |
| Copilot Chat 0.79.0, for its own models                                                       | Not counted                                          | Not counted             |
| [Universal Chat Provider](https://github.com/maxdewald/vscode-universal-chat-provider) 1.20.0 | Not counted                                          | Counted as encoded text |

VS Code's guide for model providers doesn't mention thinking.

Sources: [Anthropic](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/context-and-caching),
[OpenAI](https://developers.openai.com/cookbook/examples/responses_api/reasoning_items) and
[VS Code](https://code.visualstudio.com/api/extension-guides/ai/language-model-chat-provider).
