/**
 * Makes the files that VS Code needs from the drawings in `media/`: `npm run icons`.
 * Run it after a change of a drawing, and commit the results.
 *
 * - `icon.svg` becomes `icon.png`, because VS Code accepts no SVG as an extension's icon.
 * - `glyph.svg` becomes the only character of the font `icons.woff`, because VS Code
 *   takes the icons for its own texts, such as the status bar, only from fonts.
 */
import { readFile, writeFile } from "node:fs/promises";
import { Resvg } from "@resvg/resvg-js";
import svg2ttf from "svg2ttf";
import SvgPath from "svgpath";
import ttf2woff from "ttf2woff";

/**
 * Twice the size that VS Code asks for, for screens with a high resolution.
 */
const ICON_SIZE = 256;

/**
 * The glyph is drawn on a square of 16 × 16, and VS Code shows it 16 pixels high.
 * Each unit of the drawing is then one pixel, which keeps its edges sharp.
 */
const GLYPH_SIZE = 16;

/**
 * How finely the font divides one unit of the drawing.
 */
const SCALE = 100;

const media = new URL("../media/", import.meta.url);

const icon = await readFile(new URL("icon.svg", media), "utf8");
const png = new Resvg(icon, { fitTo: { mode: "width", value: ICON_SIZE } }).render().asPng();
await writeFile(new URL("icon.png", media), png);

const glyph = await readFile(new URL("glyph.svg", media), "utf8");
await writeFile(new URL("icons.woff", media), font(glyph));

/**
 * Makes a font with the glyph at `\E000`, the code that `package.json` names.
 *
 * The character fills its line exactly, without room above or below. This is how VS
 * Code's own icons are made, so the glyph sits at the same height as they do.
 */
function font(svg) {
  const [, drawing] = /<path[^>]* d="([^"]+)"/.exec(svg);
  // Fonts count upwards, SVG counts downwards.
  const path = new SvgPath(drawing)
    .scale(SCALE, -SCALE)
    .translate(0, GLYPH_SIZE * SCALE)
    .toString();
  const size = GLYPH_SIZE * SCALE;
  const source = `<svg xmlns="http://www.w3.org/2000/svg"><defs><font id="omp-chat-provider" horiz-adv-x="${size}">
    <font-face font-family="omp-chat-provider" units-per-em="${size}" ascent="${size}" descent="0" />
    <glyph glyph-name="omp-chat-provider" unicode="&#xE000;" d="${path}" />
  </font></defs></svg>`;
  // Without a fixed date, the file would be different every time.
  const ttf = svg2ttf(source, {
    ts: 0,
    description: "Icons of OMP Chat Provider",
    url: "",
  });
  return ttf2woff(ttf.buffer);
}
