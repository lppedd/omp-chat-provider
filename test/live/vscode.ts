/**
 * Multi-step tool chats in a real VS Code, in the Local and Copilot harnesses, plus a
 * commit message from the utility model. The packaged extension talks to the real `omp`
 * gateway; only the model API behind it is scripted. Nobody signs in to GitHub.
 *
 * Needs OMP_BIN (the omp binary), VSCODE_BIN (VS Code's own executable, not the `code`
 * script) and a display, such as `xvfb-run`. Run `npm run package` first. Set SCREENSHOTS
 * to a folder to keep pictures.
 */
import type { Window } from "./window.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { ANSWER, reasoningProblems, startStack, UTILITY_ANSWER } from "./stack.ts";
import { startWindow, until } from "./window.ts";

const MODEL = "anthropic/claude-opus-5-6";
const UTILITY_MODEL = "anthropic/claude-haiku-5-5";
const ROOT = join(import.meta.dirname, "..", "..");

const binary = process.env.VSCODE_BIN;

if (!binary) {
  throw new Error("Set VSCODE_BIN to the VS Code executable.");
}

const vsix = (await readdir(ROOT)).find((name) => name.endsWith(".vsix"));

if (!vsix) {
  throw new Error("Run `npm run package` first.");
}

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
    vsix: join(ROOT, vsix),
    workspace: workspace,
    settings: {
      "ompChatProvider.gatewayUrl": stack.url,
      "chat.utilityModel": `omp/${UTILITY_MODEL}`,
      "chat.utilitySmallModel": `omp/${UTILITY_MODEL}`,
      "telemetry.telemetryLevel": "off",
    },
    // VS Code writes such a group when someone picks a thinking effort. Signed out, Local
    // chat needs one.
    modelGroups: [{ name: "OMP Chat Provider", vendor: "omp" }],
  });
  opened = window;
  const { run, page } = window;

  void run("ompChatProvider.setToken").catch(() => {});
  await until("the token prompt", () =>
    page.evaluate(`document.querySelector('.quick-input-widget input')?.type === 'password'`),
  );
  await page.type(stack.token);
  await page.press("Enter", 13);
  const models = await until("the model list", async () => {
    const found = (await run("models")) as string[];
    return found.length > 0 && found;
  });
  assert(models.every((model) => model.startsWith("omp/")) && models.includes(`omp/${MODEL}`));
  pass(`token prompt and ${models.length} models`);

  // Signed out, a new profile has the built-in Copilot Chat extension disabled, and Local
  // chat is part of it.
  await until("the extension commands", async () =>
    (await run("commands")).includes("workbench.extensions.action.enableAll"),
  );
  await run("workbench.extensions.action.enableAll");
  await until("the Copilot Chat extension", async () =>
    (await run("commands")).includes("github.copilot.git.generateCommitMessage"),
  );

  await chat("Local", "local", {
    mode: "agent",
    modelSelector: { vendor: "omp", id: MODEL },
  });
  // Second, because the Copilot harness reopens its session when tools are still being
  // registered, and a reopened session sends earlier turns without their reasoning.
  await chat("Copilot", "agent-host-copilotcli", {
    modelSelector: { vendor: "agent-host-copilotcli", id: `omp/${MODEL}` },
  });

  const before = stack.requests.length;
  await until("the changed file", () => run("changes"));
  await run("github.copilot.git.generateCommitMessage");
  assert.equal(await until("the commit message", () => run("commitMessage")), UTILITY_ANSWER);
  assert.equal(stack.requests[before]?.model, UTILITY_MODEL.split("/")[1]);
  pass("commit message from the utility model");

  /**
   * Sends two messages in a new chat of one harness. The scripted model calls tools
   * before it answers, so each message takes three requests. Every request must return
   * the reasoning unchanged.
   */
  async function chat(name: string, type: string, options: object) {
    await run(`workbench.action.chat.openNewChatSessionInPlace.${type}`, "sidebar");
    await until(`an empty ${name} chat`, () =>
      page.evaluate(`!document.querySelector('.interactive-session')?.innerText.includes(${JSON.stringify(ANSWER)})`),
    );
    const first = stack.requests.length;
    const agentRequests = () => stack.requests.slice(first).filter((body) => body.tools?.length);

    for (const [turn, query] of ["Look around.", "Look around again."].entries()) {
      await deadline(
        `${name} turn ${turn + 1}`,
        run("workbench.action.chat.open", {
          query: query,
          blockOnResponse: true,
          ...(turn === 0 ? options : {}),
        }),
      );
      await until(`three requests in ${name} turn ${turn + 1}`, () => agentRequests().length === 3 * (turn + 1));
      // Two user messages may share a turn when the harness adds context, so count the
      // replies.
      const replies = agentRequests()
        .at(-1)!
        .messages.filter((message) => message.role === "assistant");
      assert.equal(replies.length, 3 * turn + 2, `${name} lost part of the history`);
    }

    const requests = agentRequests();
    assert(requests.every((body) => body.model === MODEL.split("/")[1]));
    assert.deepEqual(reasoningProblems(requests), []);
    await screenshot(name);
    pass(`${name} harness: two turns, ${requests.length} requests, every thinking signature intact`);
  }
} catch (error) {
  await screenshot("failure");
  console.error(opened?.log().slice(-2000));
  throw error;
} finally {
  await opened?.stop();
  await stack.stop();
  await rm(workspace, { recursive: true, force: true });
}

function pass(message: string): void {
  console.log(`✓ ${message}`);
}

async function screenshot(name: string): Promise<void> {
  if (process.env.SCREENSHOTS) {
    await opened?.page.screenshot(join(process.env.SCREENSHOTS, `${name}.png`));
  }
}

/**
 * Waits for a promise, but not forever.
 */
async function deadline(what: string, promise: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise(
    (_resolve, reject) => (timer = setTimeout(() => reject(new Error(`${what} did not finish.`)), 30_000)),
  );
  await Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}
