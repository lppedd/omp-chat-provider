/**
 * The ids of the extension's commands. `package.json` lists the same ones, with their titles.
 */
export const enum CommandId {
  Manage = "ompChatProvider.manage",
  Configure = "ompChatProvider.configure",
  SetToken = "ompChatProvider.setToken",
  RefreshModels = "ompChatProvider.refreshModels",
  RetryConnection = "ompChatProvider.retryConnection",
  ShowQuotas = "ompChatProvider.showQuotas",
  SetUtilityModels = "ompChatProvider.setUtilityModels",
  ClearToken = "ompChatProvider.clearToken",
  CheckThinking = "ompChatProvider.checkThinking",
  ShowLogs = "ompChatProvider.showLogs",
}
