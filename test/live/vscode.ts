/**
 * Multi-step tool chats in a real VS Code, in the Local and Copilot harnesses, plus the
 * quotas in the status bar and a commit message from the small utility model. The packaged
 * extension talks to the real `omp` gateway; only the provider APIs behind it are scripted.
 * Nobody signs in to GitHub.
 *
 * Needs OMP_BIN (the omp binary), VSCODE_BIN (VS Code's own executable, not the `code`
 * script) and a display, such as `xvfb-run`. `npm run test:vscode` packages the extension first.
 * Set SCREENSHOTS to a folder to keep pictures.
 */
import type { Window } from "./window.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ANSWER,
  lastText,
  NO_TOOLS_REQUEST,
  reasoningProblems,
  replyProblems,
  startStack,
  SUMMARY_REQUESTS,
  thoughtNumbers,
  UTILITY_ANSWER,
} from "./stack.ts";
import { deadline, startWindow, until } from "./window.ts";

const MODEL = "anthropic/claude-opus-5-6";
const OPENAI_MODEL = "stencil/openai/gpt-6.1-terra";
const UTILITY_MODEL = "anthropic/claude-haiku-5-5";
const ROOT = join(import.meta.dirname, "..", "..");

const binary = process.env.VSCODE_BIN;

if (!binary) {
  throw new Error("Set VSCODE_BIN to the VS Code executable.");
}

const { name, version } = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
const vsix = join(ROOT, `${name}-${version}.vsix`);

const workspace = await mkdtemp(join(tmpdir(), "omp-workspace-"));
process.env.LIVE_WORKSPACE = workspace;
await writeFile(join(workspace, "hello.txt"), "hello\n");

const git = (...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: workspace },
  );

git("init", "--quiet");
git("add", ".");
git("commit", "--quiet", "-m", "Add hello");
await writeFile(join(workspace, "hello.txt"), "hello world\n");

const stack = await startStack();
let opened: Window | undefined;

try {
  const window = await startWindow({
    binary: binary,
    vsix: vsix,
    workspace: workspace,
    settings: {
      "ompChatProvider.gatewayUrl": stack.url,
      // Another one, to see which of the two VS Code asks for a commit message.
      "chat.utilityModel": `omp-chat-provider/${MODEL}`,
      "chat.utilitySmallModel": `omp-chat-provider/${UTILITY_MODEL}`,
      "telemetry.telemetryLevel": "off",
    },
    // VS Code writes such a group when someone picks a thinking effort. Signed out, Local
    // chat needs one.
    modelGroups: [{ name: "OMP Chat Provider", vendor: "omp-chat-provider" }],
  });
  opened = window;
  const { run } = window;

  void run("ompChatProvider.setToken").catch(() => {});
  await until("the token prompt", () =>
    window.page.evaluate(`document.querySelector('.quick-input-widget input')?.type === 'password'`),
  );
  await window.page.type(stack.token);
  await window.page.press("Enter", 13);
  const models = await until("the model list", async () => {
    const found = (await run("models")) as string[];
    return found.length > 0 && found;
  });
  assert(
    models.every((model) => model.startsWith("omp-chat-provider/")) && models.includes(`omp-chat-provider/${MODEL}`),
  );
  pass(`token prompt and ${models.length} models`);

  const settingsFile = join(window.profile, "data", "User", "settings.json");
  const settings = JSON.parse(await readFile(settingsFile, "utf8"));
  const hasModel = async (id: string) => ((await run("models")) as string[]).includes(id);
  const lowEffort = `omp-chat-provider/${UTILITY_MODEL}:utility-low`;
  await writeFile(
    settingsFile,
    JSON.stringify({
      ...settings,
      "ompChatProvider.gatewayUrl": "http://127.0.0.1:1",
    }),
  );
  await until("no models without a gateway", async () => !(await hasModel(`omp-chat-provider/${MODEL}`)));
  await writeFile(settingsFile, JSON.stringify(settings));
  await until("the models again", () => hasModel(`omp-chat-provider/${MODEL}`));
  await writeFile(settingsFile, JSON.stringify({ ...settings, "chat.utilityModel": lowEffort }));
  await until("the utility model with its effort", () => hasModel(lowEffort));
  await writeFile(settingsFile, JSON.stringify(settings));
  await until("only the usual models", async () => !(await hasModel(lowEffort)));
  pass("changes of the address and the utility model in settings.json");

  const imageTokens = await run("imageTokens");
  // The image itself, plus 7 for the message around it.
  assert.equal(imageTokens[`omp-chat-provider/${MODEL}`], 2691 + 7);
  assert.equal(imageTokens["omp-chat-provider/anthropic/claude-haiku-4-5"], 1560 + 7);
  pass("image tokens by size and model");

  // The class exists only if VS Code accepted the icon, and the font only loads if the
  // extension contains it.
  await until("the glyph in the status bar", () =>
    window.page.evaluate(`(async () => {
      const glyph = document.querySelector('.statusbar-item .codicon-omp-chat-provider');
      const { fontFamily, content } = glyph ? getComputedStyle(glyph, '::before') : {};
      return content === '"\\uE000"' && (await document.fonts.load('16px ' + fontFamily, '\\uE000')).length === 1;
    })()`),
  );
  pass("glyph in the status bar");

  const shows = (selector: string, ...texts: string[]) =>
    window.page.evaluate(
      `(() => { const all = [...document.querySelectorAll(${JSON.stringify(selector)})].map(node => node.innerText).join(' ').replaceAll('\\u00A0', ' '); return ${JSON.stringify(texts)}.every(text => all.includes(text)) })()`,
    );

  await until("the quotas in the tooltip", async () => {
    await window.page.hover("OMP Chat Provider");
    return shows(
      ".monaco-hover",
      ...["kimi-code", "Weekly limit", "62% used", "97% used", "resets"],
      ...["stencil", "2 saved resets", "1 usable", "next expires"],
    );
  });

  // VS Code removes a style that it doesn't allow, and the bars would be invisible.
  const bar = await window.page.evaluate(`(() => {
    const parts = [...document.querySelectorAll('.monaco-hover td span')].filter((part) => part.querySelector('table'));
    return parts.slice(0, 2).map((part) => {
      const { width, height } = part.getBoundingClientRect();
      return { width, height, visible: getComputedStyle(part).backgroundColor !== 'rgba(0, 0, 0, 0)' };
    });
  })()`);
  assert.deepEqual(bar, [
    { width: 50, height: 6, visible: true },
    { width: 30, height: 6, visible: true },
  ]);
  await screenshot("quota-tooltip");
  await window.page.click("OMP Chat Provider");
  await until("the menu", () => shows(".quick-input-widget", "Configure Gateway Connection", "Show Quotas"));
  await until("a highlighted row for Enter", () =>
    window.page.evaluate("document.querySelector('.quick-input-widget .monaco-list-row.focused') !== null"),
  );
  await window.page.click("Show Quotas");
  await until("the list of quotas", () =>
    shows(
      ".quick-input-widget",
      ...["kimi-code", "Weekly limit", "62% used", "97% used"],
      ...["stencil", "2 saved resets", "1 usable · next expires", "omp usage reset"],
    ),
  );
  await screenshot("quota-list");
  await window.page.type("zzz");
  await until("the typed text", () =>
    window.page.evaluate("document.querySelector('.quick-input-widget .quick-input-box input').value === 'zzz'"),
  );
  assert(await shows(".quick-input-widget", "kimi-code", "Weekly limit", "stencil", "2 saved resets"));

  await window.page.evaluate("document.querySelector('.quick-input-widget .codicon-quick-input-back').click()");
  await until("the menu again", () => shows(".quick-input-widget", "Configure Gateway Connection", "Show Quotas"));
  pass("quotas and saved resets in the status bar's tooltip and the list from its menu, and the way back");

  await window.page.click("Set Utility Models");
  await until("the utility models", () => shows(".quick-input-widget", "Utility Small Model", "Used rarely"));
  await screenshot("utility-models");
  await window.page.click("Utility Model");
  await until("the list of models", () => shows(".quick-input-widget", "per 1M tokens"));
  await window.page.type(UTILITY_MODEL);
  await until("the typed model", () => shows(".quick-input-widget .monaco-list-row.focused", UTILITY_MODEL));
  await window.page.press("Enter", 13);
  await until("the efforts", () => shows(".quick-input-widget", "Set Utility Thinking Effort", "Low"));
  await window.page.click("Low");
  await until("the new utility model", () => hasModel(lowEffort));
  const saved = JSON.parse(await readFile(settingsFile, "utf8"));
  assert.equal(saved["chat.utilityModel"], lowEffort);
  assert.equal(saved["chat.utilitySmallModel"], settings["chat.utilitySmallModel"]);
  await until("the message", () => shows(".notifications-toasts", "VS Code now uses", "occasional jobs"));
  pass("one of the two utility models set on its own");

  // The command only ends once the list is closed.
  void run("ompChatProvider.setUtilityModels").catch(() => {});
  await until("the utility models again", () => shows(".quick-input-widget", "Used rarely", "(Low)"));
  await window.page.click("Utility Model");
  await until("the model that is set", () => shows(".quick-input-widget .monaco-list-row.focused", UTILITY_MODEL));
  await screenshot("unset-model");
  // If the list has scrolled down to that model, the first entry is out of sight.
  await window.page.type("unset");
  await until("the entry to unset the model", () => shows(".monaco-list-row.focused", "Unset Model"));
  await window.page.press("Enter", 13);
  await until("only the usual models again", async () => !(await hasModel(lowEffort)));
  const unset = JSON.parse(await readFile(settingsFile, "utf8"));
  assert(!("chat.utilityModel" in unset));
  assert.equal(unset["chat.utilitySmallModel"], settings["chat.utilitySmallModel"]);
  await until("the message", () => shows(".notifications-toasts", "The Utility Model is no longer set."));
  await writeFile(settingsFile, JSON.stringify(settings));
  pass("a utility model unset");

  await mkdir(join(workspace, ".vscode"));
  await writeFile(
    join(workspace, ".vscode", "settings.json"),
    JSON.stringify({
      "chat.utilityModel": `omp-chat-provider/${MODEL}:utility-low`,
      "chat.utilitySmallModel": `omp-chat-provider/${MODEL}`,
    }),
  );
  await until("the model of the workspace", () => hasModel(`omp-chat-provider/${MODEL}:utility-low`));
  await writeFile(settingsFile, JSON.stringify({ ...settings, "chat.utilitySmallModel": lowEffort }));
  await until("the model of the user", () => hasModel(lowEffort));
  void run("ompChatProvider.setUtilityModels").catch(() => {});
  await until("the utility models once more", () => shows(".quick-input-widget", "Used rarely"));
  await window.page.click("Utility Model");
  await until("the workspace's model in the list", () => shows(".quick-input-widget .monaco-list-row.focused", MODEL));
  await window.page.type(UTILITY_MODEL);
  await until("the typed model again", () => shows(".quick-input-widget .monaco-list-row.focused", UTILITY_MODEL));
  await window.page.press("Enter", 13);
  await until("the efforts again", () => shows(".quick-input-widget", "Set Utility Thinking Effort", "Low"));
  await window.page.click("Low");
  await until("the warning", () => shows(".notifications-toasts", "This only affects your user settings"));
  await screenshot("workspace-model");
  pass("a warning if the workspace has its own utility model");

  const copilot = await openChat("Copilot", "agent-host-copilotcli", {
    modelSelector: {
      vendor: "agent-host-copilotcli",
      id: `omp-chat-provider/${MODEL}`,
    },
  });
  const beforeTitle = stack.requests.length;
  await copilot.turn("Look around.");
  await until("the title from the user's model, not the workspace's", () =>
    stack.requests.slice(beforeTitle).some((body) => body.model === UTILITY_MODEL.split("/")[1]),
  );
  pass("Copilot harness: the title comes from the user's utility model, even if the workspace has its own");
  await rm(join(workspace, ".vscode"), { recursive: true });
  await writeFile(settingsFile, JSON.stringify(settings));
  await until("only the usual models once more", async () => !(await hasModel(lowEffort)));
  await copilot.turn("Look around again.");

  // Signed out, a new profile has the built-in Copilot Chat extension disabled, and Local
  // chat is part of it. Enabling it changes the tools, for which the Copilot harness
  // reopens its session and drops old reasoning.
  await until("the extension commands", async () =>
    (await run("commands")).includes("workbench.extensions.action.enableAll"),
  );
  await run("workbench.extensions.action.enableAll");
  await until("the Copilot Chat extension", async () =>
    (await run("commands")).includes("github.copilot.git.generateCommitMessage"),
  );
  await sleep(3000);
  await copilot.turn("Look around once more.");
  assert(
    (await droppedReasoning(window)) > 0,
    "The Copilot harness did not reopen the chat, so this run proves nothing.",
  );
  pass("Copilot harness: reasoning intact over three turns, although the chat was reopened");

  const kept = await copilot.answerAlike();
  await afterRestart(() => copilot.turn("Look around after the restart."));
  const returned = thoughtNumbers(stack.requests.findLast((body) => body.model === MODEL.split("/")[1])!);
  assert.deepEqual(returned.slice(0, kept.length), kept);
  pass("Copilot harness: reasoning of all turns intact after a restart of VS Code, also of equal answers");

  const copilotSummary = await copilot.compact(SUMMARY_REQUESTS.copilot);
  assert.deepEqual(copilotSummary.body.system, copilotSummary.previous.system);
  assert.deepEqual(copilotSummary.body.tools, copilotSummary.previous.tools);
  assert.deepEqual(copilotSummary.body.output_config, copilotSummary.previous.output_config);
  assert(JSON.stringify(copilotSummary.body).includes('"cache_control"'));
  pass("Copilot harness: the request for a summary repeats the chat and uses the prompt cache");

  // Everything before this ran with the default, which leaves VS Code's prompts unchanged.
  assert.match(JSON.stringify(copilotSummary.body.system), /using Copilot SDK.*Co-authored-by: Copilot/s);
  const current = JSON.parse(await readFile(settingsFile, "utf8"));
  await writeFile(
    settingsFile,
    JSON.stringify({
      ...current,
      "ompChatProvider.removeCopilotMentions": true,
    }),
  );
  await until("the setting for mentions of Copilot", () => run("removesCopilotMentions"));

  const local = await openChat("Local", "local", {
    mode: "agent",
    modelSelector: { vendor: "omp-chat-provider", id: MODEL },
  });
  await local.turn("Look around.");
  await local.turn("Look around again.");
  pass("Local harness: reasoning intact over two turns");
  // VS Code can show the end of a reply a moment after it is complete.
  await until("the last answer in Local", () =>
    window.page.evaluate(
      `[...document.querySelectorAll('.interactive-response')].at(-1).innerText.includes(${JSON.stringify(ANSWER)})`,
    ),
  );
  const groups = await window.page.evaluate(
    "[...document.querySelectorAll('.interactive-response')].at(-1).querySelectorAll('.chat-persistent-reasoning').length",
  );
  // The turn has three replies, each with two blocks of thinking.
  assert.equal(groups, 3, "VS Code doesn't show the thinking of each reply as one group.");
  pass("Local harness: blocks of thinking that follow each other in one group");
  assertNoMentions(stack.requests.findLast((body) => body.model === MODEL.split("/")[1]));

  const localSummary = await local.compact(SUMMARY_REQUESTS.local);
  assert.notDeepEqual(localSummary.body.system, localSummary.previous.system);
  assert.deepEqual(localSummary.body.output_config, localSummary.previous.output_config);
  assert(JSON.stringify(localSummary.previous).includes('"cache_control"'));
  assert(!JSON.stringify(localSummary.body).includes('"cache_control"'), "The summary was stored in the prompt cache.");
  pass("Local harness: the request for a summary stays out of the prompt cache");

  const gpt = await openChat("Copilot GPT", "agent-host-copilotcli", {
    modelSelector: {
      vendor: "agent-host-copilotcli",
      id: `omp-chat-provider/${OPENAI_MODEL}`,
    },
  });
  const gptTurn = async (query: string, turns: number) => {
    await gpt.ask(query);
    const requests = await until(`the requests of turn ${turns} to the OpenAI model`, () => {
      const chat = stack.openAiRequests.filter((body) => body.tools?.length);
      return chat.length === 3 * turns && chat;
    });
    assert.equal(requests.at(-1)!.input.filter((item) => item.role === "assistant").length, 3 * turns - 1);
    assert.deepEqual(replyProblems(requests), []);
    assertNoMentions(requests.at(-1));
  };

  await gptTurn("Look around.", 1);
  await gptTurn("Look around again.", 2);
  await afterRestart(() => gptTurn("Look around after the restart.", 3));
  pass("Copilot harness: replies of an OpenAI model intact over two turns, and after a restart of VS Code");

  const names: Array<Array<string | undefined>> = [];

  for (const chat of ["first", "second"]) {
    const start = stack.openAiRequests.length;
    const twin = await openChat("Local GPT", "local", {
      mode: "agent",
      modelSelector: { vendor: "omp-chat-provider", id: OPENAI_MODEL },
    });
    await twin.ask("Look around.");
    const requests = await until(`the requests of the ${chat} chat`, () => {
      const chatRequests = stack.openAiRequests.slice(start).filter((body) => body.tools?.length);
      return chatRequests.length === 3 && chatRequests;
    });
    names.push(requests.map((body) => body.prompt_cache_key));
    assertNoMentions(requests.at(-1));
  }

  pass("both harnesses: no request tells the model that it is Copilot if the setting is on");

  assert(names.every((chat) => chat[0] !== undefined && new Set(chat).size === 1));
  assert.notEqual(names[0]?.[0], names[1]?.[0]);
  pass("Local harness: two chats that start the same have names of their own");

  const before = stack.requests.length;
  await until("the changed file", () => run("changes"));
  await run("github.copilot.git.generateCommitMessage");
  assert.equal(await until("the commit message", () => run("commitMessage")), UTILITY_ANSWER);
  assert.equal(stack.requests[before]?.model, UTILITY_MODEL.split("/")[1]);
  pass("commit message from the small utility model");

  const savedReplies = join(window.profile, "data", "User", "globalStorage", "lppedd.omp-chat-provider", "replies");
  const savedChats = (await readdir(savedReplies)).length;
  assert(savedChats > 0);

  const openSavedThinking = async () => {
    await run("notifications.clearAll");
    await window.page.click("OMP Chat Provider");
    // Not the entry itself, because the list that was open before has the same text.
    await until("the menu once more", () => shows(".quick-input-widget", "Configure Gateway Connection"));
    await window.page.click("Check Saved Thinking");
    await until("the size of the saved thinking", () =>
      shows(".quick-input-widget .monaco-list-row.focused", "Keep Saved Thinking", "KB"),
    );
  };

  await openSavedThinking();
  await screenshot("saved-thinking");
  // Only the other row matches this, so VS Code would normally hide this one.
  await window.page.type("clear");
  await sleep(500);
  assert(await shows(".monaco-list-row.focused", "Keep Saved Thinking"));
  assert(await shows(".quick-input-list", "Clear Saved Thinking"));
  await window.page.press("Enter", 13);
  await until("the closed list", () =>
    window.page.evaluate("document.querySelector('.quick-input-widget').getClientRects().length === 0"),
  );
  assert.equal((await readdir(savedReplies)).length, savedChats);
  await openSavedThinking();
  await window.page.click("Clear Saved Thinking");
  await until("the message", () => shows(".notifications-toasts", "The saved thinking was cleared."));
  await screenshot("cleared-thinking");
  await assert.rejects(readdir(savedReplies), { code: "ENOENT" });
  pass("saved thinking kept with Enter, and cleared from the menu");

  /**
   * Restarts VS Code, opens the latest chat of the Copilot harness again and sends a message
   * with `turn`. Copilot must have dropped the reasoning, or the turn would prove nothing.
   */
  async function afterRestart(turn: () => Promise<void>): Promise<void> {
    await window.restart();
    await until("the chat in the list of sessions", () => window.page.click(UTILITY_ANSWER));
    await until("the old chat", () =>
      window.page.evaluate(
        `document.querySelector('.interactive-session')?.innerText.includes(${JSON.stringify(ANSWER)})`,
      ),
    );
    // VS Code is still registering tools. If some came between the turn and a request for a
    // summary after it, that request would rightly differ from the turn.
    await sleep(5000);
    const drops = await droppedReasoning(window);
    await turn();
    assert(
      (await droppedReasoning(window)) > drops,
      "The Copilot harness kept the reasoning itself, so this run proves nothing.",
    );
  }

  /**
   * Opens a new chat in one of the harnesses. `turn` sends a message, waits for the
   * answer and checks that every request returned the reasoning unchanged, while `ask`
   * only sends it. `answerAlike` gets three answers with the same text and no tool calls,
   * the last of them in place of the second, because it sends a message again. It returns
   * the numbers of the thoughts that the chat has then. `compact` has the chat summarized,
   * and returns that request and the one before it.
   */
  async function openChat(name: string, type: string, options: object) {
    await run(`workbench.action.chat.openNewChatSessionInPlace.${type}`, "sidebar");
    await until(`an empty ${name} chat`, () =>
      window.page.evaluate(
        `!document.querySelector('.interactive-session')?.innerText.includes(${JSON.stringify(ANSWER)})`,
      ),
    );
    // Models reach the Copilot harness a little later than the rest of VS Code.
    await until(`the model in ${name}`, () =>
      run("workbench.action.chat.open", { ...options, query: "draft", isPartialQuery: true }).then(
        () => true,
        () => false,
      ),
    );
    let turns = 0;
    let otherReplies = 0;
    const ask = (query: string) =>
      deadline(`${name}: ${query}`, run("workbench.action.chat.open", { query: query, blockOnResponse: true }));
    return {
      ask: ask,
      turn: async (query: string) => {
        const first = stack.requests.length;
        const requests = () => stack.requests.slice(first).filter((body) => body.tools?.length);
        turns++;
        await ask(query);
        await until(`three requests in ${name} turn ${turns}`, () => requests().length === 3);
        assert(requests().every((body) => body.model === MODEL.split("/")[1]));
        // Two user messages may share a turn when the harness adds context, so count the replies.
        const replies = requests()
          .at(-1)!
          .messages.filter((message) => message.role === "assistant");
        assert.equal(replies.length, 3 * turns - 1 + otherReplies, `${name} lost part of the history`);
        assert.deepEqual(reasoningProblems(requests()), []);
        await screenshot(name);
      },
      answerAlike: async () => {
        const chatRequests = () => stack.requests.filter((body) => body.tools?.length);
        const question = `${NO_TOOLS_REQUEST} again.`;
        await ask(`${NO_TOOLS_REQUEST}.`);
        await ask(question);
        otherReplies += 2;
        const count = chatRequests().length;
        await until("the message to edit", () => window.page.click(question));
        await until("its input box", () =>
          window.page.evaluate("document.activeElement?.closest('.chat-edit-input-container') !== null"),
        );
        await window.page.press("Enter", 13);
        const last = await until("the message sent again", () => chatRequests()[count]);
        // The restart must not cut it off.
        await until(
          "its answer",
          async () => !(await window.page.evaluate("document.querySelector('.chat-response-loading') !== null")),
        );
        return [...thoughtNumbers(last), stack.requests.indexOf(last) + 1];
      },
      compact: async (instruction: string) => {
        const previous = stack.requests.findLast((body) => body.model === MODEL.split("/")[1])!;
        const first = stack.requests.length;
        await ask("/compact");
        const body = await until(`the request for a summary in ${name}`, () =>
          stack.requests.slice(first).find((candidate) => lastText(candidate).includes(instruction)),
        );
        assert.equal(body.model, previous.model);
        return { previous: previous, body: body };
      },
    };
  }
} catch (error) {
  // VS Code may be gone. The first error says more than the one of this picture.
  await screenshot("failure").catch(() => {});
  // If VS Code has ended, its log says how, but only a moment after the window has closed.
  await sleep(500);
  console.error(opened?.log().slice(-6000));
  throw error;
} finally {
  await opened?.stop();
  await stack.stop();
  await rm(workspace, { recursive: true, force: true });
}

/**
 * Checks that a request doesn't tell the model that it is Copilot, or works in VS Code. If
 * this fails after an update of VS Code, it has new wordings, see
 * `docs/updateCopilotMentions.md`. Names of tools, files and skills may contain "Copilot".
 */
function assertNoMentions(body: unknown): void {
  const mentions = [
    /GitHub Copilot|Copilot SDK|\(i\.e\. copilot-|Co-authored-by: Copilot/,
    /in the VS Code editor|agent (?:running )?in VS Code|Microsoft content policies/,
  ];
  const mention = new RegExp(`.{0,200}(?:${mentions.map((pattern) => pattern.source).join("|")}).{0,200}`);
  assert.equal(mention.exec(JSON.stringify(body))?.[0], undefined);
}

/**
 * How often the Copilot runtime noted that it reopened a session without its reasoning.
 */
async function droppedReasoning(window: Window): Promise<number> {
  const sessions = join(window.profile, ".copilot", "session-state");
  const logs = await Promise.all(
    (await readdir(sessions)).map((id) => readFile(join(sessions, id, "events.jsonl"), "utf8").catch(() => "")),
  );
  return logs
    .join("\n")
    .split("\n")
    .filter((line) => line.includes('"session.resume"') && line.includes('"responsesReasoningKept":false')).length;
}

function pass(message: string): void {
  console.log(`✓ ${message}`);
}

async function screenshot(name: string): Promise<void> {
  if (process.env.SCREENSHOTS) {
    await opened?.page.screenshot(join(process.env.SCREENSHOTS, `${name}.png`));
  }
}
