# Update the image token formulas from OMP

VS Code asks the extension how many tokens a message has. For images, `src/imageTokens/` answers with formulas and rules
copied from oh-my-pi (OMP), because the gateway doesn't send them. This guide is for an AI assistant or a person who
brings the copy up to date with a newer OMP.

**Copied from OMP version: 19.8.14**

It is also one step of [updateOmp.md](updateOmp.md), which moves the whole project to a newer OMP.

## What was copied from where

All paths are in https://github.com/can1357/oh-my-pi. The tag of a version is `v<version>`.

| Here                                                | OMP                                                                                     | What                                                                        |
| --------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `src/imageTokens/formulas.ts`                       | `packages/catalog/src/compat/image-tokenization.ts`                                     | `imageTokens` and the functions it calls                                    |
| `src/imageTokens/rules.ts`, `MODEL_RULES`           | `packages/catalog/src/compat/rules/classes/{anthropic,openai,gemini,deepseek,xai}.kdl`  | The `image-tokenization` blocks, by family and version                      |
| `src/imageTokens/rules.ts`, `apiRule`               | `packages/catalog/src/compat/rules/providers/image-tokenization.kdl`                    | The rules for all other models, by API                                      |
| `src/imageTokens/rules.ts`, the regular expressions | `packages/catalog/src/compat/rules/taxonomy/{anthropic,openai,gemini,deepseek,xai}.kdl` | How a model id leads to a family and version. Rewritten, not copied         |
| `src/imageTokens/size.ts`                           | `packages/utils/src/mime.ts`                                                            | `parseImageMetadata`. Follows image file formats, so it hardly ever changes |

## What is different here on purpose

- OMP has limits for each level of detail (`low`, `high`, `original`) and says in `auto` which one applies by default. The
  extension never chooses a level, so only the limits of the level named by `auto` are copied.
- `verified` is left out. It only says whether OMP's authors compared the rule with real bills.
- Rules for single providers are left out. These are the `image-tokenization` blocks in
  `rules/providers/{devin,google-ai-ultra,openai-codex}.kdl`, and `image-max-edge` in `cursor.kdl`. The exception is
  DeepSeek's own API, whose old model ids lead to a newer model.
- Models without any rule in OMP get the most expensive formula, that of the newest Claude models.
- An image whose size can't be read counts as 2048 × 2048 pixels (`UNKNOWN_SIZE` in `src/chat/tokens.ts`). OMP assumes
  65,535 × 65,535, which would give millions of tokens for models without a limit.

## Steps

1. Compare the current code with the new version. Without a version, the script uses the latest one:

   ```sh
   npm run compare:omp -- <new version>
   ```

   It needs access to npm. It installs OMP's catalog and Bun in a temporary folder, calculates the tokens of 13 image sizes
   for every chat model in the catalog that accepts images, and lists the models for which OMP and this extension differ,
   together with both rules.

2. Look at what changed in OMP, also if the script finds no difference. A new formula or a new API may not be used by any
   model of the catalog yet:

   ```sh
   git init /tmp/oh-my-pi && cd /tmp/oh-my-pi
   git remote add origin https://github.com/can1357/oh-my-pi
   git fetch --depth 1 origin tag v<old version> tag v<new version> --no-tags
   git diff v<old version> v<new version> -- packages/catalog/src/compat/image-tokenization.ts \
     packages/catalog/src/compat/rules/providers/image-tokenization.kdl
   git grep -n -A 20 "image-tokenization {" v<new version> -- packages/catalog/src/compat/rules
   ```

   If a file has moved, search the new version for `image-tokenization` and `anthropic-patch`, and correct the table above.

3. Change the code:
   - Other numbers or versions in a rule: change the constants or `MODEL_RULES` in `rules.ts`.
   - A new family: add an entry to `MODEL_RULES`. The first entry whose id and version match wins.
   - A new API: add it to `apiRule`, but only if its formula isn't the default one.
   - A changed or new formula (`regime`): port it to `formulas.ts`, and keep the names OMP uses.
   - A single model that OMP treats specially: add it to `ACCEPTED` in `scripts/compareOmp.mjs` with the reason, unless
     many people use it. Never accept a difference that you can't explain.

4. Run `npm run compare:omp -- <new version>` until it reports 0 others. Remove entries of `ACCEPTED` that match no model any
   more.

5. Update the expected numbers in `test/imageTokens.test.ts`, and add a row for each new family or formula. Take the numbers
   from OMP's code, not from ours. OMP needs Bun, so run this in an empty folder after
   `npm install @oh-my-pi/pi-catalog@<new version> bun`:

   ```ts
   // tokens.ts, run with: npx bun tokens.ts
   import { imageTokens, resolveImageTokenization } from "@oh-my-pi/pi-catalog/compat/image-tokenization";

   const rule = resolveImageTokenization({ provider: "openai", id: "gpt-5.5", api: "openai-responses" });
   console.log(imageTokens(rule!, { width: 1920, height: 1080 }));
   ```

6. Write the new version at the top of this file, in `THIRD_PARTY_NOTICES.md`, in `test/imageTokens.test.ts`, and in the
   comments at the top of the three files in `src/imageTokens/`, including their links. Do this even if no formula has
   changed, because the copy has then been compared with that version.

7. Run `npm run format:fix` and `npm run check`. If a formula or rule has changed, add a line to `CHANGELOG.md`, and commit
   as `fix: update the image token formulas to OMP <new version>`. If not, this belongs to the commit of
   [updateOmp.md](updateOmp.md).

## Limits

- The numbers are estimates. OMP's rules without `verified` were taken from the providers' documentation or guessed from
  the API.
- The comparison covers the models that OMP ships in its catalog. Models that a gateway finds at runtime, for example at
  Devin, are not in it.
