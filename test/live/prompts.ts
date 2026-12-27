/**
 * Captures the system prompts that VS Code sends in both harnesses, for models of many
 * families, and reports what `src/chat/copilotMentions.ts` makes of them. Use it to bring
 * that file up to date with a new VS Code, see `docs/updateCopilotMentions.md`.
 *
 * The packaged extension talks to the mock gateway, because only that can offer any model.
 * Needs VSCODE_BIN and a display, such as `xvfb-run`. `npm run capture:prompts` packages the
 * extension first. The prompts are written to the folder given as argument. Set MODELS to
 * model ids, separated by commas, to try others.
 */
import type { Harness } from "../../src/chat/host.ts";
import type { Reply } from "../support/gateway.ts";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { COPILOT_CHANGES, LOCAL_CHANGES, withoutCopilotMentions } from "../../src/chat/copilotMentions.ts";
import { MODEL, replyEvents, startGateway, textReply, TOKEN } from "../support/gateway.ts";
import { QUOTES } from "../support/quotes.ts";
import { startWindow, until } from "./window.ts";

/**
 * A chat to start.
 */
interface Chat {
  readonly model: string;

  /**
   * As the mode picker names it, or one of the custom agents. For a subagent, it is
   * `subagent-` and its name.
   */
  readonly mode: string;

  /**
   * The subagents that the chat starts.
   */
  readonly subagents?: readonly string[];

  /**
   * Whether the message comes from Voice Mode, for which Local adds a paragraph to the prompt
   * of most modes.
   */
  readonly spoken?: boolean;
}

/**
 * A system prompt as VS Code sent it, and the chat it belongs to.
 */
interface Prompt {
  readonly harness: Harness;
  readonly chat: Chat;
  readonly text: string;
}

/**
 * One or more models of every family for which Copilot Chat 0.79.0 has a prompt of its own,
 * and some for which it has none. Only the id matters.
 */
const MODELS = [
  ...["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-opus-4-5", "claude-haiku-4-5"],
  ...["claude-3.5-sonnet", "gpt-4.1", "gpt-4o", "o4-mini", "gpt-5", "gpt-5-mini", "gpt-5-codex", "gpt-5.1"],
  ...["gpt-5.1-codex", "gpt-5.2", "gpt-5.2-codex", "gpt-5.3-codex", "gpt-5.4", "gpt-5.5", "gpt-5.6-terra"],
  ...["gpt-6-luna", "gpt-6.1-terra", "gemini-2.5-pro", "gemini-3-pro-preview", "gemini-3.5-flash"],
  ...["grok-code-fast-1", "grok-4.3", "glm-4.6", "glm-5.2", "kimi-k2.6", "minimax-m2.5", "deepseek-v4-pro"],
  "qwen3-coder",
];

/**
 * The models that are also tried in other modes, and with subagents.
 */
const MODELS_FOR_MODES = ["claude-opus-5-6", "gpt-6.1-terra", "gemini-3.5-flash"];

/**
 * The name of the custom agent in the workspace. Its text quotes our sentences.
 */
const QUOTING_AGENT = "quoting";

/**
 * The agents that both harnesses offer as subagents because of the workspace, and those
 * that they have themselves.
 */
const SUBAGENTS: Record<Harness, readonly string[]> = {
  Local: [QUOTING_AGENT, "other", "Explore"],
  Copilot: [QUOTING_AGENT, "other", "general-purpose", "explore", "code-review", "research", "security-review"],
};

/**
 * The tool with which a model starts a subagent.
 */
const SUBAGENT_TOOLS: Record<Harness, string> = { Local: "runSubagent", Copilot: "task" };

/**
 * How the task of each subagent starts, to recognize its request.
 */
const TASK = "This is the task of ";

/**
 * How long VS Code may take to start one of its parts, in milliseconds: 60 seconds. Four of
 * them start at the same time.
 */
const START_TIMEOUT = 60_000;

/**
 * Titles and other small jobs use this model, so that all requests to the others are chats.
 */
const UTILITY_MODEL = "utility";

/**
 * What may stay in VS Code's own text, and why. A line that names Copilot or VS Code and
 * matches none of these is reported.
 */
const ACCEPTED: ReadonlyArray<readonly [line: RegExp, reason: string]> = [
  [/copilot_getNotebookSummary/, "the name of a tool"],
  [/^Session folder: |^- VSCODE_TARGET_SESSION_LOG: |^<file>.*<\/file>$|^<attachment filePath=/, "a path"],
  [/^\s*<description>.*<\/description>$/, "the description of a skill"],
  [/^The custom tools \(.*optimized specifically for the VS Code chat/, "about tools"],
  [/rendered as markdown by the VS Code UI/, "about the display"],
  [/^\* Ask questions about VS Code$|^The user works in an IDE called Visual Studio Code/, "about the user's editor"],
];

/**
 * What we change in each harness.
 */
const CHANGES = { Local: LOCAL_CHANGES, Copilot: COPILOT_CHANGES };

/**
 * The places in the workspace that quote our sentences and get into a prompt. The Copilot
 * harness describes the custom agents only in the tool for subagents.
 */
const QUOTED: Record<Harness, readonly string[]> = {
  Local: ["AGENTS.md", "copilot-instructions.md", "all.instructions.md", "skill", "agent", "mode"],
  Copilot: ["AGENTS.md", "copilot-instructions.md", "all.instructions.md", "skill", "mode"],
};

/**
 * What the buttons below the input box say, one of which is the mode.
 */
const MODE_LABELS = `[...document.querySelectorAll(".chat-input-toolbars .action-label, .chat-input-toolbar .action-label")]
  .map((label) => label.textContent.trim())`;

const ROOT = join(import.meta.dirname, "..", "..");
const binary = process.env["VSCODE_BIN"];

if (!binary) {
  throw new Error("Set VSCODE_BIN to the VS Code executable.");
}

const models = process.env["MODELS"]?.split(",") ?? MODELS;
const output = process.argv[2] ?? (await mkdtemp(join(tmpdir(), "omp-prompts-")));
const { name, version } = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
const workspace = await createWorkspace();

// Subagents come last, because VS Code offers their tool a little later than the rest.
const chatsOf = (harness: Harness, otherModes: readonly string[]): Chat[] => {
  const known = models.filter((model) => MODELS_FOR_MODES.includes(model));
  // With other models in MODELS, one of them has to do.
  const modeModels = known.length > 0 ? known : models.slice(0, 1);
  return [
    ...models.filter((model) => !modeModels.includes(model)).map((model) => ({ model: model, mode: "agent" })),
    ...modeModels.flatMap((model) => otherModes.map((mode) => ({ model: model, mode: mode }))),
    ...modeModels.flatMap((model) =>
      ["agent", QUOTING_AGENT].map((mode) => ({
        model: model,
        mode: mode,
        spoken: true,
      })),
    ),
    ...modeModels.map((model) => ({
      model: model,
      mode: "agent",
      subagents: SUBAGENTS[harness],
    })),
  ];
};

try {
  // Waits for all, so that each one can stop its VS Code even if another failed.
  const results = await Promise.allSettled([
    ...halves(chatsOf("Local", ["ask", "edit", "Plan", QUOTING_AGENT])).map((chats) => captureTwice("Local", chats)),
    ...halves(chatsOf("Copilot", [QUOTING_AGENT])).map((chats) => captureTwice("Copilot", chats)),
  ]);
  const failure = results.find((result) => result.status === "rejected");

  if (failure !== undefined) {
    throw failure.reason;
  }

  const prompts = results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));

  for (const { harness, chat, text } of prompts) {
    const file = join(output, `${harness}-${chat.mode}-${chat.model}`);
    await mkdir(output, { recursive: true });
    await writeFile(`${file}.before.txt`, text);
    await writeFile(`${file}.after.txt`, withoutCopilotMentions(text, harness));
  }

  process.exitCode = report(prompts) ? 0 : 1;
  console.log(`\nThe prompts are in ${output}`);
} finally {
  await rm(workspace, { recursive: true, force: true });
}

/**
 * Creates a workspace in which everything that a user can write into a system prompt
 * quotes the sentences that we change.
 */
async function createWorkspace(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "omp-workspace-"));
  const quote = (label: string) => `[quote ${label}]\n${QUOTES}\n[end ${label}]`;
  const description = (label: string) => `description: |\n${quote(label).replace(/^/gm, "  ")}`;
  const files = {
    "AGENTS.md": quote("AGENTS.md"),
    ".github/copilot-instructions.md": quote("copilot-instructions.md"),
    ".github/instructions/all.instructions.md": `---\napplyTo: '**'\n---\n${quote("all.instructions.md")}`,
    ".github/skills/quote/SKILL.md": `---\nname: quote\n${description("skill")}\n---\nDo nothing.`,
    ".github/agents/other.agent.md": `---\nname: other\n${description("agent")}\n---\nDo nothing.`,
    [`.github/agents/${QUOTING_AGENT}.agent.md`]: `---\nname: ${QUOTING_AGENT}\ndescription: Quotes\n---\n${quote("mode")}`,
  };

  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), `${text}\n`);
  }

  return folder;
}

/**
 * Like `capture`, but tries again if something took too long. Several VS Codes at once can
 * be too much for a small computer.
 */
async function captureTwice(harness: Harness, chats: readonly Chat[]): Promise<Prompt[]> {
  try {
    return await capture(harness, chats);
  } catch (error) {
    console.log(`Trying the ${harness} harness again. ${error}`);
    return capture(harness, chats);
  }
}

/**
 * Starts all chats in a VS Code of their own and returns the system prompts.
 */
async function capture(harness: Harness, chats: readonly Chat[]): Promise<Prompt[]> {
  const gateway = await startGateway();
  gateway.models = [UTILITY_MODEL, ...models].map((id) => ({ ...MODEL, id: id, name: id }));
  let subagents: readonly string[] = [];

  // Starts the subagents of the current chat once, and has the same answer for all else.
  const reply = (): Reply => {
    const tools = gateway.requests.at(-1)!.body.context.tools ?? [];
    const tool = tools.find((candidate: { name: string }) => candidate.name === SUBAGENT_TOOLS[harness]);

    if (tool === undefined || subagents.length === 0) {
      return textReply("Done.");
    }

    const calls = subagents.map((agent) => ({
      type: "toolCall",
      id: `call_${agent}`,
      name: tool.name,
      arguments: {
        // Local's name for it, and Copilot's.
        agentName: agent,
        agent_type: agent,
        name: agent,
        description: "Say hello",
        prompt: `${TASK}${agent}.`,
        mode: "sync",
      },
    }));
    subagents = [];
    return { events: replyEvents(calls) };
  };

  gateway.replies = { shift: reply } as unknown as Reply[];

  const window = await startWindow({
    binary: binary!,
    vsix: join(ROOT, `${name}-${version}.vsix`),
    workspace: workspace,
    settings: {
      "ompChatProvider.gatewayUrl": gateway.url,
      "ompChatProvider.removeCopilotMentions": false,
      // Registers the command that sends what was said to Voice Mode.
      "agents.voice.enabled": true,
      "chat.utilityModel": `omp-chat-provider/${MODEL.provider}/${UTILITY_MODEL}`,
      "chat.utilitySmallModel": `omp-chat-provider/${MODEL.provider}/${UTILITY_MODEL}`,
      "telemetry.telemetryLevel": "off",
    },
    modelGroups: [{ name: "OMP Chat Provider", vendor: "omp-chat-provider" }],
  });
  const { run } = window;

  try {
    void run("ompChatProvider.setToken").catch(() => {});
    await until("the token prompt", () =>
      window.page.evaluate(`document.querySelector('.quick-input-widget input')?.type === 'password'`),
    );
    await window.page.type(TOKEN);
    await window.page.press("Enter", 13);
    await until("the model list", async () => ((await run("models")) as string[]).length > 0);

    if (harness === "Local") {
      // Signed out, a new profile has the built-in Copilot Chat extension disabled.
      await until(
        "the extension commands",
        async () => (await run("commands")).includes("workbench.extensions.action.enableAll"),
        START_TIMEOUT,
      );
      await run("workbench.extensions.action.enableAll");
      await until(
        "the Copilot Chat extension",
        async () => (await run("commands")).includes("github.copilot.git.generateCommitMessage"),
        START_TIMEOUT,
      );
      await sleep(3000);
    }

    const type = harness === "Local" ? "local" : "agent-host-copilotcli";
    const openChat = `workbench.action.chat.openNewChatSessionInPlace.${type}`;
    // The Copilot harness registers this only when its own process has started.
    await until(`the ${harness} harness`, async () => (await run("commands")).includes(openChat), START_TIMEOUT);
    // Opens a new chat with a model and a mode.
    const select = async (chat: Chat) => {
      const { model, mode } = chat;
      const id = `${MODEL.provider}/${model}`;
      const options = {
        mode: mode,
        modelSelector:
          harness === "Local"
            ? { vendor: "omp-chat-provider", id: id }
            : { vendor: type, id: `omp-chat-provider/${id}` },
      };
      await run(openChat, "sidebar");
      // This fails while VS Code doesn't know the model yet, but not if it doesn't know the
      // mode. Then it keeps the old one without a word.
      await until(`${model} and ${mode} in ${harness}`, async () => {
        const opened = await run("workbench.action.chat.open", {
          ...options,
          query: "draft",
          isPartialQuery: true,
        }).then(
          () => true,
          () => false,
        );
        const labels = (await window.page.evaluate(MODE_LABELS)) as string[];
        return opened && labels.some((label) => label.toLowerCase() === mode.toLowerCase());
      });
    };

    // Once it knows the custom agent, it has read the workspace.
    await select({ model: models[0]!, mode: QUOTING_AGENT });
    const prompts: Prompt[] = [];

    for (const chat of chats) {
      const id = `${MODEL.provider}/${chat.model}`;
      await select(chat);
      const start = gateway.requests.length;
      subagents = chat.subagents ?? [];

      // Voice Mode itself needs a microphone and an account, but this is how it sends a message.
      const send = chat.spoken
        ? run("_chat.voice.acceptInput", "Say hello.")
        : run("workbench.action.chat.open", { query: "Say hello." });
      void send.catch(() => {});

      // The system prompt of the first request whose messages fit.
      const capturePrompt = async (mode: string, fits: (messages: string) => boolean) => {
        const request = await until(`the prompt of ${harness}, ${mode}, ${chat.model}`, () =>
          gateway.requests
            .slice(start)
            .find(
              (candidate) => candidate.body?.modelId === id && fits(JSON.stringify(candidate.body.context.messages)),
            ),
        );
        prompts.push({
          harness: harness,
          chat: { model: chat.model, mode: mode },
          text: request.body.context.systemPrompt.join("\n"),
        });
      };

      await capturePrompt(chat.spoken ? `${chat.mode}-voice` : chat.mode, (messages) => !messages.includes(TASK));

      for (const agent of chat.subagents ?? []) {
        await capturePrompt(
          `subagent-${agent}`,
          (messages) => messages.includes(`${TASK}${agent}.`) && !messages.includes('"toolCall"'),
        );
      }

      // The next chat must not open before this one has its answer.
      await sleep(500);
    }

    return prompts;
  } finally {
    await window.stop();
    await gateway.stop();
  }
}

/**
 * Prints what is changed, what is left and what is wrong. Returns whether all is well.
 */
function report(prompts: readonly Prompt[]): boolean {
  const changed = new Map<string, Set<string>>();
  const left = new Map<string, Set<string>>();
  const quotes = new Map<string, Set<string>>();
  const seen = new Set<string>();
  const used = new Set<RegExp>();
  let intact = 0;

  const add = (lines: Map<string, Set<string>>, line: string, prompt: Prompt) => {
    const { harness, chat } = prompt;
    const key = `[${harness}] ${line.replaceAll(chat.model, "<model>")}`;
    lines.set(
      key,
      (lines.get(key) ?? new Set()).add(chat.mode === "agent" ? chat.model : `${chat.model} (${chat.mode})`),
    );
  };

  for (const prompt of prompts) {
    const after = withoutCopilotMentions(prompt.text, prompt.harness);
    let own = prompt.text;
    let ownAfter = after;

    for (const [quote, label] of prompt.text.matchAll(/\[quote ([^\]]+)\][^]*?\[end \1\]/g)) {
      seen.add(`${prompt.harness}: ${label}`);

      if (after.includes(quote)) {
        intact++;
      } else {
        add(quotes, label!, prompt);
      }

      own = own.replace(quote, "");
      ownAfter = ownAfter.replace(quote, "");
    }

    // One after another, because some sentences only match once the one before them is cut.
    // Without the quotes, which contain them all.
    CHANGES[prompt.harness].reduce((text, [mention, replacement]) => {
      const result = text.replace(mention, replacement);

      if (result !== text) {
        used.add(mention);
      }

      return result;
    }, own);

    const remaining = new Set(ownAfter.split("\n"));

    for (const line of own.split("\n").filter((candidate) => !remaining.has(candidate))) {
      add(changed, line, prompt);
    }

    for (const line of remaining) {
      if (
        /copilot|VS Code|Visual Studio|Microsoft/i.test(line) &&
        !ACCEPTED.some(([accepted]) => accepted.test(line))
      ) {
        add(left, line, prompt);
      }
    }
  }

  const unused = [...LOCAL_CHANGES, ...COPILOT_CHANGES].filter(([mention]) => !used.has(mention));

  // Without a quote in the prompts, the check for it would say nothing.
  const missing = Object.entries(QUOTED)
    .flatMap(([harness, labels]) => labels.map((label) => `${harness}: ${label}`))
    .filter((place) => !seen.has(place));
  print("Lines that are changed or removed", changed);
  print("NEW: lines that name Copilot, VS Code or Microsoft and are neither changed nor accepted", left);
  print("WRONG: quotes in the user's own text that are changed", quotes);
  print("UNUSED: changes that no prompt needs", new Map(unused.map(([mention]) => [String(mention), new Set()])));
  print("MISSING: quotes that are in no prompt", new Map(missing.map((place) => [place, new Set()])));
  console.log(`\n${prompts.length} prompts, ${intact} quotes intact`);
  return left.size + quotes.size + unused.length + missing.length === 0;
}

function print(title: string, lines: ReadonlyMap<string, ReadonlySet<string>>): void {
  console.log(`\n${title}: ${lines.size}`);

  for (const [line, users] of lines) {
    console.log(`  ${line}${users.size > 0 ? `\n      ${users.size}: ${[...users].join(", ")}` : ""}`);
  }
}

function halves<Item>(items: readonly Item[]): Item[][] {
  const middle = Math.ceil(items.length / 2);
  return [items.slice(0, middle), items.slice(middle)].filter((half) => half.length > 0);
}
