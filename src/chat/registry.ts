import type { Disposable } from "vscode";
import type { OmpModel } from "./models.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { EventEmitter } from "vscode";
import { GatewayConnection } from "../extension/gatewayConnection.ts";
import { toOmpModels } from "./models.ts";

/**
 * Keeps the chat models that the gateway offers, in the form that VS Code wants.
 */
export class ModelRegistry {
  private readonly changed = new EventEmitter<void>();
  private readonly subscription: Disposable;
  private known: readonly OmpModel[] = [];

  /**
   * The current models as text, to notice whether an answer changed anything.
   */
  private fingerprint = "[]";

  /**
   * Fires when the list of models is no longer the same.
   */
  readonly onDidChangeModels = this.changed.event;

  constructor(@Inject(GatewayConnection) private readonly connection: GatewayConnection) {
    this.subscription = connection.onDidChangeState(() => this.update());
    // The connection may be older than this.
    this.update();
  }

  /**
   * The models of the gateway's last answer. They stay while the gateway is away.
   */
  get models(): readonly OmpModel[] {
    return this.known;
  }

  dispose(): void {
    this.subscription.dispose();
    this.changed.dispose();
  }

  /**
   * Takes over the models and tells VS Code about them, but only if they changed.
   */
  private update(): void {
    const models = toOmpModels(this.connection.discovery?.models ?? []);
    const fingerprint = JSON.stringify(models);

    if (fingerprint !== this.fingerprint) {
      this.fingerprint = fingerprint;
      this.known = models;
      this.changed.fire();
    }
  }
}
