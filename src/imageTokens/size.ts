import type { ImageSize } from "./formulas.ts";
import { Buffer } from "node:buffer";

/**
 * The formats of images that OMP accepts in messages.
 */
type ImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/**
 * Recognizes the format of an image by its first bytes. Returns `undefined` for others.
 */
export function imageType(data: Uint8Array): ImageType | undefined {
  const head = Buffer.from(data.subarray(0, 12)).toString("latin1");

  if (head.startsWith("\x89PNG\r\n\x1A\n")) {
    return "image/png";
  }

  if (head.startsWith("\xFF\xD8\xFF")) {
    return "image/jpeg";
  }

  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) {
    return "image/gif";
  }

  return head.startsWith("RIFF") && head.slice(8) === "WEBP" ? "image/webp" : undefined;
}

/**
 * Reads the width and height of a PNG, JPEG, GIF or WebP image from its first bytes,
 * without decoding the picture. Returns `undefined` for other formats and damaged files.
 *
 * Follows `parseImageMetadata` in oh-my-pi (MIT, see THIRD_PARTY_NOTICES.md), version
 * 19.8.14: https://github.com/can1357/oh-my-pi/blob/v19.8.14/packages/utils/src/mime.ts
 */
export function imageSize(data: Uint8Array): ImageSize | undefined {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);

  try {
    const size = readSize(bytes);
    return size !== undefined && size.width > 0 && size.height > 0 ? size : undefined;
  } catch (error) {
    // The file ends before its size.
    if (error instanceof RangeError) {
      return undefined;
    }

    throw error;
  }
}

/**
 * Finds the size where the image's format has it. Throws a `RangeError` if the file ends
 * before that.
 */
function readSize(bytes: Buffer): ImageSize | undefined {
  switch (imageType(bytes)) {
    case "image/png":
      // Always at the same place, in the `IHDR` chunk right after the signature.
      return {
        width: bytes.readUInt32BE(16),
        height: bytes.readUInt32BE(20),
      };

    case "image/gif":
      // Right after the signature.
      return {
        width: bytes.readUInt16LE(6),
        height: bytes.readUInt16LE(8),
      };

    case "image/jpeg":
      return jpegSize(bytes);

    case "image/webp":
      return webpSize(bytes);

    case undefined:
      return undefined;
  }
}

/**
 * JPEG: a list of segments, each with a marker and its length. The size is in the "start
 * of frame" segment, which comes after others of any length, such as the camera's data or
 * a preview image. So this goes from segment to segment.
 */
function jpegSize(bytes: Buffer): ImageSize | undefined {
  let offset = 2;

  while (bytes.readUInt8(offset) === 0xff) {
    const marker = bytes.readUInt8(offset + 1);

    if (marker === 0xff) {
      // Markers may be padded with more of these.
      offset++;
      continue;
    }

    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      // These markers have no content, and no length either.
      offset += 2;
      continue;
    }

    // C4, C8 and CC lie between the start-of-frame markers, but mean something else.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return {
        width: bytes.readUInt16BE(offset + 7),
        height: bytes.readUInt16BE(offset + 5),
      };
    }

    offset += 2 + bytes.readUInt16BE(offset + 2);
  }

  return undefined;
}

/**
 * WebP: there are three kinds, and each stores the size in its own way: `VP8 ` (lossy),
 * `VP8L` (lossless) and `VP8X` (with extras such as animation).
 */
function webpSize(bytes: Buffer): ImageSize | undefined {
  switch (bytes.toString("latin1", 12, 16)) {
    case "VP8 ":
      return {
        width: bytes.readUInt16LE(26) & 0x3fff,
        height: bytes.readUInt16LE(28) & 0x3fff,
      };

    case "VP8L": {
      // Two numbers of 14 bits, each one less than the real value.
      const bits = bytes.readUInt32LE(21);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      };
    }

    case "VP8X":
      return {
        width: bytes.readUIntLE(24, 3) + 1,
        height: bytes.readUIntLE(27, 3) + 1,
      };

    default:
      return undefined;
  }
}
