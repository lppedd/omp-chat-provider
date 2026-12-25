/**
 * Where the gateway is and how to sign in to it. Both can change while VS Code runs, so
 * they are read anew for every request.
 */
export interface GatewayEndpoint {
  /**
   * Calls the listener when the address or the token has changed.
   */
  readonly onDidChange: (listener: () => void) => { dispose(): void };

  /**
   * The address without a slash or `/v1` at the end, so that a path can follow.
   *
   * @throws {GatewayUrlError} if the settings have none, or one that isn't valid.
   */
  getUrl(): string;

  /**
   * The token for the gateway at `url`, or `undefined` if none was entered for it.
   */
  getToken(url: string): Promise<string | undefined>;
}
