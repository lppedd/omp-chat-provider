import type { QuickPickItem } from "vscode";
import type { OmpModel } from "../chat/models.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { commands, QuickPickItemKind } from "vscode";
import { formatEffort } from "../chat/models.ts";
import { ModelRegistry } from "../chat/registry.ts";
import { CommandId } from "../extension/commandId.ts";
import { GatewaySetup } from "../extension/gatewaySetup.ts";
import { checkUrl, ConnectionSettings } from "../extension/settings.ts";
import { UtilityModels } from "../extension/utilityModels.ts";
import { timeZone } from "../quota/format.ts";
import { Quotas } from "../quota/quotas.ts";
import { errorMessage, plainText } from "../shared.ts";
import { Panel } from "./panel.ts";
import { modelRows, quotaRows } from "./rows.ts";

/**
 * The lists and input boxes that the wizard can show.
 */
const enum Step {
  Menu,
  Url,
  Token,
  Quotas,
  Model,
  Effort,
}

/**
 * Asks for the token.
 */
interface TokenState {
  readonly step: Step.Token;

  /**
   * The new address, if the user has just entered one. It is saved with the token.
   */
  readonly url?: string;
}

/**
 * Asks for the thinking effort of a model.
 */
interface EffortState {
  readonly step: Step.Effort;
  readonly model: OmpModel;
}

/**
 * A step, with what it needs to know from the ones before.
 */
type State = { readonly step: Step.Menu | Step.Url | Step.Quotas | Step.Model } | TokenState | EffortState;

/**
 * An entry of the menu. It leads to a step, or runs a command that asks nothing.
 */
type MenuEntry = QuickPickItem &
  (
    | { readonly step: Step.Url | Step.Token | Step.Quotas | Step.Model }
    | { readonly command: CommandId.Refresh | CommandId.ClearToken | CommandId.ShowLogs }
  );

/**
 * The entries of the menu, in this order.
 */
const MENU: readonly MenuEntry[] = [
  {
    label: "$(plug) Configure Gateway Connection",
    step: Step.Url,
  },
  {
    label: "$(key) Set Gateway Token",
    step: Step.Token,
  },
  {
    label: "$(refresh) Refresh Models",
    command: CommandId.Refresh,
  },
  {
    label: "$(graph) Show Quotas",
    step: Step.Quotas,
  },
  {
    label: "$(sparkle) Set Utility Model",
    step: Step.Model,
  },
  {
    label: "$(trash) Clear Stored Gateway Token",
    command: CommandId.ClearToken,
  },
  {
    label: "$(output) Show Logs",
    command: CommandId.ShowLogs,
  },
];

/**
 * The last entry of the list of quotas, which leads to the menu.
 */
const MANAGE: QuickPickItem = {
  label: "$(gear) Manage OMP Chat Provider…",
};

/**
 * Asks the user everything that the extension needs to know, and passes the answers on to the
 * components that act on them.
 *
 * It is a loop that shows one step after the other. Every step decides what comes next. The
 * wizard can start at the menu or directly at another step. It keeps nothing between two runs.
 */
export class ManagementWizard {
  constructor(
    @Inject(Panel) private readonly panel: Panel,
    @Inject(ConnectionSettings) private readonly settings: ConnectionSettings,
    @Inject(GatewaySetup) private readonly gatewaySetup: GatewaySetup,
    @Inject(ModelRegistry) private readonly registry: ModelRegistry,
    @Inject(UtilityModels) private readonly utilityModels: UtilityModels,
    @Inject(Quotas) private readonly quotas: Quotas,
  ) {}

  /**
   * Shows the menu, which leads to everything else.
   */
  async manage(): Promise<void> {
    await this.run({ step: Step.Menu });
  }

  /**
   * Asks for the address and the token. If the user cancels either, nothing changes.
   */
  async configure(): Promise<void> {
    await this.run({ step: Step.Url });
  }

  /**
   * Asks only for the token.
   */
  async setToken(): Promise<void> {
    await this.run({ step: Step.Token });
  }

  /**
   * Shows the quotas of all accounts.
   */
  async showQuotas(): Promise<void> {
    await this.run({ step: Step.Quotas });
  }

  /**
   * Asks for a utility model and, if it has several, a thinking effort.
   */
  async setUtilityModel(): Promise<void> {
    await this.run({ step: Step.Model });
  }

  /**
   * Shows a step, then those that follow it, until there is none or the user cancels.
   */
  private async run(first: State): Promise<void> {
    let state: State | undefined = first;

    while (state !== undefined) {
      state = await this.show(state);
    }
  }

  private async show(state: State): Promise<State | undefined> {
    switch (state.step) {
      case Step.Menu:
        return this.showMenu();
      case Step.Url:
        return this.askUrl();
      case Step.Token:
        return this.askToken(state);
      case Step.Quotas:
        return this.showQuotaList();
      case Step.Model:
        return this.askModel();
      case Step.Effort:
        return this.askEffort(state);
    }
  }

  private async showMenu(): Promise<State | undefined> {
    const picked = await this.panel.pick({
      title: "OMP Chat Provider",
      placeholder: this.connectionStatus(),
      items: MENU,
    });

    if (picked === undefined) {
      return undefined;
    }

    if ("command" in picked) {
      await commands.executeCommand(picked.command);
      return undefined;
    }

    return { step: picked.step };
  }

  private async askUrl(): Promise<State | undefined> {
    const url = await this.panel.input({
      title: "OMP Gateway URL",
      prompt: 'Address of the gateway started with "omp auth-gateway serve".',
      value: this.settings.url,
      validate: checkUrl,
    });

    if (url === undefined) {
      return undefined;
    }

    return { step: Step.Token, url: url };
  }

  /**
   * Asks for the token, which is empty if the gateway runs without one. Then connects.
   */
  private async askToken({ url }: TokenState): Promise<State | undefined> {
    const token = await this.panel.input({
      title: "OMP Gateway Token",
      prompt: 'Paste the output of "omp auth-gateway token". Leave empty if the gateway runs with --no-auth.',
      password: true,
    });

    if (token === undefined) {
      return undefined;
    }

    await this.gatewaySetup.connect(token, url);
    return undefined;
  }

  /**
   * Shows the quotas with more details than the tooltip of the item in the status bar. The
   * rows are only there to be read, except for the last one.
   */
  private async showQuotaList(): Promise<State | undefined> {
    const picked = await this.panel.pick({
      title: "OMP Quotas",
      placeholder: `Limits of the accounts behind your OMP gateway (all times ${timeZone()})`,
      items: this.quotas
        .refresh()
        .then(() => [
          ...quotaRows(this.quotas.accounts, this.quotas.error),
          { label: "", kind: QuickPickItemKind.Separator },
          MANAGE,
        ]),
    });
    return picked === MANAGE ? { step: Step.Menu } : undefined;
  }

  private async askModel(): Promise<State | undefined> {
    const picked = await this.panel.pick({
      title: "Set Utility Model",
      placeholder: "Pick a small, fast model for commit messages, chat titles and summaries",
      items: this.registry.refresh().then(modelRows),
    });
    const model = picked?.model;

    if (model === undefined) {
      return undefined;
    }

    if (model.efforts.length <= 1) {
      await this.utilityModels.set(model);
      return undefined;
    }

    return { step: Step.Effort, model: model };
  }

  private async askEffort({ model }: EffortState): Promise<State | undefined> {
    const picked = await this.panel.pick({
      title: "Set Utility Thinking Effort",
      placeholder: "Lower is faster and cheaper",
      items: model.efforts.map((value) => ({ label: formatEffort(value), value: value })),
    });

    if (picked === undefined) {
      return undefined;
    }

    await this.utilityModels.set(model, picked.value);
    return undefined;
  }

  private connectionStatus(): string {
    const { error, models } = this.registry;
    return error === undefined
      ? `${models.length} chat models from ${this.settings.url}`
      : plainText(`Error: ${errorMessage(error)}`);
  }
}
