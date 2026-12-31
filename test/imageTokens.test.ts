import type { OmpModel } from "../src/chat/models.ts";
import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { LanguageModelDataPart, LanguageModelToolCallPart, LanguageModelToolResultPart } from "vscode";
import { markerPart } from "../src/chat/replay.ts";
import { estimateTokens } from "../src/chat/tokens.ts";
import { imageTokens } from "../src/imageTokens/formulas.ts";
import { imageRule } from "../src/imageTokens/rules.ts";
import { imageSize } from "../src/imageTokens/size.ts";
import { LanguageModelThinkingPart } from "./support/vscode.ts";

/**
 * The images to compare, as width and height.
 */
const SIZES = [
  [200, 200],
  [1920, 1080],
  [1080, 1920],
  [6000, 6000],
  [8000, 100],
  [30, 9000],
] as const;

/**
 * Tokens as calculated by OMP 19.8.14, one for each of `SIZES`.
 */
const OMP_TOKENS: Array<[id: string, api: string, tokens: number[]]> = [
  ["anthropic/claude-sonnet-4-5-20250929", "anthropic-messages", [64, 1560, 1560, 1521, 56, 56]],
  ["anthropic/claude-opus-5-6", "anthropic-messages", [64, 2691, 2691, 4761, 184, 92]],
  ["openai/gpt-5.2", "openai-responses", [59, 2448, 2448, 4916, 77, 77]],
  ["openai/gpt-5.4", "openai-responses", [59, 2448, 2448, 3000, 77, 77]],
  ["openai/gpt-5.5", "openai-responses", [59, 2448, 2448, 12_000, 677, 226]],
  ["openai/gpt-6.2-sol", "openai-responses", [59, 2448, 2448, 42_413, 1200, 339]],
  ["google/gemini-4-neon", "google-generative-ai", [1120, 1120, 1120, 1120, 1120, 1120]],
  ["deepseek/deepseek-v4.1-flash", "openai-completions", [184, 968, 986, 994, 578, 452]],
  ["xai/grok-4.20", "openai-responses", [50, 2075, 2075, 2442, 1017, 287]],
];

describe("image tokens", () => {
  it.each(OMP_TOKENS)("counts images for %s like OMP", (gatewayId, api, tokens) => {
    const rule = imageRule({ gatewayId: gatewayId, api: api });
    expect(SIZES.map(([width, height]) => imageTokens(rule, { width: width, height: height }))).toEqual(tokens);
  });

  it.each([
    ["amazon-bedrock/us.anthropic.claude-3-5-haiku-20241022-v1:0", "claude-haiku-4-5"],
    ["cursor/claude-4.5-opus-high", "claude-opus-4-5"],
    ["anthropic/claude-opus-4-20250514", "claude-opus-4-5"],
    ["openrouter/~anthropic/claude-sonnet-latest", "claude-opus-5-6"],
    ["venice/openai-gpt-54", "gpt-5.4"],
    ["deepseek/deepseek-v4-flash", "deepseek-v4.1-flash"],
    ["openrouter/x-ai/grok-4.20", "grok-4.6"],
  ])("recognizes the version of %s", (gatewayId, sameAs) => {
    expect(imageRule({ gatewayId: gatewayId, api: "unknown" })).toBe(
      imageRule({ gatewayId: `x/${sameAs}`, api: "unknown" }),
    );
  });

  it("goes by the API for other models, and assumes the most expensive formula for unknown APIs", () => {
    const rule = (api: string) => imageRule({ gatewayId: "some/llama-4", api: api });
    expect(rule("openai-completions")).toBe(imageRule({ gatewayId: "openai/gpt-5.5", api: "" }));
    expect(rule("google-vertex")).toEqual({ regime: "fixed", tokens: 1120 });
    expect(rule("new-api")).toBe(imageRule({ gatewayId: "anthropic/claude-opus-5-6", api: "" }));
    // Grok 4.5 is older than the first version with a rule of its own.
    expect(imageRule({ gatewayId: "xai/grok-4.5", api: "openai-responses" })).toBe(rule("openai-completions"));
  });
});

describe("image size", () => {
  const size = { width: 1920, height: 1080 };

  it.each(Object.entries(images(size.width, size.height)))("reads %s", (_name, bytes) => {
    expect(imageSize(bytes)).toEqual(size);
    // Data from VS Code can be a view into a larger buffer.
    expect(imageSize(new Uint8Array(Buffer.concat([Buffer.from("xyz"), bytes])).subarray(3))).toEqual(size);
  });

  it.each(Object.entries(images(size.width, size.height)))("does not fail on a truncated %s", (_name, bytes) => {
    for (let length = 0; length < 10; length++) {
      expect(imageSize(bytes.subarray(0, length))).toBeUndefined();
    }
  });

  it("does not know other formats", () => {
    expect(imageSize(Buffer.from("<svg width='10' height='10'/>"))).toBeUndefined();
  });
});

describe("token estimate", () => {
  const model = {
    gatewayId: "anthropic/claude-opus-5-6",
    api: "anthropic-messages",
  } as OmpModel;
  const png = images(1920, 1080)["PNG"]!;
  const estimate = (...content: unknown[]) => estimateTokens({ role: 1, name: undefined, content: content }, model);

  it("counts images in messages and tool results by size", () => {
    const image = new LanguageModelDataPart(png, "image/png");
    const empty = estimate();
    expect(estimate(image) - empty).toBe(3 + 2691);
    expect(estimate(new LanguageModelToolResultPart("call", [image, image])) - empty).toBe(3 + 2 * 2691);
  });

  it("counts an image of unknown size as a large one", () => {
    const damaged = png.subarray(0, 12);
    expect(estimate(new LanguageModelDataPart(damaged, "image/png")) - estimate()).toBe(3 + 4761);
  });

  it("counts the input of tool calls", () => {
    const input = { text: "Let me write it. ".repeat(100) };
    expect(estimate(new LanguageModelToolCallPart("call", "write", input)) - estimate()).toBeGreaterThan(300);
  });

  it("counts thinking parts, but not the thinking in our marker", () => {
    const thinking = "Let me think about it. ".repeat(100);
    const marker = markerPart({
      reply: "reply",
      turn: {
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-opus-5-6",
      },
      entries: [
        {
          index: 0,
          block: { type: "thinking", thinking: thinking },
        },
      ],
    });
    expect(estimate(new LanguageModelThinkingPart(thinking)) - estimate()).toBeGreaterThan(300);
    expect(estimate(marker) - estimate()).toBe(3);
  });
});

/**
 * The first bytes of an image in each format, up to its size.
 */
function images(width: number, height: number): Record<string, Buffer> {
  const png = Buffer.concat([Buffer.from("\x89PNG\r\n\x1A\n\0\0\0\rIHDR", "latin1"), Buffer.alloc(8)]);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);

  const gif = Buffer.from("GIF89a\0\0\0\0", "latin1");
  gif.writeUInt16LE(width, 6);
  gif.writeUInt16LE(height, 8);

  // Two segments before the size, one of them with bytes that look like a start of frame,
  // and a padded marker.
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00]),
    Buffer.from([0xff, 0xc4, 0x00, 0x04, 0x00, 0x00, 0xff, 0xff, 0xc2, 0x00, 0x11, 0x08]),
    Buffer.alloc(4),
  ]);
  jpeg.writeUInt16BE(height, jpeg.length - 4);
  jpeg.writeUInt16BE(width, jpeg.length - 2);

  const webp = (kind: string) => Buffer.concat([Buffer.from(`RIFF\0\0\0\0WEBP${kind}`, "latin1"), Buffer.alloc(14)]);
  const lossy = webp("VP8 ");
  lossy.writeUInt16LE(width, 26);
  lossy.writeUInt16LE(height, 28);
  const lossless = webp("VP8L");
  lossless.writeUInt32LE((width - 1) | ((height - 1) << 14), 21);
  const extended = webp("VP8X");
  extended.writeUIntLE(width - 1, 24, 3);
  extended.writeUIntLE(height - 1, 27, 3);

  return {
    "PNG": png,
    "GIF": gif,
    "JPEG": jpeg,
    "lossy WebP": lossy,
    "lossless WebP": lossless,
    "extended WebP": extended,
  };
}
