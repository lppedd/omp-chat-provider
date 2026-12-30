/**
 * How the endpoint compares with the one before the change:
 *
 * - `different`: it has another address or token.
 * - `equivalent`: both lead to the same gateway with the same token, such as after the user
 *   has added `/v1` to the address. This is reported too, so that the extension can try
 *   again at once if it isn't connected.
 */
export type EndpointChange = "different" | "equivalent";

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
