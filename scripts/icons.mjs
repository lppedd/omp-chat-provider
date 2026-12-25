/**
 * Makes `media/icon.png` from the drawing `media/icon.svg`: `npm run icons`. Run it after a
 * change of the drawing, and commit the result.
 *
 * VS Code accepts no SVG as an extension's icon.
 */
import { readFile, writeFile } from "node:fs/promises";
import { Resvg } from "@resvg/resvg-js";

/**
 * Twice the size that VS Code asks for, for screens with a high resolution.
 */
const ICON_SIZE = 256;

const media = new URL("../media/", import.meta.url);

const icon = await readFile(new URL("icon.svg", media), "utf8");
const png = new Resvg(icon, { fitTo: { mode: "width", value: ICON_SIZE } }).render().asPng();
await writeFile(new URL("icon.png", media), png);
