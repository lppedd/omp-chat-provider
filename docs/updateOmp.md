# Move to a newer OMP

The tests, the copied code and the findings in these documents belong to one version of oh-my-pi (OMP). This guide is for an AI
assistant or a person who moves them to a newer one, and finds out whether the extension still works with it.

**Tested with OMP version: 19.8.14**

Users update OMP whenever they like, so this isn't needed for every release. It is worth doing before a release of the extension, when
OMP gets a new major version, or when someone reports a problem with a newer OMP.

## The three rules

1. **Never replace the old version number everywhere.** It means different things in different places, see
   [step 5](#5-change-the-version-numbers). A finding only gets the new number once it has been checked again.
2. **Keep older gateways working.** The extension supports every OMP since `MIN_GATEWAY_VERSION` (`src/gateway/protocol.ts`). A new
   field may be used, but never required. The live tests can't check this by themselves, see the end of
   [step 4](#4-change-the-code-if-necessary).
3. **Never change a test only to make it pass.** First find out what changed in OMP and what it means for users.

## 1. Get both versions

You need Node.js 22.18 or newer. Run `npm ci` in the project first.

```sh
OLD=... # the version at the top of this file
NEW=... # the newest one: npm view @oh-my-pi/pi-coding-agent version

mkdir -p /tmp/omp && cd /tmp/omp

for version in $OLD $NEW; do
  curl -fL -o omp-$version https://github.com/can1357/oh-my-pi/releases/download/v$version/omp-linux-x64
  chmod +x omp-$version
done

git init source && cd source
git remote add origin https://github.com/can1357/oh-my-pi
git fetch --depth 1 origin tag v$OLD tag v$NEW --no-tags
```

This is for Linux on x64. The live tests have not been run on other systems. Fetching only the two tags is much faster than a clone.

The tests also need the oldest VS Code that `engines` in `package.json` allows, and the newest one. The `.deb` files are in
https://packages.microsoft.com/repos/code/pool/main/c/code/. They don't have to be installed: `dpkg-deb -x code.deb <folder>` unpacks one,
and its executable is then `<folder>/usr/share/code/code`. To move the project to a newer VS Code, follow
[updateVscode.md](updateVscode.md), but not at the same time.

## 2. Read what changed in OMP

The tests only cover what they were written for, so read the changes too, even if every test passes. First the changelogs:

```sh
git diff v$OLD v$NEW -- packages/ai/CHANGELOG.md packages/catalog/CHANGELOG.md packages/coding-agent/CHANGELOG.md
```

Then the code that the extension depends on. Most of these files don't change between two releases:

```sh
git diff --stat v$OLD v$NEW -- packages/ai/src packages/catalog/src \
  packages/coding-agent/src/cli packages/coding-agent/src/commands
```

| In OMP                                                                                                      | Here                                             | Look for                                                                             |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `packages/ai/src/auth-gateway/server.ts`                                                                    | `src/gateway/client.ts`                          | Routes, their answers and errors, above all 401 and 403                              |
| `packages/ai/src/providers/pi-native-server.ts`                                                             | `src/gateway/client.ts`, `events.ts`             | The form of a chat request and of the streamed events                                |
| `packages/ai/src/auth-gateway/caller-options.ts`                                                            | `src/chat/request.ts`                            | Whether `sessionId`, `reasoning`, `cacheRetention` and the others are still accepted |
| `packages/ai/src/types.ts`                                                                                  | `src/gateway/protocol.ts`, `src/chat/convert.ts` | Messages, blocks and events. A new kind of block must survive the way back           |
| `AssistantMessage` in `packages/ai/src/types.ts`                                                            | `TURN_FIELDS` in `src/chat/replay.ts`            | New fields that OMP reads from earlier replies. They must go back to it              |
| `packages/catalog/src/types.ts` (`Model`), `packages/catalog/src/discovery/pi-native.ts`                    | `parseModel` in `src/gateway/client.ts`          | Fields of a model that are new, renamed or gone                                      |
| `packages/ai/src/usage.ts`                                                                                  | `src/gateway/usage.ts`                           | The form of quotas and saved resets                                                  |
| `packages/ai/src/utils/retry-after.ts`                                                                      | `src/gateway/errors.ts`                          | How a wait is appended to an error message                                           |
| `packages/coding-agent/src/cli/auth-gateway-cli.ts`, `auth-broker-cli.ts`, and `../commands`                | `README.md`, `test/live/stack.ts`                | Commands, options and environment variables                                          |
| `KIMI_CODE_BASE_URL`, `STENCIL_CLOUD_URL` and `ANTHROPIC_BASE_URL`: find them with `git grep` in `packages` | `test/live/stack.ts`                             | Whether the scripted providers can still take the place of the real ones             |
| `packages/catalog/src/compat/`                                                                              | `src/imageTokens/`                               | See [updateImageTokens.md](updateImageTokens.md)                                     |

If a file is gone, search for a name from it with `git grep <name> v$NEW`, and correct this table.

## 3. Run the tests

Change nothing in the project yet. Run these in its root folder:

```sh
npm run check
npm run package
npm run compare:omp -- $NEW
OMP_BIN=/tmp/omp/omp-$NEW npm run test:gateway
OMP_BIN=/tmp/omp/omp-$NEW VSCODE_BIN=/path/to/code xvfb-run -a node test/live/vscode.ts
```

The last one is `npm run test:vscode` without packaging again. Run it with both versions of VS Code. The last three commands and both runs
of VS Code can run at the same time, but only after the first two, which write to the same folder.

`npm run check` only uses the mock gateway, so it says nothing about the new OMP. It shows that the project was fine before.

If a live test fails, run it again with the old version. If that fails too, the new OMP isn't the cause.

| What you see                                                       | What it usually means                                                                                                                                                                                          |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `did not start`, often with `Unknown option`                       | An option of `omp` has changed. If it is one that only `test/live/stack.ts` uses, correct it there. If users need it too, correct the README                                                                   |
| `Cannot read properties of undefined (reading 'gatewayId')`        | OMP no longer lists a model that the test asks for. Choose a similar one, in the test only                                                                                                                     |
| All models are missing, or a warning says that models were skipped | The model list has another form. Correct `parseModels` or `parseModel`                                                                                                                                         |
| The list of `reasoningProblems` or `replyProblems` isn't empty     | **The most serious one:** thinking or signatures don't return unchanged, so real providers can reject the chat. Compare what `stack.requests` recorded with both versions, then `types.ts`                     |
| Only the quotas fail                                               | Look at the raw answer of `/v1/usage` first. If `reports` is empty, OMP doesn't recognize the scripted accounts any more: correct `test/live/stack.ts`. If it has another form, correct `src/gateway/usage.ts` |
| `compare:omp` lists models                                         | A new model, or a new rule. Follow [updateImageTokens.md](updateImageTokens.md). Often one new model id needs an entry in `ACCEPTED`                                                                           |
| Only `test:vscode` fails, and `test:gateway` passes                | Probably VS Code or timing, not OMP. The old version tells                                                                                                                                                     |

## 4. Change the code, if necessary

- **Nothing failed, and step 2 showed nothing that matters:** leave `src/` as it is, apart from version numbers.
- **OMP renamed or moved something:** read the new form and the old one, because users may still run an older gateway. Add a test for
  both to `test/provider.test.ts` or `test/quotas.test.ts`, and bring the mock gateway (`test/support/gateway.ts`) up to date.
- **OMP added something useful:** that is a feature of its own, not part of this move. Describe it in [knownGaps.md](knownGaps.md).
- **A gap was closed in OMP:** some gaps in [knownGaps.md](knownGaps.md) say "In OMP". Correct them if OMP now has what was missing.
- **The old form can't be supported any longer:** raise `MIN_GATEWAY_VERSION`. This locks out users, so ask the maintainer first. The
  README, `CHANGELOG.md`, [architecture.md](architecture.md), [knownGaps.md](knownGaps.md) and a test in `test/provider.test.ts` name
  it too.
- **A new major version:** raise `TESTED_GATEWAY_MAJOR` once everything passes. Until then, the extension tells users that their
  gateway is newer than the tested one.

After a change in `src/`, run the live tests with the new and the old version. If the change concerns the gateway, also try the oldest
version allowed, `MIN_GATEWAY_VERSION`. The live tests start OMP with `--no-extensions`, which it has only since 19.8.12, so remove that
option from `test/live/stack.ts` for this run, and don't commit that. With 19.4.1, only the two chats with Claude Sonnet 4.5 pass. The
others fail even without your change, because that version lacks the models and doesn't recognize one of the scripted accounts for the quotas.

## 5. Change the version numbers

Find them all, then decide for each one by what it means:

```sh
git grep -nF "$OLD" -- ':!package-lock.json'
```

| Meaning         | Where                                                                                                                                        | When to change it                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tested with** | The top of this file, `testing.md`, "Few setups were tested" in `knownGaps.md`, `OMP_VERSION` and `OMP_SHA256` in `.github/workflows/ci.yml` | When all commands of step 3 pass, with both versions of VS Code. The checksum comes from `sha256sum omp-$NEW`                                       |
| **Copied from** | `src/imageTokens/`, `test/imageTokens.test.ts`, `updateImageTokens.md`, `THIRD_PARTY_NOTICES.md`                                             | When you have followed [updateImageTokens.md](updateImageTokens.md), also if nothing had to be changed. For `size.ts`, compare `parseImageMetadata` |
| **Format of**   | The top of `src/gateway/protocol.ts`, `test/support/gateway.ts` (twice), and `test/connection.test.ts`                                       | When you have compared the first six rows of the table in step 2                                                                                    |
| **Found with**  | The first lines of `architecture.md`, `knownGaps.md`, `summaryRequests.md` and `tokenCounts.md`                                              | When you have checked the findings, see below                                                                                                       |
| **Seen with**   | Comments in `src/chat/` and `src/gateway/events.ts`, such as "(live, OMP 19.8.14)"                                                           | Each one only when you have tried or read exactly this again                                                                                        |
| **Since**       | Sentences such as "since 19.8.12", `MIN_GATEWAY_VERSION`, and older entries of `CHANGELOG.md`                                                | Never. They say when something began                                                                                                                |

### Checking the findings

A finding that a live test covers is checked by that test. For the others, look at the code behind them. If it hasn't changed since the
old version, the finding still holds. If it has, read it again, or try it again if the finding is marked as **(live)**.

These are the most important ones. Also go through the sentences marked as (source) or (live) in the documents.

| Finding                                                                                                  | Document                   | Code in OMP                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `omp auth-gateway stdio` returns a reply only when it is complete                                        | `knownGaps.md`             | `packages/ai/src/auth-gateway/stdio.ts`                                                                                                           |
| `serve` needs a broker and ignores `models.yml`, while `stdio` reads it                                  | `knownGaps.md`             | `packages/coding-agent/src/cli/auth-gateway-cli.ts`                                                                                               |
| `serviceTier` is accepted, but few models list their `serviceTiers`                                      | `knownGaps.md`             | `packages/ai/src/auth-gateway/caller-options.ts`, `packages/ai/src/providers/anthropic.ts`, and `git grep serviceTiers` in `packages/catalog/src` |
| No documents in messages, and no option for web search                                                   | `knownGaps.md`             | `UserContentBlock` in `packages/ai/src/types.ts`, `caller-options.ts`                                                                             |
| `cacheRetention`, how long Anthropic keeps a prompt, and what a changed effort or missing tools do to it | `summaryRequests.md`       | `packages/ai/src/providers/anthropic.ts`, `caller-options.ts`                                                                                     |
| Claude Haiku 5.5 has a window of 100,000 tokens                                                          | `summaryRequests.md`       | The answer of `/v1/pi/models`                                                                                                                     |
| Quotas are kept for 5 minutes                                                                            | `architecture.md`          | `USAGE_REPORT_TTL_MS` in `packages/ai/src/auth/`                                                                                                  |
| Tokens of `--clients` can't read the quotas, and no route uses a saved reset                             | `architecture.md`          | `packages/ai/src/auth-gateway/server.ts`                                                                                                          |
| OMP keeps state under the `sessionId`, and for Cursor the whole conversation                             | `architecture.md`          | `packages/ai/src/auth-gateway/session-state.ts`, `packages/ai/src/providers/cursor.ts`                                                            |
| The gateway can load providers written as OMP extensions                                                 | `knownGaps.md`             | `packages/coding-agent/src/cli/auth-gateway-cli.ts`                                                                                               |
| Tool calls for ChatGPT lack their `status`, unless `providerPayload` has it                              | `architecture.md`          | `convertResponsesAssistantMessage` in `packages/ai/src/providers/openai-shared.ts`, and `keepItemStatus` in `packages/ai/src/utils.ts`            |
| A new block is always the last one. If it has the place of an older one, OMP has discarded that          | `response.ts`              | `packages/ai/src/providers/`. Options that break this, such as `fallbacks`, must still be `"server"` in `caller-options.ts`                       |
| Thinking without a text can come after the answer, and only the finished reply has it before the answer  | `architecture.md`          | `LeakedThinkingProjector` in `packages/ai/src/utils/leaked-thinking-stream.ts`, `packages/ai/src/providers/devin.ts` and `cursor.ts`              |
| Two line breaks follow each part of the thinking with OpenAI's Responses API                             | `architecture.md`          | `appendReasoningSummaryPartDone` in `packages/ai/src/providers/openai-shared.ts`                                                                  |
| The message in an event can be newer than the event, because waiting events share it                     | `events.ts`, `response.ts` | `encodeStream` in `packages/ai/src/providers/pi-native-server.ts`                                                                                 |
| Redacted thinking is dropped for unofficial endpoints                                                    | `testing.md`               | `packages/ai/src/utils/leaked-thinking-stream.ts`, and its use in `packages/ai/src/stream.ts`                                                     |

**Check the `status` of tool calls for ChatGPT with every update, even after OMP has corrected it**, because the mistake can come back. No test
notices it, and GPT-6.2 and newer would lose their earlier reasoning. So keep its row in the table. Once OMP adds the `status` itself,
`src/chat/codexHistory.ts` can be removed. If that takes a higher `MIN_GATEWAY_VERSION`, raise it: the maintainer has agreed to that. If a later
OMP leaves the `status` out again, bring the file back. As long as the file exists, also check that OMP's reply still has the `status` in
`providerPayload.items`. Otherwise `noteCallStatus` takes each call for one without a `status`, and the reasoning is lost again.

To try something by hand, let `test/live/stack.ts` start a gateway with scripted providers. Git ignores `scripts/local/`, so a file
there, such as `scripts/local/try.ts`, is a good place:

```ts
// OMP_BIN=/tmp/omp/omp-<version> node scripts/local/try.ts
import { startStack } from "../../test/live/stack.ts";

const stack = await startStack();

try {
  const response = await fetch(`${stack.url}/v1/pi/stream`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${stack.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      modelId: "anthropic/claude-opus-5-6",
      context: { messages: [{ role: "user", content: [{ type: "text", text: "Hi" }], timestamp: 0 }] },
      options: { serviceTier: "priority" },
    }),
  });
  await response.text();
  console.log(stack.requests.at(-1)); // What OMP sent to the provider.
} finally {
  await stack.stop();
}
```

If a finding is no longer true, correct the document, and whatever was decided because of it.

## 6. Finish

1. Search for the old version once more. Only these may be left: places that say "since", the comments that you couldn't check, and
   what you explain in your report.
2. Run `npm run format:fix` and `npm run check`. If you changed `src/` or `test/`, run the live tests once more.
3. Add a line to `CHANGELOG.md` only if users notice something.
4. Commit. If nothing in `src/` works differently, use `test: move to OMP <new version>`. Otherwise, put each fix into a commit of its own
   first, as [CONTRIBUTING.md](../CONTRIBUTING.md) describes.

Then report:

- the old and the new version, and that of VS Code,
- which commands passed or failed with each of them,
- what changed in OMP that concerns the extension, or that nothing did,
- what you changed because of it,
- which findings you tried, which you only read in OMP's source code, and which you could not check.
