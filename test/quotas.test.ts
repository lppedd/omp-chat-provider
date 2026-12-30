import type { MockGateway } from "./support/gateway.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noticeTable, sortNotices } from "../src/extension/noticeTable.ts";
import { GatewayClient } from "../src/gateway/client.ts";
import { GatewayUrlError } from "../src/gateway/errors.ts";
import { parseUsage } from "../src/gateway/usage.ts";
import { moment, timeZone } from "../src/time.ts";
import { Panel } from "../src/wizard/panel.ts";
import { ManagementWizard } from "../src/wizard/managementWizard.ts";
import { createClient } from "./support/client.ts";
import { replyEvents, startGateway, textReply, TOKEN } from "./support/gateway.ts";
import { user } from "./support/harness.ts";
import { scriptedUser } from "./support/user.ts";

const HOUR = 60 * 60_000;

/**
 * The time at which every test here starts. With the real one, a test could fail because
 * a minute ends while it runs, or because daylight saving time is about to begin or end,
 * which adds the time zone to some texts.
 */
const NOW = Date.parse("2026-12-24T12:53:00Z");

const limit = (label: string, amount: object, extra: object = {}) => ({
  id: label,
  label: label,
  scope: { provider: "anthropic" },
  amount: { unit: "percent", ...amount },
  ...extra,
});

const REPORT = {
  provider: "anthropic",
  fetchedAt: NOW,
  metadata: { email: "me_too@example.com", subscriptionPlan: "Max 20x" },
  limits: [
    limit("Claude 5 Hour", { usedFraction: 0.62 }, { window: { id: "5h", label: "5 Hour", resetsAt: NOW + HOUR } }),
    limit("Claude", { used: 995, limit: 1000, unit: "requests" }, { window: { id: "7d", label: "7 Day" } }),
  ],
};

describe("quotas and the status bar", () => {
  let gateway: MockGateway;
  let client: ReturnType<typeof createClient>;

  beforeEach(async () => {
    // This replaces only the date. Timers stay real, because the connection needs them.
    vi.setSystemTime(NOW);
    gateway = await startGateway();
    gateway.reports = [REPORT];
    client = createClient(gateway.url, TOKEN);
  });

  afterEach(async () => {
    vi.useRealTimers();
    client.dispose();
    await gateway.stop();
  });

  /**
   * Stops the time at `NOW`, so that a test decides when it passes.
   */
  const fakeTimers = () =>
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date"],
      now: NOW,
    });

  const reads = () => gateway.requests.filter((request) => request.path === "/v1/usage").length;
  const tooltip = () => (client.statusBar["item"].tooltip as { value: string }).value;

  /**
   * The texts in the cells of the tooltip's tables, row by row, without the empty rows
   * between accounts. Each part of a bar is written as its color and width, and the empty
   * table that keeps its cell wide enough is left out.
   */
  const rows = () => {
    const text = tooltip()
      .replace(/<span style="background-color:(.*?);.*?<table width="(\d+)" height="\d+"><\/table><\/span>/g, "[$1 $2]")
      .replaceAll('<table width="80"></table>', "")
      .replace(/<\/?strong>|<span style="color:var\(--vscode-descriptionForeground\);">|<\/span>/g, "")
      .replaceAll("\u00A0", " ");
    return [...text.matchAll(/<tr>(.*?)<\/tr>/g)]
      .map(([, cells]) => [...cells!.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) => cell!.trim()))
      .filter((cells) => cells.some((cell) => cell !== ""));
  };

  /**
   * Connects and waits for the quotas, which are read in the background.
   */
  const connect = async () => {
    await client.models();
    await vi.waitFor(() => expect(client.quotas.state).not.toBe("pending"));
  };

  /**
   * Opens the list of quotas and returns its rows.
   */
  const list = async () => {
    const { shown } = scriptedUser();
    const none = {} as never;
    await new ManagementWizard(new Panel(), none, none, none, none, none, none, client.quotas, none).showQuotas();
    return shown[0]!.items;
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
        text: "$(omp-chat-provider) OMP Chat Provider",
        command: "ompChatProvider.manage",
      });
      expect(rows()).toEqual([
        ["anthropic · me_too@example.com · Max 20x"],
        [
          "Claude 5 Hour",
          "[var(--vscode-charts-blue) 50][#8886 30]",
          "62% used",
          expect.stringMatching(/^resets [A-Z][a-z]{2} \d+, \d\d:\d\d$/),
        ],
        ["Claude (7 Day)", "[var(--vscode-charts-yellow) 76][#8886 4]", "99% used", ""],
        ["openai-codex · plus"],
        [
          "Claude 5 Hour",
          "[var(--vscode-charts-blue) 50][#8886 30]",
          "62% used",
          expect.stringMatching(/^resets [A-Z][a-z]{2} \d+, \d\d:\d\d$/),
        ],
        ["Claude (7 Day)", "[var(--vscode-charts-yellow) 76][#8886 4]", "99% used", ""],
        [expect.stringMatching(/^Updated [A-Z][a-z]{2} \d+, \d\d:\d\d \(all times GMT\+[12]\)$/)],
      ]);
    });

    it("keeps the columns and the accounts apart", async () => {
      gateway.reports = [REPORT, { ...REPORT, provider: "openai-codex" }];
      await connect();
      expect(tooltip()).toContain(
        "<tr><td>Claude (7 Day)\u00A0\u00A0</td>" +
          '<td><table width="80"></table>' +
          '<span style="background-color:var(--vscode-charts-yellow);display:inline-block;"><table width="76" height="6"></table></span>' +
          '<span style="background-color:#8886;display:inline-block;"><table width="4" height="6"></table></span></td>' +
          '<td align="right">\u00A0\u00A099%\u00A0used</td>' +
          '<td><span style="color:var(--vscode-descriptionForeground);">\u00A0\u00A0</span></td></tr>',
      );
      expect(tooltip()).toMatch(/\u00A0\u00A0resets\u00A0/);

      const groups = tooltip().split('<tr><td height="4"></td></tr>');
      expect(groups).toEqual([
        expect.stringContaining("anthropic"),
        expect.stringMatching(/^<tr><td colspan="4"><strong>openai-codex/),
        expect.stringMatching(/^<tr><td colspan="4"><span[^>]*>Updated /),
      ]);
    });

    it("wraps only names, and takes nothing in them for HTML", async () => {
      gateway.reports = [
        {
          ...REPORT,
          metadata: { orgName: 'A & "B"\n\n<img src=x>' },
          limits: [
            limit(
              "<b>Extra</b> usage",
              { unit: "usd", remaining: 1234.5 },
              {
                window: {
                  id: "5h",
                  resetsAt: NOW + HOUR,
                  resetLabel: "renews\n\nat \t",
                },
              },
            ),
          ],
        },
        { ...REPORT, limits: [] },
      ];
      await connect();
      expect(tooltip()).toContain(
        '<td colspan="4"><strong>anthropic · A &amp; &quot;B&quot; &lt;img src=x></strong></td>',
      );
      expect(tooltip()).toContain("<td>&lt;b>Extra&lt;/b> usage\u00A0\u00A0</td>");
      expect(tooltip()).toContain('<td align="right">\u00A0\u00A0$1,234.50\u00A0left</td>');
      expect(tooltip()).toMatch(/>\u00A0\u00A0renews\u00A0at\u00A0\S+\u00A0\d+,\u00A0\d\d:\d\d</);
      expect(rows().at(-2)?.[0]).toBe("No limits reported");
    });

    it.each([
      [0, "[#8886 80]"],
      [0.001, "[var(--vscode-charts-blue) 4][#8886 76]"],
      [0.5, "[var(--vscode-charts-blue) 40][#8886 40]"],
      [0.894, "[var(--vscode-charts-blue) 72][#8886 8]"],
      [0.896, "[var(--vscode-charts-yellow) 72][#8886 8]"],
      [0.999, "[var(--vscode-charts-yellow) 76][#8886 4]"],
      [1, "[var(--vscode-charts-red) 80]"],
      [1.2, "[var(--vscode-charts-red) 80]"],
      [undefined, ""],
    ])("draws a bar for %s", async (usedFraction, bar) => {
      gateway.reports = [
        {
          ...REPORT,
          limits: [limit("Any", { usedFraction: usedFraction })],
        },
      ];
      await connect();
      expect(rows()[1]![1]).toBe(bar);
    });

    it("styles only what VS Code lets through", async () => {
      await connect();
      // The tooltip then has a notice too, with a style of its own.
      gateway.reports = undefined as never;
      await client.quotas.refresh();
      expect(tooltip()).toContain("<hr>");
      const styles = [...tooltip().matchAll(/<(\w+)[^>]* style="([^"]*)"/g)];
      expect(styles).not.toHaveLength(0);

      // The check of VS Code 1.151.1. It removes any other style without a word.
      for (const [, element, style] of styles) {
        expect(element).toBe("span");
        expect(style).toMatch(
          /^(color:(#[0-9a-fA-F]+|var\(--vscode(-[a-zA-Z0-9]+)+\));)?(background-color:(#[0-9a-fA-F]+|var\(--vscode(-[a-zA-Z0-9]+)+\));)?(display:inline-block;)?(border-radius:[0-9]+px;)?$/,
        );
      }
    });

    describe("tells accounts that look the same apart", () => {
      const EMAIL = "me@example.com";
      const [FIRST, SECOND] = ["0a1b2c3d-1111-4222-8333-444455556666", "1a1b2c3d-1111-4222-8333-444455556666"];

      /**
       * The headings of accounts of one provider, and of `others` if there are any. The
       * tooltip and the list must share them.
       */
      const headings = async (provider: string, accounts: Array<object | undefined>, ...others: object[]) => {
        const reports = accounts.map((metadata) => ({ ...REPORT, provider: provider, metadata: metadata }));
        gateway.reports = [...others, ...reports];
        await connect();
        // Below the last account, the tooltip has one more row of this kind, with the time.
        const inTooltip = rows()
          .filter((cells) => cells.length === 1)
          .slice(0, -1);
        const inList = (await list()).filter((item) => item.kind === -1).map((item) => item.label);
        expect(inTooltip.flat()).toEqual(inList);
        return inList;
      };

      it("by the organization's name, and by a number if that is the same too", async () => {
        // Claude has the same `accountId` in all organizations of a user.
        const me = { email: EMAIL, accountId: "me" };
        expect(
          await headings("anthropic", [
            { ...me, orgName: "Acme", orgId: FIRST },
            { ...me, orgName: `${EMAIL}'s Organization` },
            { ...me, orgName: "Acme", orgId: SECOND },
            { email: "you@example.com", orgName: "Acme", orgId: FIRST },
            { accountId: "me", orgName: "Beta", orgId: SECOND },
          ]),
        ).toEqual([
          "anthropic · me@example.com · Acme · account 1",
          "anthropic · me@example.com's Organization",
          "anthropic · me@example.com · Acme · account 3",
          "anthropic · you@example.com",
          "anthropic · Beta",
        ]);
      });

      it("by the id of a ChatGPT workspace, and never by the plan at login", async () => {
        const team = { email: EMAIL, planType: "team" };
        expect(
          await headings("openai-codex", [
            { ...team, orgName: "plus", orgId: FIRST },
            { ...team, orgName: "team", orgId: SECOND },
            { ...team, orgId: "org-3" },
            { ...team, planType: "pro", orgId: "org-4" },
            { accountId: "org-5", planType: "pro", orgName: "plus" },
          ]),
        ).toEqual([
          "openai-codex · me@example.com · 0a1b2c3d… · team",
          "openai-codex · me@example.com · 1a1b2c3d… · team",
          "openai-codex · me@example.com · org-3 · team",
          "openai-codex · me@example.com · pro",
          "openai-codex · org-5 · pro",
        ]);
      });

      it("without dropping an email that is only the end of another one", async () => {
        const orgName = `not${EMAIL}'s Organization`;
        expect(await headings("anthropic", [{ email: EMAIL, orgName: orgName }, { email: EMAIL }])).toEqual([
          `anthropic · ${EMAIL} · ${orgName}`,
          `anthropic · ${EMAIL}`,
        ]);
      });

      it("by their position if nothing else differs, as with API keys", async () => {
        const other = { ...REPORT, provider: "a" };
        expect(await headings("kimi-code", [{ email: EMAIL }, { credentialId: 7 }, undefined], other)).toEqual([
          "a · me_too@example.com · Max 20x",
          "kimi-code · me@example.com",
          "kimi-code · account 2",
          "kimi-code · account 3",
        ]);
      });
    });

    it("lists the same on request, with fresh numbers", async () => {
      await connect();
      gateway.reports = [
        {
          ...REPORT,
          notes: ["Estimated"],
          limits: [
            limit("Claude 5 Hour", { usedFraction: 0.7 }, { notes: ["Extra"] }),
            limit("Any", { usedFraction: 0.99 }),
          ],
        },
      ];
      expect(await list()).toMatchObject([
        {
          label: "anthropic · me_too@example.com · Max 20x",
          kind: -1,
        },
        {
          label: "Claude 5 Hour",
          description: "70% used",
          detail: "███████░░░  Extra",
        },
        {
          label: "Any",
          description: "99% used",
          detail: "█████████░",
        },
        { label: "$(info) Estimated" },
      ]);
      expect(tooltip()).toContain("70%\u00A0used");
    });

    it("says since when an account is outdated, unless its provider wants to be asked rarely", async () => {
      const fetchedAgo = (minutes: number, metadata: object = {}) => ({
        ...REPORT,
        fetchedAt: NOW - minutes * 60_000,
        metadata: metadata,
      });
      const since = `Not updated since ${moment(NOW - 11 * 60_000)}`;
      gateway.reports = [fetchedAgo(11)];
      await connect();
      expect(rows().slice(-2)).toEqual([[since], [expect.stringMatching(/^Last checked /)]]);
      expect((await list()).map((item) => item.label)).toContain(`$(warning) ${since}`);

      for (const report of [fetchedAgo(9), fetchedAgo(24, { pollAfterMs: 20 * 60_000 })]) {
        gateway.reports = [report];
        await client.quotas.refresh();
        expect(tooltip()).not.toContain("Not updated since");
        expect(tooltip()).toContain("Updated ");
      }
    });

    it("judges the age of the quotas by the gateway's clock", () => {
      const outdatedSince = (generatedAt: number | undefined, fetchedAt: number | undefined, pollAfterMs?: number) =>
        parseUsage({
          generatedAt: generatedAt,
          reports: [
            {
              ...REPORT,
              fetchedAt: fetchedAt,
              metadata: { pollAfterMs: pollAfterMs },
            },
          ],
        }).accounts[0]!.outdatedSince;
      // This computer is an hour ahead, then an hour behind.
      expect(outdatedSince(NOW - HOUR, NOW - HOUR)).toBeUndefined();
      expect(outdatedSince(NOW + HOUR, NOW)).toBe(NOW);
      expect(outdatedSince(undefined, NOW - HOUR)).toBe(NOW - HOUR);
      expect(outdatedSince(NOW, undefined)).toBeUndefined();
      // OMP keeps its numbers for 5 minutes even if the provider allows more.
      expect(outdatedSince(NOW, NOW - 9 * 60_000, 15_000)).toBeUndefined();
    });

    it("says that a limit is unlimited, and only once", async () => {
      gateway.reports = [
        {
          ...REPORT,
          limits: [limit("Premium Requests", { unit: "requests" }, { notes: ["Unlimited", "Overage requests: 3"] })],
        },
      ];
      await connect();
      expect(rows()[1]?.[2]?.trim()).toBe("Unlimited");
      expect((await list())[1]).toMatchObject({ description: "Unlimited", detail: "Overage requests: 3" });
    });

    it("waits for the new gateway if the connection changes while it loads", async () => {
      await connect();
      let release = () => {};
      gateway.hold = new Promise((resolve) => (release = resolve));
      const before = reads();
      const loading = list();
      await vi.waitFor(() => expect(reads()).toBe(before + 1));
      client.reconnect();
      release();
      expect((await loading)[0]).toMatchObject({ label: "anthropic · me_too@example.com · Max 20x" });
      expect(reads()).toBe(before + 2);
    });

    it("shows saved resets below the limits of their account", async () => {
      const expiresAt = (hours: number) => new Date(NOW + hours * HOUR).toISOString();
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
      const next = moment(NOW + 2 * HOUR);
      expect(rows().map(([first]) => first?.trim())).toEqual([
        "anthropic · me_too@example.com · Max 20x",
        "Claude 5 Hour",
        "Claude (7 Day)",
        "2 saved resets",
        expect.stringMatching(/^Updated /),
      ]);
      expect(rows()[3]?.[2]).toBe("1 usable");
      expect(rows()[3]?.[3]).toContain("next expires");
      expect((await list())[3]).toMatchObject({
        label: "2 saved resets",
        description: `1 usable · next expires ${next}`,
        detail: 'To use one, run "omp usage reset" in a terminal.',
      });
    });

    it.each([
      [{ availableCount: 1 }, "1 saved reset", "usable"],
      [{ availableCount: 3, redeemableCount: 3 }, "3 saved resets", "usable"],
      [{ availableCount: 2, redeemableCount: 0, credits: "?" }, "2 saved resets", "not usable"],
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
      expect(rows()).toEqual([
        ["OMP reports no quotas for your accounts"],
        ["Run <code>omp usage</code> in a terminal to see what OMP knows about them."],
        [expect.stringMatching(/^Updated [A-Z][a-z]{2} \d+, \d\d:\d\d \(GMT\+[12]\)$/)],
      ]);
      expect((await list())[0]).toMatchObject({
        label: "OMP reports no quotas for your accounts",
        detail: 'Run "omp usage" in a terminal to see what OMP knows about them.',
      });
    });

    it("explains why the quotas are missing, and keeps the last ones", async () => {
      await connect();
      await gateway.stop();
      const items = await list();
      expect(items[0]).toMatchObject({ label: "$(warning) Quotas are not up to date" });
      expect(items[0].detail).toContain('Is "omp auth-gateway serve" running?');
      expect(rows()).toHaveLength(6);
      expect(tooltip()).toContain("62%\u00A0used");
    });
  });

  describe("notices", () => {
    const item = () => client.statusBar["item"];

    it("are errors if there is no connection, but not while it is still being made", async () => {
      await connect();
      client.endpoint.url = gateway.url.replace("127.0.0.1", "localhost");
      client.endpoint.token = undefined;
      client.reconnect();
      expect(item().text).toBe("$(omp-chat-provider) OMP Chat Provider");
      expect(rows()).toEqual([["Reading the quotas…"]]);
      await client.connection.refresh();
      expect(item()).toMatchObject({
        text: "$(error) OMP Chat Provider",
        accessibilityInformation: {
          label: expect.stringMatching(/^OMP Chat Provider, error: The OMP gateway at .* needs a token\.$/),
        },
      });
      expect(rows()).toEqual([
        [expect.stringMatching(/codicon-error.*The OMP gateway at http:\/\/localhost:\d+ needs a token\.$/)],
        ["Click to open the menu, then choose Set Gateway Token."],
      ]);
      client.endpoint.token = TOKEN;
      await client.connection.reconnect();
      expect(item().text).toBe("$(omp-chat-provider) OMP Chat Provider");
      expect(tooltip()).not.toContain("codicon");
    });

    it("and new quotas update the item only once", async () => {
      await connect();
      const render = vi.spyOn(client.statusBar as never, "render");
      gateway.reports = [];
      await client.quotas.refresh();
      expect(render).toHaveBeenCalledOnce();
      expect(tooltip()).not.toContain("62%");
    });

    it("are only warnings if the quotas can't be read, and the last ones stay", async () => {
      await connect();
      gateway.reports = undefined as never;
      await client.quotas.refresh();
      expect(item().text).toBe("$(omp-chat-provider) OMP Chat Provider");
      expect(rows().slice(0, 3)).toEqual([
        [expect.stringMatching(/codicon-warning.*The quotas could not be updated\.$/)],
        ["The OMP gateway sent the quotas in an unknown format."],
        ["anthropic · me_too@example.com · Max 20x"],
      ]);
      expect(tooltip()).toContain('</table>\n<hr>\n<table height="8"></table>\n<table>');
    });

    it.each(["a chat", "reading the quotas"])("report a lost connection after %s, until it is back", async (cause) => {
      const [model] = await client.models();
      await vi.waitFor(() => expect(client.quotas.state).toBe("current"));
      await gateway.stop();
      await (cause === "a chat"
        ? expect(client.chat(model!, [user("Hi")])).rejects.toThrow("Cannot reach")
        : client.quotas.refresh());
      await vi.waitFor(() => expect(item().text).toBe("$(error) OMP Chat Provider"));
      expect(client.quotas.notices).toEqual([]);
      expect(tooltip()).toContain("62%\u00A0used");

      gateway = await startGateway();
      client.endpoint.url = gateway.url;
      await client.connection.reconnect();
      expect(client.connection.notices).toEqual([]);
      expect(item().text).toBe("$(omp-chat-provider) OMP Chat Provider");
    });

    describe("after an outage", () => {
      const reply = replyEvents([{ type: "text", text: "It works again" }]);
      const attempts = () => gateway.requests.filter((request) => request.path === "/healthz").length;

      /**
       * Makes the connection fail, although chats work, and returns a model.
       */
      const breakConnection = async () => {
        const [model] = await client.models();
        await vi.waitFor(() => expect(client.quotas.state).toBe("current"));
        gateway.version = "away";
        await client.connection.reconnect();
        expect(item().text).toBe("$(error) OMP Chat Provider");
        // The quotas are due too, and also want the connection.
        client.quotas["dueAt"] = 0;
        return model!;
      };

      it("go away once a chat works again, with a single attempt to connect", async () => {
        const { version } = gateway;
        const model = await breakConnection();
        gateway.version = version;
        const before = attempts();

        for (let turn = 0; turn < 2; turn++) {
          gateway.replies = [{ events: reply }];
          await client.chat(model, [user("Hi")]);
          await vi.waitFor(() => expect(item().text).toBe("$(omp-chat-provider) OMP Chat Provider"));
        }

        await vi.waitFor(() => expect(reads()).toBe(2));
        expect(attempts()).toBe(before + 1);
      });

      it("go away while the reply is still running", async () => {
        const { version } = gateway;
        const model = await breakConnection();
        gateway.version = version;
        gateway.replies = [{ events: reply.slice(0, 3), hang: true }];
        let ended = false;
        const chat = client.chat(model, [user("Hi")]).finally(() => (ended = true));
        chat.catch(() => {});
        await vi.waitFor(() => expect(item().text).toBe("$(omp-chat-provider) OMP Chat Provider"));
        expect(ended).toBe(false);
        await gateway.stop();
        await expect(chat).rejects.toThrow("ended before the reply was complete");
      });

      it("stay if connecting fails again, which is tried once per reply", async () => {
        const model = await breakConnection();
        const before = attempts();
        gateway.replies = [{ events: reply }];
        await client.chat(model, [user("Hi")]);
        await client.connection["task"]["running"];
        expect(attempts()).toBe(before + 1);
        expect(item().text).toBe("$(error) OMP Chat Provider");
      });
    });

    it("don't check the connection after an error of a provider", async () => {
      const [model] = await client.models();
      await vi.waitFor(() => expect(client.quotas.state).toBe("current"));
      const before = gateway.requests.length;
      gateway.replies = [{ status: 429, body: '{"error":{"message":"Slow down"}}' }];
      await expect(client.chat(model!, [user("Hi")])).rejects.toThrow("Slow down");
      expect(gateway.requests).toHaveLength(before + 1);
    });

    it("mention skipped models and a newer gateway, but not without a connection", async () => {
      gateway.version = "99.1.0";
      gateway.models = [...gateway.models, { id: "odd" }];
      await connect();
      expect(item().text).toBe("$(omp-chat-provider) OMP Chat Provider");
      expect(rows().slice(0, 4)).toEqual([
        [expect.stringMatching(/codicon-warning.*1 model was skipped\.$/)],
        ["The OMP gateway describes it in an unknown format."],
        [expect.stringMatching(/codicon-info.*OMP gateway 99\.1\.0 is newer than the tested version\.$/)],
        ["This extension was tested with version 19, so some features may not work."],
      ]);
      await gateway.stop();
      await client.connection.reconnect();
      expect(client.connection.notices).toMatchObject([{ severity: "error" }]);
    });

    it("are also in the log, with a matching level, every time", async () => {
      const last = () => [client.levels.at(-1), client.logs.at(-1)];
      const logged = (level: string) => {
        const { title } = [...client.connection.notices, ...client.quotas.notices][0]!;
        expect(last()).toEqual([level, expect.stringContaining(title)]);
      };

      gateway.version = "99.1.0";
      await connect();
      logged("info");
      gateway.models = [...gateway.models, {}];
      await client.connection.reconnect();
      logged("warn");

      gateway.reports = undefined as never;
      await client.quotas.refresh();
      await client.quotas.refresh();
      const failures = client.logs.filter((line) => line.includes("The quotas could not be updated. The OMP gateway"));
      expect(failures).toEqual([
        expect.stringMatching(/^\[quotas\] Attempt 1 failed, next in 300 s: /),
        expect.stringMatching(/^\[quotas\] Attempt 2 failed, next in 300 s: /),
      ]);
      expect(client.levels.at(-1)).toBe("warn");

      client.endpoint.token = undefined;
      await client.connection.reconnect();
      logged("error");
      expect(client.logs.at(-1)).toContain('Run "OMP Chat Provider: Set Gateway Token"');
    });

    it("don't touch the tooltip if nothing has changed", async () => {
      await gateway.stop();
      await client.connection.refresh();
      const before = item().tooltip;
      expect(tooltip()).toContain("Is <code>omp auth-gateway serve</code> running?");
      await client.connection.reconnect();
      expect(item().tooltip).toBe(before);
    });

    it("are sorted by severity, and take nothing in them for HTML or icons", () => {
      const [first, second, third] = sortNotices([
        { severity: "information", title: "C" },
        {
          severity: "warning",
          title: "A",
          detail: "<b>$(error)</b>\n\n`x`",
        },
        { severity: "warning", title: "B" },
      ]);
      expect([first, second, third].map((notice) => notice?.title)).toEqual(["A", "B", "C"]);
      expect(noticeTable([first!]).code).toContain("<td>&lt;b>$(error)&lt;/b> <code>x</code></td>");
    });
  });

  describe("moment", () => {
    // The time zone of `vitest.config.mts` is Berlin's.
    it.each([
      ["2026-12-24T14:05:00Z", "Dec 24, 15:05"],
      ["2026-12-23T23:00:00Z", "Dec 24, 00:00"],
      ["2027-01-01T20:53:00Z", "Jan 1, 21:53"],
      ["2027-03-30T07:00:00Z", "Mar 30, 09:00 GMT+2"],
    ])("writes %s as %s", (time, text) => {
      expect(moment(Date.parse(time), NOW)).toBe(text);
    });

    it("knows the time zone in winter and in summer", () => {
      expect(timeZone(NOW)).toBe("GMT+1");
      expect(timeZone(Date.parse("2026-07-01T00:00:00Z"))).toBe("GMT+2");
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
      [{ unit: "usd", used: 0.01 }, "$0.01 used"],
      [{ unit: "usd", used: 0.003 }, "<$0.01 used"],
      [{ unit: "usd", remaining: 0 }, "$0.00 left"],
      [{ unit: "credits", remaining: 1200 }, "1.2K credits left"],
      [{ unit: "credits", remaining: 0.1 }, "0.1 credits left"],
      [{ unit: "credits", remaining: 0.08 }, "<0.1 credits left"],
      [{ unit: "credits", remaining: 0.04 }, "<0.1 credits left"],
      [{ unit: "credits", remaining: 0 }, "0 credits left"],
      [{ unit: "unknown", used: 0.04 }, "<0.1 used"],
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
      expect(client.quotas.accounts.map((account) => account.limits.map((entry) => entry.label))).toEqual([["A"]]);
      expect(tooltip()).toContain("A (Pro)");
      expect(client.logs.at(-1)).toContain("Skipped 4 quotas");
    });

    it("are read again after a reply, but at most every five minutes", async () => {
      const [model] = await client.models();
      await vi.waitFor(() => expect(client.quotas.updatedAt).toBeDefined());
      fakeTimers();

      for (let turn = 0; turn < 2; turn++) {
        gateway.replies = [textReply("ok")];
        await client.chat(model!, [user("Hi")]);
      }

      vi.advanceTimersByTime(4 * 60_000);
      expect(client.quotas["task"]["running"]).toBeUndefined();
      vi.advanceTimersByTime(60_000);
      vi.useRealTimers();
      await client.quotas["task"]["running"];
      expect(reads()).toBe(2);
    });

    it.each(["during a read", "after someone else had them read", "before the user asks for them"])(
      "are read once more after a reply that ended %s",
      async (when) => {
        let used = 10;
        let kept = { used: used, fetchedAt: NOW };
        // Like OMP, this keeps the provider's numbers for 5 minutes.
        const ask = () => {
          if (Date.now() - kept.fetchedAt >= 5 * 60_000) {
            kept = { used: used, fetchedAt: Date.now() };
          }

          return [{ ...REPORT, limits: [limit("Any", { used: kept.used })] }];
        };
        const shown = () => client.quotas.accounts[0]!.limits[0]!.used;
        Object.defineProperty(gateway, "reports", { get: ask });
        await connect();
        fakeTimers();
        vi.advanceTimersByTime(HOUR);
        ask();
        const reading = when === "during a read" ? client.quotas.refresh() : undefined;
        used = 20;
        client.quotas.recordReply();
        await (reading ?? client.quotas["task"]["running"]);

        if (when === "before the user asks for them") {
          vi.advanceTimersByTime(4 * 60_000);
          await client.quotas.refresh();
        }

        expect(shown()).toBe(10);
        const before = reads();

        for (let minute = 0; minute < 60; minute++) {
          vi.advanceTimersByTime(60_000);
          await client.quotas["task"]["running"];
          expect(shown()).toBe(minute < 4 ? 10 : 20);
        }

        expect(reads()).toBe(before + 1);
      },
    );

    it("are also read once more if the computer slept during a read", async () => {
      await connect();
      fakeTimers();
      client.quotas.recordReply();
      vi.spyOn(GatewayClient.prototype, "usage").mockImplementation(async () => {
        vi.setSystemTime(Date.now() + HOUR);
        return { accounts: [], malformed: 0 };
      });
      await client.quotas.refresh();
      expect(client.quotas["task"].isScheduled).toBe(true);
    });

    it("are read after a reply that was stopped", async () => {
      const [model] = await client.models();
      await vi.waitFor(() => expect(client.quotas.state).toBe("current"));
      client.quotas["dueAt"] = 0;
      gateway.replies = [{ hang: true }];
      let cancel = (): void => {};
      const token = {
        isCancellationRequested: false,
        onCancellationRequested: (listener: () => void) => ((cancel = listener), { dispose() {} }),
      };
      const chat = client.chat(model!, [user("Hi")], {}, token);
      await vi.waitFor(() => expect(gateway.requests.at(-1)?.path).toBe("/v1/pi/stream"));
      token.isCancellationRequested = true;
      cancel();
      await chat;
      await vi.waitFor(() => expect(reads()).toBe(2));
    });

    it("don't connect again if a read was scheduled before the connection failed", async () => {
      const [model] = await client.models();
      await vi.waitFor(() => expect(client.quotas.state).toBe("current"));
      fakeTimers();
      gateway.replies = [textReply("ok")];
      await client.chat(model!, [user("Hi")]);
      expect(client.quotas["task"].isScheduled).toBe(true);

      const { version } = gateway;
      gateway.version = "away";
      await client.connection.reconnect();
      // Only the timer of the quotas is left.
      client.connection["task"].stop();
      const before = gateway.requests.length;
      vi.advanceTimersByTime(5 * 60_000);
      await client.quotas["task"]["running"];
      expect(client.connection["task"].isRunning).toBe(false);
      expect(gateway.requests).toHaveLength(before);

      gateway.version = version;
      await client.connection.reconnect();
      await client.quotas["task"]["running"];
      expect(reads()).toBe(2);
    });

    it("are not asked for again right after a failure, except by the user", async () => {
      gateway.reports = undefined as never;
      const [model] = await client.models();
      await vi.waitFor(() => expect(client.quotas.state).toBe("outdated"));
      fakeTimers();

      for (let turn = 0; turn < 3; turn++) {
        gateway.replies = [textReply("ok")];
        await client.chat(model!, [user("Hi")]);
        await client.quotas["task"]["running"];
      }

      expect(reads()).toBe(1);
      await client.quotas.refresh();
      expect(reads()).toBe(2);
    });

    it("are read again five minutes after a failure, even if nobody chats", async () => {
      fakeTimers();
      gateway.reports = undefined as never;
      await client.connection.refresh();
      await client.quotas["task"]["running"];
      expect(client.quotas.notices).toHaveLength(1);

      for (const state of ["outdated", "current"]) {
        vi.advanceTimersByTime(4 * 60_000);
        expect(client.quotas["task"].isRunning).toBe(false);
        gateway.reports = state === "current" ? [REPORT] : (undefined as never);
        vi.advanceTimersByTime(60_000);
        await client.quotas["task"]["running"];
        expect(client.quotas.state).toBe(state);
      }

      expect(client.quotas.notices).toEqual([]);
      vi.advanceTimersByTime(HOUR);
      expect(client.quotas["task"].isRunning).toBe(false);
      expect(reads()).toBe(3);
    });

    it("are only asked for with a reason if the token can't read them", async () => {
      fakeTimers();
      gateway.limited = true;
      const [model] = await client.models();
      await client.quotas["task"]["running"];
      expect(client.statusBar["item"].text).toBe("$(omp-chat-provider) OMP Chat Provider");
      expect(rows()).toEqual([
        [expect.stringMatching(/codicon-info.*This gateway token cannot read quotas\.$/)],
        ["Chats work as usual. To see quotas, use the gateway's main token."],
      ]);
      vi.advanceTimersByTime(8 * HOUR);
      await client.quotas["task"]["running"];
      expect(reads()).toBe(1);

      gateway.replies = [textReply("ok")];
      await client.chat(model!, [user("Hi")]);
      await client.quotas["task"]["running"];
      expect(reads()).toBe(2);

      expect(await list()).toEqual([
        {
          label: "$(info) This gateway token cannot read quotas.",
          detail: "Chats work as usual. To see quotas, use the gateway's main token.",
          alwaysShow: true,
        },
      ]);
      gateway.limited = false;
      client.reconnect();
      await client.connection.refresh();
      await client.quotas["task"]["running"];
      expect(client.quotas.notices).toEqual([]);
      expect(client.quotas.accounts).toHaveLength(1);
    });

    it("are read anew if the user asks while an earlier read hangs", async () => {
      await connect();
      gateway.hold = new Promise(() => {});
      client.quotas["dueAt"] = 0;
      client.quotas.recordReply();
      await vi.waitFor(() => expect(reads()).toBe(2));

      gateway.hold = undefined;
      gateway.reports = [];
      expect(await client.quotas.refresh()).toBeUndefined();
      expect(reads()).toBe(3);
      expect(client.quotas.accounts).toEqual([]);
    });

    it("don't connect a second time if the address becomes invalid while they are read", async () => {
      await connect();
      gateway.hold = new Promise(() => {});
      const loading = client.quotas.refresh();
      await vi.waitFor(() => expect(reads()).toBe(2));

      client.endpoint.getUrl = () => {
        throw new GatewayUrlError("Enter a valid URL.");
      };

      client.reconnect();
      expect(await loading).toBeInstanceOf(GatewayUrlError);
      expect(client.logs.filter((line) => line.startsWith("[connection] Attempt"))).toHaveLength(1);
    });

    it("are forgotten together with the gateway they came from", async () => {
      await connect();
      const other = await startGateway();
      const late = client.quotas.refresh();
      client.endpoint.url = other.url;
      client.reconnect();
      expect(client.quotas.accounts).toEqual([]);
      expect(client.quotas.updatedAt).toBeUndefined();
      await late;
      expect(client.quotas.accounts).toEqual([]);
      expect(client.quotas.updatedAt).toBeDefined();
      await other.stop();
    });

    it("do not break the chat when the gateway cannot report them", async () => {
      gateway.reports = undefined as never;
      const [model] = await client.models();
      await vi.waitFor(() => expect(client.quotas.state).toBe("outdated"));
      expect(tooltip()).toContain("unknown format");
      gateway.replies = [textReply("ok")];
      expect(await client.chat(model!, [user("Hi")])).not.toHaveLength(0);
    });
  });
});
