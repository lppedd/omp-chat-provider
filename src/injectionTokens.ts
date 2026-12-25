/**
 * Tokens for what the container cannot create itself. Classes are their own tokens.
 */
import type { ExtensionContext, LogOutputChannel } from "vscode";
import type { GatewayEndpoint } from "./gateway/endpoint.ts";
import type { NoticeSource } from "./notices.ts";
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
 * Where the gateway is and how to sign in to it. `StoredGatewayEndpoint` provides it, and
 * tests replace it.
 */
export const IGatewayEndpoint = createType<GatewayEndpoint>("GatewayEndpoint");

/**
 * What the status bar item shows notices of. Several components are registered for it, and
 * the order counts for notices that are equally serious.
 */
export const INoticeSource = createType<NoticeSource>("NoticeSource");
