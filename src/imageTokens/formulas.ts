/**
 * How providers turn the size of an image into input tokens.
 *
 * Ported from oh-my-pi (MIT, see THIRD_PARTY_NOTICES.md), version 19.8.14:
 * https://github.com/can1357/oh-my-pi/blob/v19.8.14/packages/catalog/src/compat/image-tokenization.ts
 *
 * `docs/updateImageTokens.md` explains how to bring this file up to date with a newer OMP.
 */

/**
 * The width and height of an image in pixels.
 */
export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The formula for a model's images, with the numbers that differ between models.
 * The fields have the same names and meaning as in OMP.
 *
 * - `fixed`: every image costs the same. Gemini works like this.
 * - `openai-patch`: the image is cut into squares of 32 pixels, and each costs
 *   `multiplier` tokens. Before that, it is shrunk until its longest side fits `maxEdge`
 *   and it has at most `patchBudget` squares. Without a `patchBudget`, the number of
 *   squares has no limit.
 * - `anthropic-patch`: squares of 28 pixels, one token each. The image is shrunk to fit
 *   `maxEdge` and `maxTokens`.
 * - `deepseek-patch`: squares of `patchSize` pixels, of which `downsample` × `downsample`
 *   become one token. Each row and the whole image cost a little extra. Images with less
 *   than `minPixels` pixels are enlarged first.
 *
 * OpenAI has several levels of detail with their own limits. The extension never chooses
 * one, so only the limits of the level that OMP calls `auto` are used here.
 */
export type ImageRule =
  | { readonly regime: "fixed"; readonly tokens: number }
  | {
      readonly regime: "openai-patch";
      readonly multiplier: number;
      readonly maxEdge: number;
      readonly patchBudget?: number;
    }
  | {
      readonly regime: "anthropic-patch";
      readonly maxEdge: number;
      readonly maxTokens: number;
    }
  | DeepSeekRule;

/**
 * The rule `deepseek-patch`, see `ImageRule`.
 */
interface DeepSeekRule {
  readonly regime: "deepseek-patch";
  readonly patchSize: number;
  readonly downsample: number;
  readonly maxTokens: number;
  readonly minPixels: number;
}

/**
 * The side of the squares into which OpenAI cuts an image, in pixels.
 */
const OPENAI_PATCH = 32;

/**
 * The side of the squares into which Anthropic cuts an image, in pixels.
 */
const ANTHROPIC_PATCH = 28;

/**
 * Calculates how many input tokens an image costs. Ported from `imageTokens` in OMP.
 */
export function imageTokens(rule: ImageRule, size: ImageSize): number {
  switch (rule.regime) {
    case "fixed":
      return rule.tokens;

    case "openai-patch":
      return Math.ceil(openAiPatches(size, rule.maxEdge, rule.patchBudget) * rule.multiplier);

    case "anthropic-patch":
      return anthropicPatches(size, rule.maxEdge, rule.maxTokens);

    case "deepseek-patch":
      return deepSeekTokens(deepSeekResize(size, rule), rule);
  }
}

/**
 * Counts the squares of an image after OpenAI has shrunk it. Ported from `openAiResize`
 * and `openAiPatches` in OMP.
 *
 * If the image has too many squares, it is shrunk so that a whole number of them fits
 * along each side. That is why the result can be a little below the budget.
 */
function openAiPatches(size: ImageSize, maxEdge: number, patchBudget: number = Infinity): number {
  const { width, height } = fitLongEdge(size, maxEdge);
  const patches = countPatches(width, height, OPENAI_PATCH);

  if (patches <= patchBudget) {
    return patches;
  }

  const shrink = Math.sqrt((OPENAI_PATCH * OPENAI_PATCH * patchBudget) / (width * height));
  const columns = (width * shrink) / OPENAI_PATCH;
  const rows = (height * shrink) / OPENAI_PATCH;
  const scale = shrink * Math.min(Math.floor(columns) / columns, Math.floor(rows) / rows);
  const [shrunkWidth, shrunkHeight] = [Math.floor(width * scale), Math.floor(height * scale)];

  // A very long and thin image can lose its short side completely.
  return shrunkWidth <= 0 || shrunkHeight <= 0
    ? patchBudget
    : Math.min(patchBudget, countPatches(shrunkWidth, shrunkHeight, OPENAI_PATCH));
}

/**
 * Counts the squares of an image after Anthropic has shrunk it. Ported from
 * `anthropicResize` in OMP, which follows
 * https://platform.claude.com/docs/en/build-with-claude/vision-coordinates
 *
 * Anthropic uses the largest size that keeps the proportions and fits both limits.
 * There is no direct formula for it, so the long side is found by halving the range of
 * possible values until one is left.
 */
function anthropicPatches(size: ImageSize, maxEdge: number, maxTokens: number): number {
  const long = Math.max(size.width, size.height);
  const short = Math.min(size.width, size.height);
  const shortSideFor = (side: number) => Math.max(roundHalfToEven(side / (long / short)), 1);

  const fits = (longSide: number, shortSide: number) =>
    Math.ceil(longSide / ANTHROPIC_PATCH) * ANTHROPIC_PATCH <= maxEdge &&
    countPatches(longSide, shortSide, ANTHROPIC_PATCH) <= maxTokens;

  if (fits(long, short)) {
    return countPatches(long, short, ANTHROPIC_PATCH);
  }

  let fitting = 1;
  let tooLong = long;

  while (fitting + 1 < tooLong) {
    const middle = Math.floor((fitting + tooLong) / 2);

    if (fits(middle, shortSideFor(middle))) {
      fitting = middle;
    } else {
      tooLong = middle;
    }
  }

  return countPatches(fitting, shortSideFor(fitting), ANTHROPIC_PATCH);
}

/**
 * Counts DeepSeek's tokens for an image that already has its final size: one for each
 * group of squares, one at the end of each row, and two around the image. Ported from
 * `deepseekGridTokens` in OMP.
 */
function deepSeekTokens(size: ImageSize, rule: DeepSeekRule): number {
  const rows = Math.ceil(Math.ceil(size.height / rule.patchSize) / rule.downsample);
  const columns = Math.ceil(Math.ceil(size.width / rule.patchSize) / rule.downsample);
  return rows * (columns + 1) + 2;
}

/**
 * Enlarges or shrinks an image as DeepSeek does. Ported from `deepseekResize` in OMP,
 * which follows
 * https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash/blob/main/inference/image_processor.py
 */
function deepSeekResize(size: ImageSize, rule: DeepSeekRule): ImageSize {
  const { patchSize, downsample, maxTokens, minPixels } = rule;
  const cell = patchSize * downsample;
  let { width, height } = size;

  if (width * height < minPixels) {
    const scale = Math.sqrt(minPixels / (width * height));
    width = Math.trunc(width * scale);
    height = Math.trunc(height * scale);
  }

  if (deepSeekTokens({ width: width, height: height }, rule) <= maxTokens) {
    return { width: width, height: height };
  }

  const aspect = height / width;
  const maxColumns = Math.sqrt((maxTokens - 2) / aspect + 0.25) - 0.5;
  const maxRows = maxColumns * aspect;

  if (maxColumns < 1) {
    return {
      width: cell,
      height: Math.floor((maxTokens - 2) / 2) * cell,
    };
  }

  if (maxRows < 1) {
    return { width: (maxTokens - 3) * cell, height: cell };
  }

  const scale = Math.min((Math.floor(maxColumns) * cell) / width, (Math.floor(maxRows) * cell) / height);
  return {
    width: Math.floor((width * scale) / patchSize) * patchSize,
    height: Math.floor((height * scale) / patchSize) * patchSize,
  };
}

/**
 * Shrinks an image so that its longest side has at most `maxEdge` pixels. Ported from
 * `fitLongEdge` in OMP.
 */
function fitLongEdge(size: ImageSize, maxEdge: number): ImageSize {
  const scale = maxEdge / Math.max(size.width, size.height);
  return scale >= 1
    ? size
    : {
        width: Math.max(1, Math.round(size.width * scale)),
        height: Math.max(1, Math.round(size.height * scale)),
      };
}

/**
 * How many squares cover an image. Squares that are only partly used count too.
 */
function countPatches(width: number, height: number, patch: number): number {
  return Math.ceil(width / patch) * Math.ceil(height / patch);
}

/**
 * Rounds to the nearest whole number, and halves to the even one, like Python's `round`.
 * Anthropic's servers do this too, while `Math.round` always rounds halves up.
 */
function roundHalfToEven(value: number): number {
  const floor = Math.floor(value);
  return value - floor === 0.5 && floor % 2 === 0 ? floor : Math.round(value);
}
