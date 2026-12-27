/**
 * Whether a value is an object with string keys. Arrays don't count.
 *
 * Everything that arrives from the gateway is `unknown` at first. This and the helpers
 * below are how its fields are checked before use.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The message of an error, or the value itself as text, because JavaScript can throw anything.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Puts what stands between backticks into quotes. Our messages mark commands with
 * backticks, which a chat shows as code. Notifications, input boxes and quick picks can't
 * format text and would show the backticks themselves.
 */
export function plainText(text: string): string {
  return text.replace(/`([^`]*)`/g, '"$1"');
}

/**
 * Writes thousands and millions in short.
 */
const shortNumbers = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/**
 * Writes a number in short, such as "1.2K", "200K" or "1M".
 */
export function shortNumber(value: number): string {
  return shortNumbers.format(value);
}

/**
 * Writes the size of files in short, such as "12 KB" or "38.2 MB". Kilobytes are rounded
 * up, so that only nothing at all is "0 KB".
 */
export function shortSize(bytes: number): string {
  return bytes <= 999_000 ? `${Math.ceil(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/**
 * The value if it is a real number, otherwise `undefined`. `NaN` and infinity are not
 * real numbers here.
 */
export function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The value rounded down to a whole number, or `undefined` if that leaves nothing above zero.
 */
export function positiveInteger(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number >= 1 ? Math.floor(number) : undefined;
}

/**
 * The value if it is a string with more than whitespace in it, otherwise `undefined`.
 */
export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * The non-empty strings of a list. Anything else, including a value that isn't a list, is
 * left out.
 */
export function nonEmptyStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => nonEmptyString(item) !== undefined) : [];
}

/**
 * `Shape`, except that its optional fields may also be `undefined`. Nothing fits if the
 * compiler doesn't know `Shape`, as it would then accept any field.
 */
type WithUndefined<Shape> = [keyof Shape] extends [never]
  ? never
  : { [Key in keyof Shape]: object extends Pick<Shape, Key> ? Shape[Key] | undefined : Shape[Key] };

/**
 * Leaves out the fields that are `undefined`. The types of this project treat a missing
 * field and an undefined one differently, and this turns one into the other.
 *
 * The compiler checks the fields against the type that is expected where this is called.
 * If it can't tell which type that is, it reports an error, and the type has to be named:
 * `withoutUndefined<Type>({ … })`. Pass the object directly and not through a variable,
 * or misspelled fields are not noticed.
 */
export function withoutUndefined<Shape extends object>(value: WithUndefined<NoInfer<Shape>>): Shape {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Shape;
}
