// Copies the package.json version into the PWA (shown next to "Recargar la app")
// and into the service worker cache name, so every release refreshes installed apps.
// Runs automatically from `npm version <patch|minor|major>`.
import { readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

function replaceIn(path, pattern, replacement) {
  const url = new URL(path, root);
  const source = readFileSync(url, "utf8");
  if (!pattern.test(source)) throw new Error(`Pattern ${pattern} not found in ${path}`);
  writeFileSync(url, source.replace(pattern, replacement));
}

replaceIn("public/app.js", /const APP_VERSION = "[^"]*";/, `const APP_VERSION = "${version}";`);
replaceIn("public/sw.js", /const CACHE = "[^"]*";/, `const CACHE = "precio-luz-${version}";`);
console.log(`Synced version ${version}`);
