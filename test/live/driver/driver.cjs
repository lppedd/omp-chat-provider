const { createServer } = require("node:http");
const vscode = require("vscode");

/**
 * Questions about VS Code's state that no command answers.
 */
const queries = {
  models: async () => (await vscode.lm.selectChatModels()).map(({ vendor, id }) => `${vendor}/${id}`),
  commands: () => vscode.commands.getCommands(true),
  commitMessage: async () => repository()?.inputBox.value ?? null,
  changes: async () => repository()?.state.workingTreeChanges.length ?? 0,
};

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
