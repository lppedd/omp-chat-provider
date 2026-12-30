/**
 * What has changed. After `replaced`, the address or the token is another one.
 * After `rewritten`, the user has only entered the same address in another form, such as with `/v1`.
 */
export type EndpointChange = "replaced" | "rewritten";

/**
 * Where the gateway is and how to sign in to it. Both can change while VS Code runs, so
 * they are read anew for every request.
 */
export interface GatewayEndpoint {
  /**
   * Calls the listener when the user has changed the address or the token.
   */
  readonly onDidChange: (listener: (change: EndpointChange) => void) => { dispose(): void };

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
