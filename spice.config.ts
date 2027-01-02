import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineConfig } from "@spicemod/creator";
import { name, version } from "./package.json";

const subcommand = process.argv.slice(2).find((arg) => !arg.startsWith("-"));
const isDev = subcommand === "dev";

function readDevBranch(): string {
  if (!isDev) return "";
  try {
    const branch = execFileSync("git", ["branch", "--show-current"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (branch) return branch;
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

const devBranch = readDevBranch();

const AMLL_CONSOLE_BANNER =
  'globalThis.__amllConsole??=(()=>{const n=()=>{};return{log:n,debug:n,warn:n,error:n,groupCollapsed:n,groupEnd:n};})();';

const AMLL_CONSOLE_METHODS = [
  "log",
  "debug",
  "warn",
  "error",
  "groupCollapsed",
  "groupEnd",
] as const;

const AMLL_CONSOLE_DEFINE = Object.fromEntries(
  AMLL_CONSOLE_METHODS.map((method) => [`console.${method}`, `globalThis.__amllConsole.${method}`]),
);

const AMLL_CONSOLE_PURE = AMLL_CONSOLE_METHODS.map((method) => `console.${method}`);

// Each build gets its own style element, so a second copy loading cannot overwrite the running copy's CSS.
const cssId = `liquid-lyrics-styles-${version}${isDev ? "-dev" : ""}`;
// This version's changelog entry ships inside the build, so the update notice needs no request.
// Builds run from the repository root; a version without an entry yet (during development) has no list.
const changelogEntry = readFileSync("Extension/CHANGELOG.md", "utf8")
  .split(/^## /m)
  .find((section) => section.startsWith(`[${version}]`));
const changes = (changelogEntry ?? "")
  .split(/\r?\n/)
  .filter((line) => line.startsWith("- "))
  .map((line) => line.slice(2).trim());
const BUILD_DEFINE = {
  __LIQUID_LYRICS_VERSION__: JSON.stringify(version),
  __LIQUID_LYRICS_CSS_ID__: JSON.stringify(cssId),
  __LIQUID_LYRICS_CHANGES__: JSON.stringify(changes),
  __LIQUID_LYRICS_DEV_BRANCH__: JSON.stringify(devBranch),
};

export default defineConfig({
  name,
  version,
  framework: "react",
  template: "extension",
  cssId,
  esbuildOptions: isDev
    ? {
        banner: { js: AMLL_CONSOLE_BANNER },
        define: {
          "process.env.NODE_ENV": '"development"',
          ...BUILD_DEFINE,
          ...AMLL_CONSOLE_DEFINE,
        },
      }
    : {
        define: {
          "process.env.NODE_ENV": '"production"',
          ...BUILD_DEFINE,
        },
        pure: AMLL_CONSOLE_PURE,
      },
});
