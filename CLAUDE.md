# OMP Chat Provider

VS Code extension that offers oh-my-pi (OMP) models in chat through the user's own OMP auth gateway.

The rules and the background are in the documents for contributors:

@CONTRIBUTING.md
@docs/architecture.md

Read these when the task touches their subject:

- `docs/testing.md`: the tests, what they cover, and what to try by hand.
- `docs/knownGaps.md`: what is missing, and what is known about it. Read it before starting on one of the gaps.
- `docs/summaryRequests.md`: read it before changing how requests for a summary are treated.
- `docs/tokenCounts.md`: read it before changing which thinking the token estimate counts.
- `docs/updateOmp.md`: follow it to test with a newer OMP and to move the project to it. Never just replace the version number.
- `docs/updateVscode.md`: follow it to test with a newer VS Code and to move the project to it. Never just replace the version number.
- `docs/updateImageTokens.md`: follow it to update the image token formulas from OMP.
- `docs/updateCopilotMentions.md`: follow it to check a new VS Code for changed mentions of Copilot in its system prompts, and before
  changing `src/chat/copilotMentions.ts`.

When reporting, say what was run live and what was only read in source code.
