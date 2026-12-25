import type { MockGateway } from "./support/gateway.ts";
import type { Answer } from "./support/user.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands } from "vscode";
import manifest from "../package.json" with { type: "json" };
import { CommandId } from "../src/extension/commandId.ts";
import { Commands } from "../src/extension/commands.ts";
import { GatewaySetup } from "../src/extension/gatewaySetup.ts";
import { Panel } from "../src/wizard/panel.ts";
import { ManagementWizard } from "../src/wizard/managementWizard.ts";
import { checkUrl, ConnectionSettings } from "../src/extension/settings.ts";
import { createClient } from "./support/client.ts";
import { MODEL, startGateway, TOKEN } from "./support/gateway.ts";
import { scriptedUser } from "./support/user.ts";
import { QuickInput, settings } from "./support/vscode.ts";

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
    });

  const accept = (input: QuickInput, item: unknown) => {
    input.selectedItems = [item];
    input.accepted.fire();
  };

  it("returns the picked row, and stays open for the next step", async () => {
    const answer = pick();
    const first = QuickInput.visible!;
    accept(first, ONE);
    expect(await answer).toBe(ONE);
    expect(QuickInput.visible).toBe(first);

    const next = pick();
    expect(QuickInput.visible).not.toBe(first);
    accept(QuickInput.visible!, TWO);
    expect(await next).toBe(TWO);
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

describe("the commands", () => {
  let gateway: MockGateway;
  let client: ReturnType<typeof createClient>;
  let registered: Map<string, () => Promise<void>>;
  let openWhileSaving: Array<QuickInput | undefined>;
  const showLogs = vi.fn();

  beforeEach(async () => {
    settings.clear();
    openWhileSaving = [];
    gateway = await startGateway();
    client = createClient(gateway.url, TOKEN);
    await client.models();
    const connection = new ConnectionSettings({
      secrets: {
        get: async () => undefined,
        store: async () => {
          await closing();
          openWhileSaving.push(QuickInput.visible);
        },
      },
    } as never);
    registered = new Map();
    vi.spyOn(commands, "registerCommand").mockImplementation((id, callback) => {
      registered.set(id, callback);
      return { dispose() {} };
    });
    vi.spyOn(commands, "executeCommand").mockImplementation(async (id) => registered.get(id)!());
    const setup = new GatewaySetup({} as never, connection, client.registry);
    const wizard = new ManagementWizard(
      new Panel(),
      connection,
      setup,
      client.registry,
      client.utilityModels,
      client.quotas,
    );
    new Commands(wizard, setup, { show: showLogs } as never).register();
    QuickInput.visible = undefined;
  });

  afterEach(async () => {
    client.dispose();
    await gateway.stop();
  });

  /**
   * Runs a command with these answers, and returns the steps it showed. At the end, nothing
   * may be left on screen.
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
    const listed = manifest.contributes.commands.map(({ command }) => command);
    expect([...registered.keys()].sort()).toEqual(listed.sort());
  });

  it("end when an entry is cancelled", async () => {
    const { steps } = await run(CommandId.Manage, "Set Gateway Token", undefined);
    expect(steps).toHaveLength(2);
  });

  it("close the panel while they save", async () => {
    await run(CommandId.SetToken, "secret");
    await run(CommandId.Manage, "Set Gateway Token", "secret");
    expect(openWhileSaving).toEqual([undefined, undefined]);
  });

  it("run from the menu", async () => {
    await run(CommandId.Manage, "Show Logs");
    expect(showLogs).toHaveBeenCalledOnce();
    await run(CommandId.Manage, "Set Utility Model", MODEL.name, "Low");
    expect(settings.get("chat.utilityModel")).toContain(":utility-low");
    await run(CommandId.Manage, "Configure", "http://localhost:1", "secret");
    expect(settings.get("ompChatProvider.gatewayUrl")).toBe("http://localhost:1");
  });

  it("ask for a model and its effort", async () => {
    const { steps } = await run(CommandId.SetUtilityModel, MODEL.name, "Low");
    expect(steps).toEqual(["Set Utility Model", "Set Utility Thinking Effort"]);
    expect(settings.get("chat.utilityModel")).toBe(`omp/${MODEL.provider}/${MODEL.id}:utility-low`);
  });

  it("go on from the quotas to the menu", async () => {
    const { steps } = await run(CommandId.ShowQuotas, "Manage OMP");
    expect(steps).toEqual(["OMP Quotas", "OMP Chat Provider"]);
  });

  it("explain why there are no models to choose from", async () => {
    gateway.models = [];
    await client.registry.refresh(true);
    await run(CommandId.SetUtilityModel, "No OMP models");
    expect(settings.size).toBe(0);
  });
});
