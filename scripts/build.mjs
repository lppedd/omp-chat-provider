import process from "node:process";
import { build, context } from "esbuild";

// Only the .vsix is minified, see "vscode:prepublish" in package.json.
const minify = process.argv.includes("--minify");
const options = {
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["vscode"],
  minify: minify,
  // The .vsix has no source map, so its code must not refer to one.
  sourcemap: minify ? false : "linked",
  // The log shows the names of functions when an unexpected error occurs,
  // and the container shows those of classes.
  // The errors of the gateway are also named after their classes, see `GatewayError`.
  keepNames: true,
};

if (process.argv.includes("--watch")) {
  const buildContext = await context(options);
  await buildContext.watch();
} else {
  await build(options);
}
