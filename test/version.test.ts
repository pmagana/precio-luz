import { describe, expect, it } from "vitest";
import packageJson from "../package.json";
import appSource from "../public/app.js?raw";
import swSource from "../public/sw.js?raw";

describe("app version", () => {
  it("matches package.json in the PWA and the service worker cache", () => {
    // Run `node scripts/sync-version.mjs` (or `npm version ...`) if this fails.
    expect(appSource).toContain(`const APP_VERSION = "${packageJson.version}";`);
    expect(swSource).toContain(`const CACHE = "precio-luz-${packageJson.version}";`);
  });
});
