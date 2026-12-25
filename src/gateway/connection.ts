/**
 * Where the gateway is and how to sign in to it. Both can change while VS Code runs, so
 * they are read anew for every request.
 */
export interface Connection {
  readonly url: string;

  /**
   * The token for the gateway at `url`, or `undefined` if none was entered for it.
   */
  readonly token: (url: string) => Promise<string | undefined>;
}
