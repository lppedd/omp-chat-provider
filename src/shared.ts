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
