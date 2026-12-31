import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { commands, lm, window } from "vscode";
import manifest from "../package.json" with { type: "json" };
import { activate, deactivate } from "../src/extension.ts";
import { startGateway, TOKEN } from "./support/gateway.ts";
import { settings } from "./support/vscode.ts";

describe("the extension", () => {
  it("starts with all its components, and disposes them at the end", async () => {
    const gateway = await startGateway();
    onTestFinished(gateway.stop);
    settings.set("ompChatProvider.gatewayUrl", gateway.url);
    // Each of these gives one source of notices something to tell.
    gateway.version = "99.0.0";
    gateway.limited = true;

    // The saved thinking of a chat that wasn't used for 31 days.
    const storage = await mkdtemp(join(tmpdir(), "omp-extension-"));
    onTestFinished(async () => rm(storage, { recursive: true, force: true }));
    const chat = join(storage, "replies", "chat");
    const past = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    await mkdir(chat, { recursive: true });
    await utimes(chat, past, past);

    const registerProvider = vi.spyOn(lm, "registerLanguageModelChatProvider");
    const registerCommand = vi.spyOn(commands, "registerCommand");
    const item = {
      show: vi.fn(),
      dispose: vi.fn(),
      tooltip: { value: "" },
    };
    vi.spyOn(window, "createStatusBarItem").mockReturnValue(item as never);

    activate({
      subscriptions: [],
      extension: { packageJSON: manifest },
      globalStorageUri: { fsPath: storage },
      globalState: { get: () => true },
      secrets: {
        get: async () => JSON.stringify({ url: gateway.url, token: TOKEN }),
        onDidChange: () => ({ dispose() {} }),
      },
    } as never);

    const { vendor } = manifest.contributes.languageModelChatProviders[0]!;
    expect(registerProvider).toHaveBeenCalledWith(vendor, expect.anything());
    expect(registerCommand).toHaveBeenCalled();
    expect(item.show).toHaveBeenCalled();
    await vi.waitFor(() => expect(item.tooltip.value).toMatch(/newer than.*cannot read quotas/s));
    await vi.waitFor(async () => expect(await readdir(join(storage, "replies"))).toEqual([]));

    await deactivate();
    expect(item.dispose).toHaveBeenCalled();
  });
});
