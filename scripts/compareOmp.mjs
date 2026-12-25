/**
 * Compares `src/imageTokens/` with an OMP release: `npm run compare:omp`, or
 * `npm run compare:omp -- <version>` for a certain version. `docs/updateImageTokens.md`
 * explains what to do with the result.
 *
 * It downloads OMP's model catalog from npm into a temporary folder. For every chat model
 * in it that accepts images, it calculates the tokens of several image sizes with OMP's
 * code and with ours. Models that differ are listed, and make the script fail unless they
 * are in `ACCEPTED`.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

/**
 * Differences that we accept, because following OMP would mean to copy rules for single
 * models or providers.
 */
const ACCEPTED = [
  // OMP counts 1,089 instead of 1,120 tokens for four Gemini models of this plan.
  /^google-ai-ultra\//,
  // OMP doesn't recognize the version in `gpt-5-2` here and falls back to the rule for
  // the API.
  /^gitlab-duo\/duo-chat-gpt-5-2/,
  // Names without a version, which OMP maps to one by hand.
  /^openai\/gpt-daybreak-/,
  // A model for creating images, with its version at the end, and OpenRouter's name for
  // sending it requests in batches.
  /\/gemini-nano-banana-3(?::batch)?$/,
];

/**
 * Small, medium and large images, wide and tall ones, and some at the limits of the formulas.
 */
const SIZES = [
  [1, 1],
  [200, 200],
  [544, 544],
  [1000, 1000],
  [1092, 1092],
  [1920, 1080],
  [1080, 1920],
  [2000, 1500],
  [2576, 1449],
  [3840, 2160],
  [6000, 6000],
  [8000, 100],
  [30, 9000],
];

/**
 * Runs in Bun, next to OMP's packages, and prints the tokens and rules of all models as JSON.
 */
const PROGRAM = `
  import { getBundledModels, getBundledProviders } from "@oh-my-pi/pi-catalog/models";
  import { imageTokens as ompTokens, resolveImageTokenization } from "@oh-my-pi/pi-catalog/compat/image-tokenization";
  import { imageTokens } from ${ourFile("formulas.ts")};
  import { imageRule } from ${ourFile("rules.ts")};

  const sizes = ${JSON.stringify(SIZES)}.map(([width, height]) => ({ width: width, height: height }));
  const models = getBundledProviders()
    .flatMap((provider) => getBundledModels(provider))
    .filter((model) => model.input.includes("image") && (model.kind ?? "chat") === "chat")
    .map((model) => {
      const { provider, id, api } = model;
      const ompRule = resolveImageTokenization(model);
      const ourRule = imageRule({ gatewayId: provider + "/" + id, api: api });
      return {
        provider: provider,
        id: id,
        api: api,
        ompRule: ompRule,
        ourRule: ourRule,
        omp: ompRule && sizes.map((size) => ompTokens(ompRule, size)),
        ours: sizes.map((size) => imageTokens(ourRule, size)),
      };
    });
  await Bun.write("models.json", JSON.stringify(models));
`;

const run = promisify(execFile);
const version = process.argv[2] ?? "latest";
const folder = await mkdtemp(join(tmpdir(), "compare-omp-"));

try {
  const models = await calculate();
  const manifest = join(folder, "node_modules", "@oh-my-pi", "pi-catalog", "package.json");
  report(models, JSON.parse(await readFile(manifest, "utf8")).version);
} finally {
  await rm(folder, { recursive: true, force: true });
}

/**
 * Installs OMP's catalog and runs `PROGRAM`. OMP is written for Bun and doesn't load in
 * Node, so Bun is installed too.
 */
async function calculate() {
  await writeFile(join(folder, "package.json"), "{}");
  await writeFile(join(folder, "program.ts"), PROGRAM);
  await run(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", `@oh-my-pi/pi-catalog@${version}`, "bun"],
    { cwd: folder, shell: process.platform === "win32" },
  );

  // The package "bun" is only a placeholder until its install script has run. No other
  // package's script is run.
  await run(process.execPath, [join("node_modules", "bun", "install.js")], { cwd: folder });
  await run(join(folder, "node_modules", "bun", "bin", "bun.exe"), ["program.ts"], { cwd: folder });
  return JSON.parse(await readFile(join(folder, "models.json"), "utf8"));
}

/**
 * The path of one of our files, as a string literal for `PROGRAM`.
 */
function ourFile(name) {
  return JSON.stringify(join(import.meta.dirname, "..", "src", "imageTokens", name));
}

/**
 * Prints the models that differ, grouped by the two rules, and sets the exit code.
 */
function report(models, installed) {
  const compared = models.filter((model) => model.omp !== undefined);
  const different = compared.filter((model) => model.omp.join() !== model.ours.join());
  const accepted = different.filter((model) =>
    ACCEPTED.some((pattern) => pattern.test(`${model.provider}/${model.id}`)),
  );
  const unexpected = different.filter((model) => !accepted.includes(model));
  console.log(
    `OMP ${installed}: ${compared.length} models compared, ${models.length - compared.length} without a rule.`,
  );
  console.log(`${accepted.length} accepted differences, ${unexpected.length} others.`);

  for (const [rules, group] of Map.groupBy(unexpected, (model) => JSON.stringify([model.ompRule, model.ourRule]))) {
    const [ompRule, ourRule] = JSON.parse(rules);
    console.log(`\nOMP:  ${JSON.stringify(ompRule)}\nHere: ${JSON.stringify(ourRule)}`);

    for (const { provider, id, api } of group) {
      console.log(`  ${provider}/${id} (${api})`);
    }
  }

  process.exitCode = unexpected.length === 0 ? 0 : 1;
}
