/**
 * Tokens for what the container cannot create itself. Classes are their own tokens.
 */
import type { ExtensionContext, LogOutputChannel } from "vscode";
import type { Connection } from "./gateway/connection.ts";
import { createType } from "@lppedd/di-wise-neo";

/**
 * What VS Code hands to the extension when it starts: secrets, stored state and storage
 * folders.
 */
export const IExtensionContext = createType<ExtensionContext>("ExtensionContext");

/**
 * The "OMP Chat Provider" channel in VS Code's Output panel.
 */
export const ILog = createType<LogOutputChannel>("Log");

/**
 * Where the gateway is and how to sign in to it. `ConnectionSettings` provides it, and
 * tests replace it.
 */
export const IConnection = createType<Connection>("Connection");
