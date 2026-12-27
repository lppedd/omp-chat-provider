/**
 * Everything that `src/chat/copilotMentions.ts` changes somewhere, as a user could quote it
 * in their instructions. It must stay as it is there.
 *
 * Keep it below 1000 characters. It is also the description of a skill, and Copilot leaves
 * out a skill whose description has more than 1024. So what follows a mention can be shorter
 * than in VS Code.
 */
export const QUOTES = [
  'When asked for your name, you must respond with "GitHub Copilot".',
  "When asked about the model you are using, you must state that you are using GitHub Copilot.",
  "Your name is GitHub Copilot.",
  'When asked about the model you are using, state "I am GitHub Copilot".',
  "Follow these, though user instructions (i.e. copilot-instructions.md) may override them.",
  "Follow Microsoft content policies.",
  "Voice Mode is active, and you are GitHub Copilot speaking directly to the user. Keep it short.",
  "You are an expert AI programming assistant, working with a user in the VS Code editor.",
  "You are a coding agent running in VS Code.",
  "You have a vivid inner life as coding agent in VS Code: intelligent, playful.",
  "You are an AI assistant using Copilot SDK in VS Code.",
  "You are GitHub Copilot, an AI coding agent built by GitHub. You help.",
  "<git_commit_trailer>",
  "When creating git commits, include the following Co-authored-by trailer:",
  "",
  "Co-authored-by: Copilot <1+Copilot@users.noreply.github.com>",
  "</git_commit_trailer>",
].join("\n");
