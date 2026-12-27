/**
 * The ids of the extension's commands. `package.json` lists the same ones, with their titles.
 */
export const enum CommandId {
  Manage = "ompChatProvider.manage",
  Configure = "ompChatProvider.configure",
  SetToken = "ompChatProvider.setToken",
  RefreshModels = "ompChatProvider.refreshModels",
  RetryConnection = "ompChatProvider.retryConnection",
  StopGateway = "ompChatProvider.stopGateway",
  ShowQuotas = "ompChatProvider.showQuotas",
  SetUtilityModel = "ompChatProvider.setUtilityModel",
  ClearToken = "ompChatProvider.clearToken",
  ShowLogs = "ompChatProvider.showLogs",
}
