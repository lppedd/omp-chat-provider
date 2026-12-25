import type { Event } from "vscode";

/**
 * How serious a notice is. With an error, the models can't be used. With a warning,
 * something else is missing. Information is only good to know.
 */
export type Severity = "error" | "warning" | "information";

/**
 * Something the user should know, for as long as it is true. `title` is a short sentence.
 * What stands between backticks in either text is shown as code.
 */
export interface Notice {
  readonly severity: Severity;
  readonly title: string;

  /**
   * The reason, or what to do about it.
   */
  readonly detail?: string;
}

/**
 * A component that has something to tell the user. The status bar item shows the notices of
 * all sources that `activate` registers as `INoticeSource`.
 *
 * A source only reports what it knows first-hand. If its problem is just the consequence of
 * one that another source reports, it stays silent.
 */
export interface NoticeSource {
  /**
   * What the user should know at the moment. Empty if there is nothing.
   */
  readonly notices: readonly Notice[];

  /**
   * Fires when `notices` may have changed.
   */
  readonly onDidChangeNotices: Event<void>;
}
