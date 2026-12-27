import type { QuickPickItem } from "vscode";
import type { OmpModel } from "../chat/models.ts";
import type { Setting } from "../extension/settings.ts";
import type { UtilityModelSetting } from "../extension/utilityModels.ts";
import type { Back } from "./panel.ts";
import type { ModelRow } from "./rows.ts";
import { Inject } from "@lppedd/di-wise-neo";
import { commands, window } from "vscode";
import { formatEffort } from "../chat/models.ts";
import { ModelRegistry } from "../chat/registry.ts";
import { ReplyStore } from "../chat/replyStore.ts";
import { CommandId } from "../extension/commandId.ts";
import { GatewayConnection } from "../extension/gatewayConnection.ts";
import { GatewaySetup } from "../extension/gatewaySetup.ts";
import { checkToken, StoredGatewayEndpoint } from "../extension/storedGatewayEndpoint.ts";
import { checkUrl, ExtensionSettings, normalizeUrl } from "../extension/settings.ts";
import { UTILITY_JOBS, UTILITY_NAMES, UtilityModels } from "../extension/utilityModels.ts";
import { Quotas } from "../quota/quotas.ts";
import { errorMessage, plainText } from "../shared.ts";
import { timeZone } from "../time.ts";
import { BACK, Panel } from "./panel.ts";
import { modelRows, quotaRows, thinkingRows, UNSET_ROW, utilityRows } from "./rows.ts";

/**
 * The lists and input boxes that the wizard can show.
 */
const enum Step {
  Menu,
  Url,
  Token,
  Quotas,
  Utility,
  Model,
  Effort,
  Thinking,
}

/**
 * What every step has.
 */
interface StepState<Id extends Step> {
  readonly step: Id;

  /**
   * Where the Back arrow leads. Without it, there is no arrow.
   */
  readonly back?: State | undefined;
}

interface MenuState extends StepState<Step.Menu> {
  /**
   * The entry that was picked before going back.
   */
  readonly active?: MenuEntry;
}

interface UrlState extends StepState<Step.Url> {
  /**
   * The address that was entered before going back. Otherwise it is the saved one.
   */
  readonly url?: string;
}

interface TokenState extends StepState<Step.Token> {
  /**
   * The new address, if the user has just entered one. It is saved with the token.
   */
  readonly url?: string;
}

type QuotasState = StepState<Step.Quotas>;

interface UtilityState extends StepState<Step.Utility> {
  /**
   * The setting that was picked before going back.
   */
  readonly active?: UtilityModelSetting;
}

interface ModelState extends StepState<Step.Model> {
  readonly setting: UtilityModelSetting;

  /**
   * The rows that were already loaded before going back.
   */
  readonly rows?: readonly ModelRow[];

  /**
   * The row that was picked before going back.
   */
  readonly active?: ModelRow;
}

interface EffortState extends StepState<Step.Effort> {
  readonly setting: UtilityModelSetting;
  readonly model: OmpModel;
}

type ThinkingState = StepState<Step.Thinking>;

type State = MenuState | UrlState | TokenState | QuotasState | UtilityState | ModelState | EffortState | ThinkingState;

/**
 * What comes after a step: another one, the one before with `BACK`, or nothing.
 */
type Next = State | Back | undefined;

/**
 * An entry of the menu. It leads to a step, or runs a command that asks nothing.
 */
type MenuEntry = QuickPickItem &
  (
    | { readonly step: Step.Url | Step.Token | Step.Quotas | Step.Utility | Step.Thinking }
    | {
        readonly command:
          CommandId.RefreshModels | CommandId.RetryConnection | CommandId.ClearToken | CommandId.ShowLogs;
      }
  );

/**
 * The entry that reads the models again.
 */
const REFRESH_MODELS: MenuEntry = {
  label: "$(refresh) Refresh Models",
  command: CommandId.RefreshModels,
};

/**
 * Takes the place of `REFRESH_MODELS`, but as the first entry, while the gateway can't be
 * reached. Both do the same, because connecting means reading the models.
 */
const RETRY_CONNECTION: MenuEntry = {
  label: "$(refresh) Retry Connection",
  command: CommandId.RetryConnection,
};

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
  REFRESH_MODELS,
  {
    label: "$(graph) Show Quotas",
    step: Step.Quotas,
  },
  {
    label: "$(sparkle) Set Utility Models",
    step: Step.Utility,
  },
  {
    label: "$(trash) Clear Stored Gateway Token",
    command: CommandId.ClearToken,
  },
  {
    label: "$(thinking) Check Saved Thinking",
    description: "$(warning) Cannot be undone",
    step: Step.Thinking,
  },
  {
    label: "$(output) Show Logs",
    command: CommandId.ShowLogs,
  },
];

/**
 * Asks the user everything that the extension needs to know, and passes the answers on to
 * the components that act on them.
 *
 * It is a loop that shows one step after the other. Every step decides what comes next,
 * and where the Back arrow of the next one leads. The wizard can start at the menu or
 * directly at another step, which then has no arrow. It keeps nothing between two runs.
 */
export class ManagementWizard {
  constructor(
    @Inject(Panel) private readonly panel: Panel,
    @Inject(ExtensionSettings) private readonly settings: ExtensionSettings,
    @Inject(StoredGatewayEndpoint) private readonly endpoint: StoredGatewayEndpoint,
    @Inject(GatewaySetup) private readonly gatewaySetup: GatewaySetup,
    @Inject(GatewayConnection) private readonly connection: GatewayConnection,
    @Inject(ModelRegistry) private readonly registry: ModelRegistry,
    @Inject(UtilityModels) private readonly utilityModels: UtilityModels,
    @Inject(Quotas) private readonly quotas: Quotas,
    @Inject(ReplyStore) private readonly store: ReplyStore,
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
   * Asks which utility model to set, then for the model and, if it has several, a thinking
   * effort.
   */
  async setUtilityModels(): Promise<void> {
    await this.run({ step: Step.Utility });
  }

  /**
   * Shows how much thinking is saved, and offers to delete it.
   */
  async checkThinking(): Promise<void> {
    await this.run({ step: Step.Thinking });
  }

  /**
   * Shows a step, then those that follow it, until there is none or the user cancels.
   */
  private async run(first: State): Promise<void> {
    let state: State | undefined = first;

    while (state !== undefined) {
      const next: Next = await this.show(state);
      state = next === BACK ? state.back : next;
    }
  }

  private async show(state: State): Promise<Next> {
    switch (state.step) {
      case Step.Menu:
        return this.showMenu(state);
      case Step.Url:
        return this.askUrl(state);
      case Step.Token:
        return this.askToken(state);
      case Step.Quotas:
        return this.showQuotaList(state);
      case Step.Utility:
        return this.askUtility(state);
      case Step.Model:
        return this.askModel(state);
      case Step.Effort:
        return this.askEffort(state);
      case Step.Thinking:
        return this.askAboutThinking(state);
    }
  }

  private async showMenu(state: MenuState): Promise<Next> {
    const picked = await this.panel.pick({
      title: "OMP Chat Provider",
      placeholder: this.connectionStatus(),
      items: this.menuEntries(),
      isActive: (entry) => entry === state.active,
    });

    if (picked === undefined || picked === BACK) {
      return picked;
    }

    if ("command" in picked) {
      await commands.executeCommand(picked.command);
      return undefined;
    }

    return {
      step: picked.step,
      back: { ...state, active: picked },
    };
  }

  private async askUrl(state: UrlState): Promise<Next> {
    const url = await this.panel.input({
      title: "OMP Gateway URL",
      prompt: 'Address of the gateway started with "omp auth-gateway serve".',
      value: state.url ?? enteredText(this.settings.getGatewayUrl()),
      validate: checkUrl,
      canGoBack: state.back !== undefined,
    });

    if (url === undefined || url === BACK) {
      return url;
    }

    return {
      step: Step.Token,
      url: url,
      back: { ...state, url: url },
    };
  }

  /**
   * Asks for the token, which is empty if the gateway runs without one. Then connects.
   */
  private async askToken(state: TokenState): Promise<Next> {
    // A token belongs to an address, so a valid one has to be there first.
    if (state.url === undefined && this.settings.getGatewayUrl().status !== "ok") {
      return { step: Step.Url, back: state.back };
    }

    const url = state.url ?? this.endpoint.getUrl();
    const token = await this.panel.input({
      title: "OMP Gateway Token",
      prompt: 'Paste the output of "omp auth-gateway token". Leave empty if the gateway runs with --no-auth.',
      // Hidden like a password. Enter keeps it.
      value: this.endpoint.getToken(normalizeUrl(url)).then((stored) => stored ?? ""),
      password: true,
      validate: checkToken,
      canGoBack: state.back !== undefined,
    });

    if (token === undefined || token === BACK) {
      return token;
    }

    await this.gatewaySetup.connect(url, token);
    return undefined;
  }

  /**
   * Shows the quotas with more details than the tooltip of the item in the status bar.
   * The rows are only there to be read, so picking one just closes the list.
   */
  private async showQuotaList(state: QuotasState): Promise<Next> {
    const picked = await this.panel.pick({
      title: "OMP Quotas",
      placeholder: `Limits of the accounts behind your OMP gateway (all times ${timeZone()})`,
      items: this.quotas.refresh().then((error) => quotaRows(this.quotas.accounts, error)),
      canFilter: false,
      canGoBack: state.back !== undefined,
    });
    return picked === BACK ? BACK : undefined;
  }

  /**
   * Asks which of VS Code's two utility models to set, and shows what they are now.
   */
  private async askUtility(state: UtilityState): Promise<Next> {
    const picked = await this.panel.pick({
      title: "Set Utility Models",
      placeholder: "Besides your chat model, VS Code uses two more for smaller jobs. Pick the one to set.",
      items: utilityRows((setting) => this.utilityModels.getModelName(setting, this.registry.models)),
      isActive: (row) => row.setting === state.active,
      canGoBack: state.back !== undefined,
    });

    if (picked === undefined || picked === BACK) {
      return picked;
    }

    const { setting } = picked;
    return {
      step: Step.Model,
      setting: setting,
      back: { ...state, active: setting },
    };
  }

  /**
   * Asks for a utility model, or offers to unset the one that is set. That one is
   * highlighted or, after going back, the row that was picked.
   */
  private async askModel(state: ModelState): Promise<Next> {
    const { setting, active } = state;
    const advice = setting === "utilitySmallModel" ? "small, fast model" : "model";
    const rows = state.rows ?? this.loadModelRows(setting);
    const isCurrent = (row: ModelRow): boolean =>
      row.model !== undefined && this.utilityModels.hasModel(setting, row.model);
    const picked = await this.panel.pick({
      title: `Set ${UTILITY_NAMES[setting]}`,
      placeholder: `Pick a ${advice} for ${UTILITY_JOBS[setting]}`,
      items: rows,
      isActive: active === undefined ? isCurrent : (row) => row === active,
      canGoBack: state.back !== undefined,
    });

    if (picked === undefined || picked === BACK) {
      return picked;
    }

    if (picked === UNSET_ROW) {
      await this.utilityModels.unsetModel(setting);
      return undefined;
    }

    const { model } = picked;

    if (model === undefined) {
      return undefined;
    }

    if (model.efforts.length <= 1) {
      await this.utilityModels.setModel(setting, model);
      return undefined;
    }

    return {
      step: Step.Effort,
      setting: setting,
      model: model,
      back: { ...state, rows: await rows, active: picked },
    };
  }

  private async loadModelRows(setting: UtilityModelSetting): Promise<ModelRow[]> {
    await this.connection.refresh();
    const rows = modelRows(this.registry.models, this.connection.error);
    return this.utilityModels.isSetByUser(setting) ? [UNSET_ROW, ...rows] : rows;
  }

  private async askEffort(state: EffortState): Promise<Next> {
    const { setting, model } = state;
    const picked = await this.panel.pick({
      title: "Set Utility Thinking Effort",
      placeholder: "Lower is faster and cheaper",
      items: model.efforts.map((value) => ({ label: formatEffort(value), value: value })),
      isActive: (row) => this.utilityModels.hasEffort(setting, model, row.value),
      canGoBack: state.back !== undefined,
    });

    if (picked === undefined || picked === BACK) {
      return picked;
    }

    await this.utilityModels.setModel(setting, model, picked.value);
    return undefined;
  }

  /**
   * Shows how much thinking is saved, and deletes it if the user picks that.
   * The list can't be filtered. Otherwise VS Code would highlight the best match for what
   * is typed, which can be the row that deletes.
   */
  private async askAboutThinking(state: ThinkingState): Promise<Next> {
    const picked = await this.panel.pick({
      title: "Check Saved Thinking",
      placeholder: "This is only a copy of the models' thinking. Your chats stay in VS Code.",
      items: this.store.measure().then(thinkingRows),
      canFilter: false,
      canGoBack: state.back !== undefined,
    });

    if (picked === BACK) {
      return BACK;
    }

    if (picked?.clears) {
      await this.store.clear();
      void window.showInformationMessage("The saved thinking was cleared.");
    }

    return undefined;
  }

  /**
   * Offers to try again first if that can help. The Command Palette follows the same rule.
   */
  private menuEntries(): readonly MenuEntry[] {
    return this.connection.canRetry ? [RETRY_CONNECTION, ...MENU.filter((entry) => entry !== REFRESH_MODELS)] : MENU;
  }

  private connectionStatus(): string {
    const { error, state } = this.connection;

    // This also covers an address that isn't valid, so `getUrl` doesn't throw below.
    if (error !== undefined) {
      return plainText(`Error: ${errorMessage(error)}`);
    }

    const url = this.endpoint.getUrl();
    return state === "connecting" ? `Connecting to ${url}…` : `${this.registry.models.length} chat models from ${url}`;
  }
}

/**
 * What the user finds in the box for a setting. A wrong entry is there to be corrected.
 */
function enteredText(setting: Setting<string>): string {
  switch (setting.status) {
    case "ok":
      return setting.value;
    case "missing":
      return "";
    case "error":
      return setting.entered;
  }
}
