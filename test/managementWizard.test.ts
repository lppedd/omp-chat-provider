import type { MockGateway } from "./support/gateway.ts";
import type { Answer } from "./support/user.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands, window } from "vscode";
import manifest from "../package.json" with { type: "json" };
import { CommandId } from "../src/extension/commandId.ts";
import { Commands } from "../src/extension/commands.ts";
import { GatewaySetup } from "../src/extension/gatewaySetup.ts";
import { GatewayUrlError } from "../src/gateway/errors.ts";
import { BACK, Panel } from "../src/wizard/panel.ts";
import { ManagementWizard } from "../src/wizard/managementWizard.ts";
import { checkToken, StoredGatewayEndpoint } from "../src/extension/storedGatewayEndpoint.ts";
import { checkUrl, ExtensionSettings } from "../src/extension/settings.ts";
import { createClient } from "./support/client.ts";
import { MODEL, startGateway, TOKEN } from "./support/gateway.ts";
import { GO_BACK, scriptedUser } from "./support/user.ts";
import { QuickInput, QuickInputButtons, settings, workspaceSettings } from "./support/vscode.ts";

const ONE = { label: "One" };
const TWO = { label: "Two" };

/**
 * Waits until an answered step has closed itself.
 */
const closing = async () => new Promise((resolve) => setTimeout(resolve, 5));

describe("a panel", () => {
  let panel: Panel;

  beforeEach(() => {
    QuickInput.visible = undefined;
    QuickInput.onShow = undefined;
    panel = new Panel();
  });

  const pick = async (items: readonly { label: string }[] | Promise<readonly { label: string }[]> = [ONE, TWO]) =>
    panel.pick({
      title: "List",
      placeholder: "",
      items: items,
      isActive: (item) => item === TWO,
      canGoBack: true,
    });

  const accept = (input: QuickInput, item: unknown) => {
    input.selectedItems = [item];
    input.accepted.fire();
  };

  it("returns the picked row, and stays open for the next step", async () => {
    const answer = pick();
    const first = QuickInput.visible!;
    expect(first.activeItems).toEqual([TWO]);
    accept(first, ONE);
    expect(await answer).toBe(ONE);
    expect(QuickInput.visible).toBe(first);

    const next = pick();
    expect(QuickInput.visible).not.toBe(first);
    QuickInput.visible!.triggered.fire(QuickInputButtons.Back);
    expect(await next).toBe(BACK);
    await closing();
    expect(QuickInput.visible).toBeUndefined();
  });

  it("returns nothing when the user closes it, also while it loads", async () => {
    const answer = pick(new Promise(() => {}));
    const input = QuickInput.visible!;
    expect(input.busy).toBe(true);
    input.accepted.fire();
    input.hidden.fire();
    expect(await answer).toBeUndefined();
  });

  it("shows the rows once they are loaded", async () => {
    void pick(Promise.resolve([ONE, TWO]));
    const input = QuickInput.visible!;
    expect(input.items).toEqual([]);
    await Promise.resolve();
    expect(input).toMatchObject({ busy: false, items: [ONE, TWO] });
  });

  it("leaves the highlight to VS Code if the user types while it loads", async () => {
    void pick(Promise.resolve([ONE, TWO]));
    const input = QuickInput.visible!;
    input.value = "on";
    await Promise.resolve();
    expect(input).toMatchObject({ items: [ONE, TWO], activeItems: [] });
  });

  it("keeps all rows if it can't be filtered", async () => {
    void panel.pick({
      title: "List",
      placeholder: "",
      items: [ONE],
      canFilter: false,
    });
    expect(QuickInput.visible).toMatchObject({
      sortByLabel: false,
      items: [{ ...ONE, alwaysShow: true }],
    });
  });

  it("doesn't close what another command shows", async () => {
    const first = pick();
    const second = panel.input({ title: "Other", prompt: "" });
    const input = QuickInput.visible!;
    expect(await first).toBeUndefined();
    await closing();
    expect(QuickInput.visible).toBe(input);
    input.accepted.fire();
    expect(await second).toBe("");
  });

  it("closes a step that can't load", async () => {
    await expect(pick(Promise.reject(new Error("away")))).rejects.toThrow("away");
    await closing();
    expect(QuickInput.visible).toBeUndefined();
  });

  it("fills in a text once it is loaded, unless the user was faster", async () => {
    const ask = async () =>
      panel.input({
        title: "Token",
        prompt: "",
        value: Promise.resolve("old"),
      });
    const first = ask();
    const box = QuickInput.visible!;
    box.accepted.fire();
    expect(box.busy).toBe(true);
    await Promise.resolve();
    expect(box).toMatchObject({ busy: false, value: "old", valueSelection: [0, 3] });
    box.accepted.fire();
    expect(await first).toBe("old");
    void ask();
    QuickInput.visible!.value = "new";
    await Promise.resolve();
    expect(QuickInput.visible).toMatchObject({ busy: false, value: "new" });
  });

  it("accepts a text with a warning, but not one with an error", async () => {
    const answer = panel.input({
      title: "Address",
      prompt: "",
      value: "nonsense",
      validate: checkUrl,
    });
    const box = QuickInput.visible!;
    expect(box.validationMessage).toBe("Enter a valid URL.");
    box.accepted.fire();
    box.value = "http://example.com";
    box.changed.fire(box.value);
    expect(box.validationMessage).toMatchObject({ severity: 2 });
    box.accepted.fire();
    expect(await answer).toBe("http://example.com");
  });
});

describe("the check of a token", () => {
  it.each(["omp_12…89", "••••••", "omp_\u200b1289", "omp_12\n89", "omp_12\u007f89"])("refuses %j", (token) => {
    expect(checkToken(token)).toContain("can't be sent");
  });

  it.each(["", "omp_1289", " omp_1289\n", "omp 12\t89", "omp_é"])("accepts %j", (token) => {
    expect(checkToken(token)).toBeUndefined();
  });
});

describe("the commands", () => {
  let gateway: MockGateway;
  let client: ReturnType<typeof createClient>;
  let registered: Map<string, () => Promise<void>>;
  let context: Map<string, unknown>;
  let openWhileSaving: Array<QuickInput | undefined>;
  const showLogs = vi.fn();

  beforeEach(async () => {
    settings.clear();
    workspaceSettings.clear();
    openWhileSaving = [];
    gateway = await startGateway();
    client = createClient(gateway.url, TOKEN);
    await client.models();
    const extensionSettings = new ExtensionSettings();
    const endpoint = new StoredGatewayEndpoint(
      {
        secrets: {
          onDidChange: () => ({ dispose() {} }),
          get: async () => undefined,
          store: async () => {
            await closing();
            openWhileSaving.push(QuickInput.visible);
            throw new Error("The keyring is locked.");
          },
        },
      } as never,
      extensionSettings,
    );
    registered = new Map();
    vi.spyOn(commands, "registerCommand").mockImplementation((id, callback) => {
      registered.set(id, callback);
      return { dispose() {} };
    });
    context = new Map();
    vi.spyOn(commands, "executeCommand").mockImplementation(async (id, ...args) =>
      id === "setContext" ? void context.set(args[0], args[1]) : registered.get(id)!(),
    );
    const setup = new GatewaySetup({} as never, endpoint, client.connection, client.quotas);
    const wizard = new ManagementWizard(
      new Panel(),
      extensionSettings,
      endpoint,
      setup,
      client.connection,
      client.registry,
      client.utilityModels,
      client.quotas,
      client.store,
    );
    new Commands(wizard, setup, client.connection, { error() {}, show: showLogs } as never).register();
    QuickInput.visible = undefined;
  });

  afterEach(async () => {
    client.dispose();
    await gateway.stop();
  });

  /**
   * Runs a command with these answers, and returns the steps it showed. At the end,
   * nothing may be left on screen.
   */
  const run = async (command: CommandId, ...answers: Answer[]) => {
    const user = scriptedUser();
    user.answers.push(...answers);
    await registered.get(command)!();
    await closing();
    expect(QuickInput.visible).toBeUndefined();
    return user;
  };

  it("are the ones in package.json", () => {
    const listed = manifest.contributes.commands.map((entry) => entry.command);
    expect([...registered.keys()].sort()).toEqual(listed.sort());
  });

  it("come back to the menu from every entry that asks something", async () => {
    const entries = ["Configure", "Set Gateway Token", "Show Quotas", "Check Saved Thinking", "Set Utility Models"];
    const { steps, shown } = await run(
      CommandId.Manage,
      ...entries.flatMap((entry) => [entry, GO_BACK] as const),
      ...(["Set Utility Models", "Utility Model", GO_BACK, GO_BACK] as const),
    );
    expect(steps).toEqual([
      "OMP Chat Provider",
      "← OMP Gateway URL",
      "OMP Chat Provider",
      "← OMP Gateway Token",
      "OMP Chat Provider",
      "← OMP Quotas",
      "OMP Chat Provider",
      "← Check Saved Thinking",
      "OMP Chat Provider",
      "← Set Utility Models",
      "OMP Chat Provider",
      "← Set Utility Models",
      "← Set Utility Model",
      "← Set Utility Models",
      "OMP Chat Provider",
    ]);
    expect(shown.at(-1)!.activeItems[0].label).toContain("Set Utility Models");
  });

  it("tell in the menu whether the gateway is connected", async () => {
    const status = async () => {
      const { shown } = await run(CommandId.Manage);
      return shown[0]!.placeholder;
    };

    expect(await status()).toMatch(/^1 chat models from http/);
    client.reconnect();
    expect(await status()).toMatch(/^Connecting to http/);
    await gateway.stop();
    await client.connection.reconnect();
    expect(await status()).toMatch(/^Error: Cannot reach/);
  });

  it("offer to connect again first, but only while the gateway can't be reached", async () => {
    const labels = async () => {
      const { shown } = await run(CommandId.Manage);
      return shown[0]!.items.map((item) => item.label.replace(/^\S+ /, ""));
    };

    const usual = await labels();
    expect(usual).toContain("Refresh Models");
    client.endpoint.token = undefined;
    await client.connection.reconnect();
    expect(await labels()).toEqual(usual);

    client.endpoint.token = TOKEN;
    await gateway.stop();
    await client.connection.reconnect();
    const others = usual.filter((label) => label !== "Refresh Models");
    expect(await labels()).toEqual(["Retry Connection", ...others]);

    gateway = await startGateway();
    client.endpoint.url = gateway.url;
    const show = vi.spyOn(window, "showInformationMessage");
    await run(CommandId.Manage, "Retry Connection");
    expect(show).toHaveBeenLastCalledWith("OMP gateway connected: 1 chat models.");
    expect(await labels()).toEqual(usual);
  });

  it("are Refresh Models or Retry Connection in the Command Palette, as in the menu", async () => {
    const visible = () =>
      manifest.contributes.menus.commandPalette
        .filter((entry) => context.get(entry.when.replace("!", "")) === !entry.when.startsWith("!"))
        .map((entry) => entry.command);

    expect(visible()).toEqual([CommandId.RefreshModels]);
    client.endpoint.token = undefined;
    await client.connection.reconnect();
    expect(visible()).toEqual([CommandId.RefreshModels]);

    client.endpoint.token = TOKEN;
    const getUrl = vi.spyOn(client.endpoint, "getUrl").mockImplementation(() => {
      throw new GatewayUrlError();
    });
    await client.connection.reconnect();
    expect(visible()).toEqual([CommandId.RefreshModels]);

    getUrl.mockRestore();
    await gateway.stop();
    await client.connection.reconnect();
    expect(visible()).toEqual([CommandId.RetryConnection]);

    gateway = await startGateway();
    client.endpoint.url = gateway.url;
    await registered.get(CommandId.RetryConnection)!();
    expect(visible()).toEqual([CommandId.RefreshModels]);
  });

  describe("and the quotas", () => {
    const requestsTo = (route: string) => gateway.requests.filter((request) => request.path === route).length;
    const reads = () => requestsTo("/v1/usage");

    // Every test starts after the first read, and with one attempt to connect.
    beforeEach(async () => {
      await vi.waitFor(() => expect(client.quotas.state).toBe("current"));
    });

    it.each([CommandId.RefreshModels, CommandId.RetryConnection])(
      "read them at once with %s, however recent they are",
      async (command) => {
        // Connecting alone leaves them as they are for 5 minutes.
        await client.connection.reconnect();
        await client.quotas["task"]["running"];
        expect(reads()).toBe(1);

        await registered.get(command)!();
        await client.quotas["task"]["running"];
        expect(reads()).toBe(2);

        // If they are due anyway, they are still read only once.
        client.quotas["dueAt"] = 0;
        await registered.get(command)!();
        await client.quotas["task"]["running"];
        expect(reads()).toBe(3);
      },
    );

    it("say that the gateway is connected without waiting for them", async () => {
      const show = vi.spyOn(window, "showInformationMessage").mockClear();
      const refresh = vi.spyOn(client.quotas, "refresh").mockReturnValue(new Promise(() => {}));
      await registered.get(CommandId.RefreshModels)!();
      expect(refresh).toHaveBeenCalledOnce();
      expect(show).toHaveBeenCalledExactlyOnceWith("OMP gateway connected: 1 chat models.");
    });

    it("try to connect only once, and don't read them if that fails", async () => {
      gateway.version = "away";
      await registered.get(CommandId.RetryConnection)!();
      await client.quotas["task"]["running"];
      expect(client.connection.state).toBe("failed");
      expect(requestsTo("/healthz")).toBe(2);
      expect(reads()).toBe(1);
    });

    it("don't read them if the extension stops while Refresh Models connects", async () => {
      client.log.logLevel = 2;
      gateway.hold = new Promise(() => {});
      const refreshing = registered.get(CommandId.RefreshModels)!();
      await vi.waitFor(() => expect(requestsTo("/healthz")).toBe(2));
      const logged = client.logs.length;

      client.dispose();
      await refreshing;
      await client.quotas["task"]["running"];
      expect(reads()).toBe(1);
      expect(client.logs).toHaveLength(logged);
    });
  });

  it("end when an entry is cancelled", async () => {
    const { steps } = await run(CommandId.Manage, "Set Gateway Token", undefined);
    expect(steps).toHaveLength(2);
  });

  it("close the panel while they save, and show an error if that fails", async () => {
    const show = vi.spyOn(window, "showErrorMessage");
    await run(CommandId.SetToken, "secret");
    await run(CommandId.Manage, "Set Gateway Token", "secret");
    expect(show.mock.calls).toEqual([["The keyring is locked."], ["The keyring is locked."]]);
    expect(openWhileSaving).toEqual([undefined, undefined]);
  });

  it("don't save a token that can't be sent", async () => {
    QuickInput.onShow = undefined;
    const running = registered.get(CommandId.SetToken)!();
    const box = QuickInput.visible!;
    await vi.waitFor(() => expect(box.busy).toBe(false));
    box.value = "omp_12…89";
    box.accepted.fire();
    await closing();
    expect(QuickInput.visible).toBe(box);
    expect(box.validationMessage).toContain("can't be sent");

    box.hidden.fire();
    await running;
    expect(openWhileSaving).toEqual([]);
  });

  it("run from the menu", async () => {
    await run(CommandId.Manage, "Show Logs");
    expect(showLogs).toHaveBeenCalledOnce();
    await run(CommandId.Manage, "Set Utility Models", "Utility Small Model", MODEL.name, "Low");
    expect(settings.get("chat.utilitySmallModel")).toContain(":utility-low");
    await run(CommandId.Manage, "Configure", "http://localhost:1", "secret");
    expect(settings.get("ompChatProvider.gatewayUrl")).toBe("http://localhost:1");
  });

  it("go back to the same utility model, and from the effort to the same model", async () => {
    const answers = ["Utility Model", GO_BACK, "Utility Model", MODEL.name, GO_BACK, MODEL.name, "Low"] as const;
    const { steps, shown } = await run(CommandId.SetUtilityModels, ...answers);
    expect(steps).toEqual([
      "Set Utility Models",
      "← Set Utility Model",
      "Set Utility Models",
      "← Set Utility Model",
      "← Set Utility Thinking Effort",
      "← Set Utility Model",
      "← Set Utility Thinking Effort",
    ]);
    expect(shown[2]!.activeItems[0].label).toBe("Utility Model");
    expect(shown[5]!.activeItems[0].label).toBe(MODEL.name);
    expect(shown[5]!.items).toContain(shown[5]!.activeItems[0]);
    expect(settings.get("chat.utilityModel")).toBe(`omp-chat-provider/${MODEL.provider}/${MODEL.id}:utility-low`);
  });

  it("set the two utility models separately", async () => {
    const show = vi.spyOn(window, "showInformationMessage");
    const low = `omp-chat-provider/${MODEL.provider}/${MODEL.id}:utility-low`;
    const high = `omp-chat-provider/${MODEL.provider}/${MODEL.id}:utility-high`;
    await run(CommandId.SetUtilityModels, "Utility Small Model", MODEL.name, "Low");
    expect(settings.get("chat.utilitySmallModel")).toBe(low);
    expect(settings.has("chat.utilityModel")).toBe(false);
    expect(show.mock.lastCall![0]).toMatch(/^VS Code now uses .*commit messages/);

    await run(CommandId.SetUtilityModels, "Utility Model", MODEL.name, "High");
    expect(settings.get("chat.utilitySmallModel")).toBe(low);
    expect(settings.get("chat.utilityModel")).toBe(high);
    expect(show.mock.lastCall![0]).toMatch(/^VS Code now uses .*Search with AI/);
  });

  it.each([
    ["Utility Small Model", /small, fast model for .*commit messages/, "chat.utilitySmallModel"],
    ["Utility Model", /a model for .*Search with AI/, "chat.utilityModel"],
  ])("skip the effort for the %s if the model has none to choose from", async (name, placeholder, setting) => {
    gateway.models = [{ ...MODEL, reasoning: false, thinking: undefined }];
    await client.connection.reconnect();
    const { steps, shown } = await run(CommandId.SetUtilityModels, name, MODEL.name);
    expect(steps).toEqual(["Set Utility Models", `← Set ${name}`]);
    expect(shown[1]!.placeholder).toMatch(placeholder);
    expect([...settings]).toEqual([[setting, "omp-chat-provider/anthropic/claude-test"]]);
  });

  it("show which utility models are set", async () => {
    const descriptions = async (small: unknown, other: unknown) => {
      settings.set("chat.utilitySmallModel", small);
      settings.set("chat.utilityModel", other);
      const { shown } = await run(CommandId.SetUtilityModels);
      return shown[0]!.items.map((item) => item.description);
    };

    const id = `omp-chat-provider/${MODEL.provider}/${MODEL.id}`;
    expect(await descriptions("", 7)).toEqual(["Not set", "Not set"]);
    expect(await descriptions(id, `${id}:utility-low`)).toEqual([MODEL.name, `${MODEL.name} (Low)`]);
    // Another extension's model, and an effort that the model no longer has.
    const unknown = ["other/model", `${id}:utility-gone`] as const;
    expect(await descriptions(...unknown)).toEqual(unknown);
  });

  it.each([
    ["Utility Small Model", "chat.utilitySmallModel"],
    ["Utility Model", "chat.utilityModel"],
  ])("highlight the model and the effort that are set as the %s", async (name, setting) => {
    gateway.models = ["model", "model-2", "model-3"].map((id) => ({ ...MODEL, id: id, name: id }));
    await client.connection.reconnect();
    const highlighted = async (entry: string) => {
      settings.set(setting, entry);
      const { shown } = await run(CommandId.SetUtilityModels, name, "model-2");
      return shown.slice(1).map((step) => step.activeItems[0]?.label);
    };

    const id = `omp-chat-provider/${MODEL.provider}/model-2`;
    expect(await highlighted(`${id}:utility-high`)).toEqual(["model-2", "High"]);
    expect(await highlighted(id)).toEqual(["model-2", undefined]);
    expect(await highlighted(`omp-chat-provider/${MODEL.provider}/model-3:utility-high`)).toEqual([
      "model-3",
      undefined,
    ]);
    expect(await highlighted("other/model-2")).toEqual([undefined, undefined]);
    expect(await highlighted("")).toEqual([undefined, undefined]);
  });

  it("unset a utility model", async () => {
    const show = vi.spyOn(window, "showInformationMessage");
    settings.set("chat.utilitySmallModel", "other/model");
    settings.set("chat.utilityModel", `omp-chat-provider/${MODEL.provider}/${MODEL.id}:utility-low`);
    const { shown } = await run(CommandId.SetUtilityModels, "Utility Model", "Unset Model");
    expect(shown[1]!.items.map((item) => item.label)).toEqual(["$(circle-slash) Unset Model", MODEL.name]);
    expect([...settings]).toEqual([["chat.utilitySmallModel", "other/model"]]);
    expect(show.mock.lastCall![0]).toBe("The Utility Model is no longer set.");

    const again = await run(CommandId.SetUtilityModels, "Utility Model");
    expect(again.shown[1]!.items.map((item) => item.label)).toEqual([MODEL.name]);
    await run(CommandId.SetUtilityModels, "Utility Small Model", "Unset Model");
    expect(settings.size).toBe(0);
  });

  it("say if the workspace has its own utility model", async () => {
    const show = vi.spyOn(window, "showInformationMessage").mockClear();
    const warn = vi.spyOn(window, "showWarningMessage").mockClear();
    const entry = `omp-chat-provider/${MODEL.provider}/${MODEL.id}:utility-low`;
    workspaceSettings.set("chat.utilityModel", entry);
    const { shown } = await run(CommandId.SetUtilityModels, "Utility Model", MODEL.name, "High");
    expect(shown[0]!.items[1].description).toBe(`${MODEL.name} (Low)`);
    expect(settings.get("chat.utilityModel")).toBe(entry.replace("low", "high"));
    await run(CommandId.SetUtilityModels, "Utility Model", "Unset Model");
    expect(settings.size).toBe(0);
    expect(show).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.lastCall![0]).toMatch(/^This only affects your user settings\. The Utility Model is also set/);

    await run(CommandId.SetUtilityModels, "Utility Model", MODEL.name, "Low");
    expect(show.mock.lastCall![0]).toContain("VS Code now uses");
  });

  it("offer to unset a utility model only if the user's settings have one", async () => {
    const first = async () => {
      const { shown } = await run(CommandId.SetUtilityModels, "Utility Model");
      return shown[1]!.items[0].label;
    };

    workspaceSettings.set("chat.utilityModel", "other/model");
    expect(await first()).toBe(MODEL.name);
    settings.set("chat.utilityModel", "other/model");
    workspaceSettings.set("chat.utilityModel", "");
    expect(await first()).toContain("Unset Model");
  });

  it("show how much thinking is saved, and delete it only if that is picked", async () => {
    const clear = vi.spyOn(client.store, "clear").mockResolvedValue();
    const show = vi.spyOn(window, "showInformationMessage");
    const { shown } = await run(CommandId.Manage, "Check Saved Thinking", "Keep Saved Thinking");
    expect(shown[1]!.items[0]!.label).toBe("$(check) Keep Saved Thinking");
    // Otherwise typing could highlight the other row, so that Enter deletes.
    expect(shown[1]).toMatchObject({ sortByLabel: false });
    expect(clear).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();

    clear.mockRejectedValueOnce(new Error("Try again."));
    const showError = vi.spyOn(window, "showErrorMessage");
    await run(CommandId.CheckThinking, "Clear Saved Thinking");
    expect(showError).toHaveBeenLastCalledWith("Try again.");
    expect(show).not.toHaveBeenCalled();

    await run(CommandId.CheckThinking, "Clear Saved Thinking");
    expect(clear).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenLastCalledWith("The saved thinking was cleared.");
  });

  it.each([
    [undefined, "Unknown size"],
    [0, "0 KB"],
    [1, "1 KB"],
    [999_000, "999 KB"],
    [999_001, "1.0 MB"],
    [38_249_000, "38.2 MB"],
  ])("show %s bytes of saved thinking as %s", async (bytes, text) => {
    vi.spyOn(client.store, "measure").mockResolvedValue(bytes);
    const { shown } = await run(CommandId.CheckThinking, "Keep Saved Thinking");
    expect(shown[0]!.items[0]!.description).toBe(text);
  });

  it("explain why there are no models to choose from", async () => {
    gateway.models = [];
    await client.connection.reconnect();
    const detail = async () => {
      const { shown } = await run(CommandId.SetUtilityModels, "Utility Model", "No OMP models");
      return shown[1]!.items[0].detail;
    };

    expect(await detail()).toBe("The gateway has no models for chats.");
    await gateway.stop();
    await client.connection.reconnect();
    expect(await detail()).toContain("Cannot reach");
    expect(settings.size).toBe(0);
  });
});
