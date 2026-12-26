/**
 * Which formula applies to which model.
 *
 * The gateway doesn't say how a model counts images, so this is a copy of the rules in
 * oh-my-pi (MIT, see THIRD_PARTY_NOTICES.md), version 19.8.14. They are in the
 * `image-tokenization` blocks of these files, below
 * https://github.com/can1357/oh-my-pi/tree/v19.8.14/packages/catalog/src/compat/rules
 *
 * - `classes/anthropic.kdl`, `classes/openai.kdl`, `classes/gemini.kdl`,
 *   `classes/deepseek.kdl` and `classes/xai.kdl`: the rules for families of models, in
 *   `MODEL_RULES` here.
 * - `providers/image-tokenization.kdl`: the rules for all other models, by API, in
 *   `apiRule` here.
 *
 * OMP finds a model's family and version with the files in `taxonomy/`. Here, one regular
 * expression per family does it.
 *
 * `docs/updateImageTokens.md` explains how to bring this file up to date with a newer OMP.
 * `npm run compare:omp` checks it against every model that OMP knows.
 */
import type { ImageRule } from "./formulas.ts";

/**
 * Claude models before 4.7.
 */
const CLAUDE_STANDARD: ImageRule = {
  regime: "anthropic-patch",
  maxEdge: 1568,
  maxTokens: 1568,
};

/**
 * Claude 4.7 and newer, and Claude models without a version that is known here. Also the
 * fallback for unknown APIs, because it is the most expensive one.
 */
const CLAUDE_HIGH_RESOLUTION: ImageRule = {
  regime: "anthropic-patch",
  maxEdge: 2576,
  maxTokens: 4784,
};

/**
 * GPT-5.2 and 5.3.
 */
const GPT_5_2: ImageRule = {
  regime: "openai-patch",
  multiplier: 1.2,
  maxEdge: 2048,
  patchBudget: 6144,
};

/**
 * GPT-5.4.
 */
const GPT_5_4: ImageRule = {
  regime: "openai-patch",
  multiplier: 1.2,
  maxEdge: 2048,
  patchBudget: 2500,
};

/**
 * GPT-5.5. Also the fallback for models behind one of OpenAI's APIs.
 */
const GPT_5_5: ImageRule = {
  regime: "openai-patch",
  multiplier: 1.2,
  maxEdge: 6000,
  patchBudget: 10_000,
};

/**
 * GPT-5.6 and newer. They have no limit on the number of squares. The `maxEdge` of 65,535
 * pixels is how OMP writes that the size has practically no limit either.
 */
const GPT_5_6: ImageRule = { regime: "openai-patch", multiplier: 1.2, maxEdge: 65_535 };

/**
 * Grok 4.6 to 4.20. The size has practically no limit, as in `GPT_5_6`, but the number of
 * squares does.
 */
const GROK_4_6: ImageRule = {
  regime: "openai-patch",
  multiplier: 1.017,
  maxEdge: 65_535,
  patchBudget: 2401,
};

/**
 * Gemini 3 and newer. Also the fallback for models behind one of Google's APIs.
 */
const GEMINI_3: ImageRule = { regime: "fixed", tokens: 1120 };

/**
 * DeepSeek V4.1 Flash.
 */
const DEEPSEEK_4_1_FLASH: ImageRule = {
  regime: "deepseek-patch",
  patchSize: 14,
  downsample: 3,
  maxTokens: 1024,
  minPixels: 295_936,
};

/**
 * The rule for the versions `from` up to, but without, `below`.
 */
interface VersionRule {
  readonly from?: Version;
  readonly below?: Version;
  readonly rule: ImageRule;
}

/**
 * A version as major and minor number. It is not a decimal number: Grok 4.20 is newer
 * than Grok 4.6.
 */
type Version = readonly [major: number, minor: number];

/**
 * A version inside a model id, such as `5.6`, `5-6` or `5`. It must not run on into more
 * digits or letters, because those are dates (`claude-opus-4-20250514`), sizes (`8b`) or
 * context lengths (`1m`).
 */
const VERSION = String.raw`(\d{1,2}(?:[.-]\d{1,2})?)(?![\da-z])`;

/**
 * The families of models with rules of their own. `id` finds the family and, if there is
 * one, the version in the model's id.
 */
const MODEL_RULES: ReadonlyArray<{
  readonly id: RegExp;
  readonly versions: readonly VersionRule[];
}> = [
  {
    // The version is before or after the name: `claude-3-5-haiku`, `claude-opus-4-6`.
    id: new RegExp(`claude-(?:(?:opus|sonnet|haiku)-${VERSION}|${VERSION}-(?:opus|sonnet|haiku))`),
    versions: [{ below: [4, 7], rule: CLAUDE_STANDARD }],
  },
  {
    id: /claude/,
    versions: [{ rule: CLAUDE_HIGH_RESOLUTION }],
  },
  {
    id: new RegExp(`gpt-${VERSION}`),
    versions: [
      { from: [5, 2], below: [5, 4], rule: GPT_5_2 },
      { from: [5, 4], below: [5, 5], rule: GPT_5_4 },
      { from: [5, 5], below: [5, 6], rule: GPT_5_5 },
      { from: [5, 6], rule: GPT_5_6 },
    ],
  },
  {
    id: new RegExp(`gemini-${VERSION}`),
    versions: [{ from: [3, 0], rule: GEMINI_3 }],
  },
  {
    // Gemini 4 Helium has no version in its id.
    id: /gemini-helium$/,
    versions: [{ rule: GEMINI_3 }],
  },
  {
    id: new RegExp(`(?:^|/)deepseek-?v?${VERSION}-flash`),
    versions: [{ from: [4, 1], below: [4, 2], rule: DEEPSEEK_4_1_FLASH }],
  },
  {
    // At DeepSeek itself, the ids without a version and those of V4 Flash lead to V4.1 Flash.
    id: /^deepseek\/deepseek-(?:v4-)?flash/,
    versions: [{ rule: DEEPSEEK_4_1_FLASH }],
  },
  {
    id: new RegExp(`grok-${VERSION}`),
    versions: [{ from: [4, 6], below: [4, 21], rule: GROK_4_6 }],
  },
];

/**
 * Finds the formula for a model: by its family and version if there is a rule for them,
 * otherwise by its API.
 */
export function imageRule(model: { gatewayId: string; api: string }): ImageRule {
  const id = model.gatewayId.toLowerCase();

  for (const family of MODEL_RULES) {
    const match = family.id.exec(id);

    if (match === null) {
      continue;
    }

    const version = parseVersion(match.slice(1).find((group) => group !== undefined));
    const found = family.versions.find((range) => isBetween(version, range.from, range.below));

    if (found !== undefined) {
      return found.rule;
    }
  }

  return apiRule(model.api);
}

/**
 * Splits `5.6` or `5-6` into its numbers. Some providers leave out the separator, so `54`
 * means 5.4.
 */
function parseVersion(text: string | undefined): Version | undefined {
  if (text === undefined) {
    return undefined;
  }

  const [major = "", minor = "0"] = /^\d\d$/.test(text) ? text : text.split(/[.-]/);
  return [Number(major), Number(minor)];
}

/**
 * Whether a version lies in a range. A model without a version only matches a rule for
 * all versions.
 */
function isBetween(version: Version | undefined, from: Version | undefined, below: Version | undefined): boolean {
  if (version === undefined) {
    return from === undefined && below === undefined;
  }

  return (from === undefined || compare(version, from) >= 0) && (below === undefined || compare(version, below) < 0);
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1];
}

/**
 * The formula for models without a rule of their own, guessed from the API that OMP uses
 * for them.
 *
 * An API says how requests look, not how a model reads images. Many models behind
 * OpenAI's format aren't made by OpenAI. For unknown APIs this returns the most expensive
 * formula, because a count that is too high only shortens the context a little early,
 * while one that is too low can make a request exceed the model's limit.
 */
function apiRule(api: string): ImageRule {
  switch (api) {
    case "openai-completions":
    case "openai-responses":
    case "openai-codex-responses":
    case "azure-openai-responses":
      return GPT_5_5;

    case "google-generative-ai":
    case "google-vertex":
      return GEMINI_3;

    default:
      return CLAUDE_HIGH_RESOLUTION;
  }
}
