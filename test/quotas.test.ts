import type { MockGateway } from "./support/gateway.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { moment } from "../src/quota/format.ts";
import { createClient } from "./support/client.ts";
import { replyEvents, startGateway, TOKEN } from "./support/gateway.ts";
import { user } from "./support/harness.ts";
import { commands, window } from "./support/vscode.ts";

const HOUR = 60 * 60_000;

const limit = (label: string, amount: object, extra: object = {}) => ({
  id: label,
  label: label,
  scope: { provider: "anthropic" },
  amount: { unit: "percent", ...amount },
  ...extra,
});

const REPORT = {
  provider: "anthropic",
  fetchedAt: 1,
  metadata: { email: "me_too@example.com", subscriptionPlan: "Max 20x" },
  limits: [
    limit(
      "Claude 5 Hour",
      { usedFraction: 0.62 },
      { window: { id: "5h", label: "5 Hour", resetsAt: Date.now() + HOUR } },
    ),
    limit("Claude", { used: 995, limit: 1000, unit: "requests" }, { window: { id: "7d", label: "7 Day" } }),
  ],
};

describe("quotas and the status bar", () => {
  let gateway: MockGateway;
  let client: ReturnType<typeof createClient>;

  beforeEach(async () => {
    gateway = await startGateway();
    gateway.reports = [REPORT];
    client = createClient(gateway.url, TOKEN);
  });

  afterEach(async () => {
    vi.useRealTimers();
    client.dispose();
    await gateway.stop();
  });

  const reads = () => gateway.requests.filter(({ path }) => path === "/v1/usage").length;
  const tooltip = () => (client.statusBar["item"].tooltip as { value: string }).value;

  /**
   * Connects and waits for the quotas, which are read in the background.
   */
  const connect = async () => {
    await client.models();
    await vi.waitFor(() => expect(client.quotas.updatedAt ?? client.quotas.error).toBeDefined());
  };

  const list = async (pick?: string) => {
    let items: any[] = [];

    vi.spyOn(window, "showQuickPick").mockImplementationOnce(async (promise) => {
      items = await promise;
      return items.find(({ label }) => label.includes(pick));
    });

    await client.statusBar.showList();
    return items;
  };

  describe("status bar", () => {
    it("shows only the name, and the quotas of every account when pointed at", async () => {
      gateway.reports = [
        {
          ...REPORT,
          provider: "openai-codex",
          metadata: { planType: "plus" },
        },
        REPORT,
      ];
      expect(tooltip()).toContain("Reading the quotas");
      await connect();
      expect(client.statusBar["item"]).toMatchObject({
        text: "OMP Chat Provider",
        command: "ompChatProvider.showQuotas",
      });
      const rows = tooltip()
        .split("\n")
        .filter((line) => line.startsWith("| ") && !line.startsWith("| | ") && !line.startsWith("| :"));
      expect(rows[0]).toBe("| **anthropic · me\\_too@example\\.com · Max 20x** | | | |");
      expect(rows[1]).toMatch(
        /^\| Claude 5 Hour&nbsp;&nbsp; \| ██████░░░░&nbsp;&nbsp; \| 62% used&nbsp;&nbsp; \| resets .+ \|$/,
      );
      expect(rows[2]).toBe("| Claude \\(7 Day\\)&nbsp;&nbsp; | █████████░&nbsp;&nbsp; | 99% used&nbsp;&nbsp; |  |");
      expect(rows[3]).toBe("| **openai\\-codex · plus** | | | |");
    });

    it("lists the same on a click, with fresh numbers and a way to the other commands", async () => {
      await connect();
      gateway.reports = [
        {
          ...REPORT,
          notes: ["Estimated"],
          limits: [limit("Claude 5 Hour", { usedFraction: 0.7 }, { notes: ["Extra"] })],
        },
      ];
      const execute = vi.spyOn(commands, "executeCommand");
      const items = await list("Manage OMP");
      expect(items).toMatchObject([
        {
          label: "anthropic · me_too@example.com · Max 20x",
          kind: -1,
        },
        {
          label: "Claude 5 Hour",
          description: "70% used",
          detail: "███████░░░  Extra",
        },
        { label: "$(info) Estimated" },
        { kind: -1 },
        { command: "ompChatProvider.manage" },
      ]);
      expect(execute).toHaveBeenCalledWith("ompChatProvider.manage");
      expect(tooltip()).toContain("70% used");
    });

    it("shows saved resets below the limits of their account", async () => {
      const expiresAt = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
      gateway.reports = [
        {
          ...REPORT,
          resetCredits: {
            availableCount: 2,
            redeemableCount: 1,
            credits: [
              { expiresAt: expiresAt(24 * 30), remainingCount: 1 },
              { expiresAt: expiresAt(2), remainingCount: 1 },
              { expiresAt: expiresAt(1), remainingCount: 0 },
              { expiresAt: expiresAt(1), status: "redeemed" },
              { expiresAt: expiresAt(-1) },
              { expiresAt: "soon" },
              null,
            ],
          },
        },
      ];
      await connect();
      const next = moment(Date.now() + 2 * HOUR);
      const row = tooltip()
        .split("\n")
        .findIndex((line) =>
          line.startsWith("| 2 saved resets&nbsp;&nbsp; | &nbsp;&nbsp; | 1 usable now&nbsp;&nbsp; |"),
        );
      expect(tooltip().split("\n")[row]).toContain("next expires");
      expect(tooltip().split("\n")[row - 1]).toContain("Claude \\(7 Day\\)");
      expect((await list())[3]).toMatchObject({
        label: "2 saved resets",
        description: `1 usable now · next expires ${next}`,
        detail: "To use one, run `omp usage reset` in a terminal.",
      });
    });

    it.each([
      [{ availableCount: 1 }, "1 saved reset", "usable now"],
      [{ availableCount: 3, redeemableCount: 3 }, "3 saved resets", "usable now"],
      [{ availableCount: 2, redeemableCount: 0, credits: "?" }, "2 saved resets", "not usable now"],
      [{ availableCount: 0, redeemableCount: 0, credits: [] }, undefined, undefined],
      [{ availableCount: "2" }, undefined, undefined],
      [undefined, undefined, undefined],
    ])("describes the saved resets %j", async (resetCredits, label, description) => {
      gateway.reports = [{ ...REPORT, resetCredits: resetCredits }];
      const item = (await list()).find((entry) => entry.label.includes("saved reset"));
      expect(item?.label).toBe(label);
      expect(item?.description).toBe(description);
      expect(tooltip().includes("saved reset")).toBe(label !== undefined);
    });

    it("says when there is nothing to show", async () => {
      gateway.reports = [];
      await connect();
      expect(tooltip()).toContain("OMP reports no quotas for your accounts.");
      expect((await list())[0].label).toBe("OMP reports no quotas for your accounts.");
    });

    it("explains why the quotas are missing, and keeps the last ones", async () => {
      await connect();
      await gateway.stop();
      const items = await list();
      expect(items[0]).toMatchObject({ label: "$(warning) Quotas are not up to date" });
      expect(items[0].detail).toContain("omp auth-gateway serve");
      expect(tooltip()).toContain("62% used");
    });
  });

  describe("quotas", () => {
    it.each([
      [{ usedFraction: 1.2 }, "120% used"],
      [{ usedFraction: 0.001 }, "<1% used"],
      [{ usedFraction: 0 }, "0% used"],
      [{ used: 40 }, "40% used"],
      [{ remainingFraction: 0.25 }, "75% used"],
      [{ unit: "usd", remaining: 9.2 }, "$9.20 left"],
      [{ unit: "usd", used: 1.5 }, "$1.50 used"],
      [{ unit: "credits", remaining: 1200 }, "1.2K credits left"],
      [{ unit: "tokens" }, "Unknown"],
    ])("describes %j", async (amount, text) => {
      gateway.reports = [{ ...REPORT, limits: [limit("Any", amount)] }];
      expect((await list())[1].description).toBe(text);
    });

    it("skips what it does not understand, and shows a shared quota once", async () => {
      const shared = { scope: { provider: "anthropic", sharedGroup: "pool", tier: "Pro" } };
      gateway.reports = [
        null,
        { provider: "broken" },
        {
          ...REPORT,
          limits: [
            5,
            { label: "No amount", scope: {} },
            limit("A", { used: 1 }, shared),
            limit("B", { used: 1 }, shared),
          ],
        },
      ];
      await connect();
      expect(client.quotas.accounts.map(({ limits }) => limits.map(({ label }) => label))).toEqual([["A"]]);
      expect(tooltip()).toContain("A \\(Pro\\)");
      expect(client.logs.at(-1)).toContain("Skipped 4 quotas");
    });

    it("are read again after a reply, but at most every five minutes", async () => {
      const [model] = await client.models();
      await vi.waitFor(() => expect(client.quotas.updatedAt).toBeDefined());
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date"],
        now: Date.now(),
      });

      for (let turn = 0; turn < 2; turn++) {
        gateway.replies = [{ events: replyEvents([{ type: "text", text: "ok" }]) }];
        await client.chat(model!, [user("Hi")]);
      }

      vi.advanceTimersByTime(4 * 60_000);
      expect(client.quotas["pending"]).toBeUndefined();
      vi.advanceTimersByTime(60_000);
      vi.useRealTimers();
      await client.quotas["pending"];
      expect(reads()).toBe(2);
    });

    it("are not asked for again right after a failure, except by the user", async () => {
      gateway.reports = undefined as never;
      const [model] = await client.models();
      await vi.waitFor(() => expect(client.quotas.error).toBeDefined());
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date"],
        now: Date.now(),
      });

      for (let turn = 0; turn < 3; turn++) {
        gateway.replies = [{ events: replyEvents([{ type: "text", text: "ok" }]) }];
        await client.chat(model!, [user("Hi")]);
        await client.quotas["pending"];
      }

      expect(reads()).toBe(1);
      await client.quotas.refresh();
      expect(reads()).toBe(2);
      client.quotas.requestUpdate();
      vi.advanceTimersByTime(60_000);
      await client.quotas["pending"];
      expect(reads()).toBe(3);
    });

    it("are forgotten together with the gateway they came from", async () => {
      await connect();
      const late = client.quotas.refresh();
      client.registry.reset();
      await late;
      expect(client.quotas.accounts).toEqual([]);
      expect(client.quotas.updatedAt).toBeUndefined();
    });

    it("do not break the chat when the gateway cannot report them", async () => {
      gateway.reports = undefined as never;
      const [model] = await client.models();
      await vi.waitFor(() => expect(client.quotas.error).toBeDefined());
      expect(tooltip()).toContain("unknown format");
      gateway.replies = [{ events: replyEvents([{ type: "text", text: "ok" }]) }];
      expect(await client.chat(model!, [user("Hi")])).not.toHaveLength(0);
    });
  });
});
