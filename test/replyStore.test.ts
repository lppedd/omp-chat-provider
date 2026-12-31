import { describe, expect, it } from "vitest";
import { digest } from "../src/chat/replyStore.ts";

describe("digest", () => {
  // The files of the saved thinking have these names, and the ids of the sessions at OMP
  // are the beginning of one. If they changed, a new version wouldn't find those of the
  // chats that already exist.
  it.each([
    ["chat", "dff0bd1de0982319b8f746e57331349f38930dc3"],
    [["Perché?", null], "ef7922ddb758f70bf61278aabdaa4e169ea89068"],
  ])("always gives %j the same name", (value, name) => {
    expect(digest(value)).toBe(name);
  });
});
