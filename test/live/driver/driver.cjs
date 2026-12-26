const { createServer } = require("node:http");
const vscode = require("vscode");

/**
 * Questions about VS Code's state that no command answers.
 */
const queries = {
  models: async () => (await vscode.lm.selectChatModels()).map((model) => `${model.vendor}/${model.id}`),
  imageTokens: () => countScreenshot(),
  commands: () => vscode.commands.getCommands(true),
  commitMessage: async () => repository()?.inputBox.value ?? null,
  removesCopilotMentions: () => vscode.workspace.getConfiguration("ompChatProvider").get("removeCopilotMentions"),
  changes: async () => repository()?.state.workingTreeChanges.length ?? 0,
};

/**
 * Asks every model how many tokens a full HD image has. VS Code passes the question on to
 * the extension.
 */
async function countScreenshot() {
  // A PNG up to its size, which is all that the extension reads.
  const image = Buffer.from("89504e470d0a1a0a0000000d494844520000078000000438", "hex");
  const message = vscode.LanguageModelChatMessage.User([vscode.LanguageModelDataPart.image(image, "image/png")]);
  const models = await vscode.lm.selectChatModels();
  return Object.fromEntries(
    await Promise.all(models.map(async (model) => [`${model.vendor}/${model.id}`, await model.countTokens(message)])),
  );
}

function repository() {
  return vscode.extensions.getExtension("vscode.git")?.exports?.getAPI(1).repositories[0];
}

/**
 * Runs the `{ command, args }` posted to DRIVER_PORT, or answers one of the queries above.
 */
exports.activate = (context) => {
  const server = createServer(async (request, response) => {
    let text = "";

    for await (const chunk of request) {
      text += chunk;
    }

    try {
      const { command, args = [] } = JSON.parse(text);
      const result = await (queries[command]?.() ?? vscode.commands.executeCommand(command, ...args));
      response.end(
        JSON.stringify({ result: result }, (_key, value) => (typeof value === "bigint" ? String(value) : value)) ??
          "{}",
      );
    } catch (error) {
      response.end(JSON.stringify({ error: String(error?.stack ?? error) }));
    }
  });
  server.listen(Number(process.env.DRIVER_PORT), "127.0.0.1");
  context.subscriptions.push({ dispose: () => server.close() });
};
