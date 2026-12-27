import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { readSse } from "../src/gateway/events.ts";

describe("the events of a stream", () => {
  it("are put together again, wherever the network splits them", async () => {
    const bytes = Buffer.from('data: "😀"\r\n\r\ndata: one\ndata: two\n\ndata: cut off\n');
    // Each chunk has 3 bytes, so the 4 bytes of the emoji are always split.
    const chunks = Array.from({ length: Math.ceil(bytes.length / 3) }, (_, i) => bytes.subarray(i * 3, i * 3 + 3));
    const events = await Readable.from(readSse(Readable.from(chunks))).toArray();
    expect(events).toEqual(['"😀"', "one\ntwo"]);
  });
});
