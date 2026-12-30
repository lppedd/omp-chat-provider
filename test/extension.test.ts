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
      globalStorageUri: { fsPath: "/nonexistent" },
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

    await deactivate();
    expect(item.dispose).toHaveBeenCalled();
  });
});
