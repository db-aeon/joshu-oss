#!/usr/bin/env npx tsx
/**
 * Hermes gets no Camofox setting (change remove-camofox): the dotenv sync drops
 * CAMOFOX_* and HITL_CAMOFOX_* keys from ~/.hermes/.env, and the environment of
 * the Hermes gateway has no such key.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const home = await mkdtemp(path.join(tmpdir(), "joshu-hermes-home-"));
process.env.HERMES_HOME = home;

const {
  HERMES_CDP_ENV_KEYS,
  JOSHU_BROWSER_PROVIDER,
  applyJoshuBrowserConfig,
  hermesProcessEnv,
  syncHermesDotenv,
  syncInteractivePlatformKanbanToolsets,
} = await import("../src/hermesApi.ts");

try {
  const envPath = path.join(home, ".env");
  await writeFile(
    envPath,
    [
      "OPENROUTER_API_KEY=sk-test",
      "CAMOFOX_URL=http://127.0.0.1:9377",
      "CAMOFOX_USER_ID=hitl-camofox",
      "HITL_CAMOFOX_SESSION_KEY=hitl-main",
      "BROWSER_CDP_URL=http://127.0.0.1:9222",
      "",
    ].join("\n"),
    "utf8",
  );

  // Box upgraded from release 0.1.49: the old keys go, the other keys stay.
  assert.equal(await syncHermesDotenv({ BROWSER_CDP_URL: "http://127.0.0.1:9333", CAMOFOX_URL: "x" }), true);
  const body = await readFile(envPath, "utf8");
  assert.doesNotMatch(body, /^(CAMOFOX_|HITL_CAMOFOX_)/m, "no Camofox key in ~/.hermes/.env");
  assert.match(body, /^OPENROUTER_API_KEY=sk-test$/m);
  assert.match(body, /^BROWSER_CDP_URL=http:\/\/127\.0\.0\.1:9333$/m);

  // A second sync with the same entries changes nothing.
  assert.equal(await syncHermesDotenv({ BROWSER_CDP_URL: "http://127.0.0.1:9333" }), false);

  // A key that is in the file many times keeps one line.
  await writeFile(envPath, `${await readFile(envPath, "utf8")}TELEGRAM_BOT_TOKEN=1:a\nTELEGRAM_BOT_TOKEN=1:a\nTELEGRAM_BOT_TOKEN=1:a\n`);
  assert.equal(await syncHermesDotenv({ TELEGRAM_BOT_TOKEN: "1:a" }), true);
  assert.equal((await readFile(envPath, "utf8")).match(/^TELEGRAM_BOT_TOKEN=/gm)?.length, 1);

  // The gateway environment drops the Camofox keys of the Joshu API process.
  const env = hermesProcessEnv({ PATH: "/usr/bin", CAMOFOX_URL: "http://127.0.0.1:9377", HITL_CAMOFOX_USER_ID: "u" });
  assert.deepEqual(env, { PATH: "/usr/bin" });

  // Change worker-browsers. A box on Browser Use Cloud: Hermes gets its browsers from the browser
  // provider of Joshu, and no CDP address, because a CDP address wins over the provider.
  const cloudBox = { cdp_url: "http://127.0.0.1:9333", backend: "off", inactivity_timeout: 120, record_sessions: false };
  assert.equal(applyJoshuBrowserConfig(cloudBox, { cdpUrl: "", provider: JOSHU_BROWSER_PROVIDER }), true);
  assert.deepEqual(cloudBox, { cloud_provider: "joshu", inactivity_timeout: 300, record_sessions: false });
  assert.equal(applyJoshuBrowserConfig(cloudBox, { cdpUrl: "", provider: JOSHU_BROWSER_PROVIDER }), false, "a second write changes nothing");
  assert.deepEqual(HERMES_CDP_ENV_KEYS, ["BROWSER_CDP_URL"]);
  assert.deepEqual(
    hermesProcessEnv({ PATH: "/usr/bin", BROWSER_CDP_URL: "http://127.0.0.1:9333" }, HERMES_CDP_ENV_KEYS),
    { PATH: "/usr/bin" },
    "the Hermes gateway of a cloud box has no BROWSER_CDP_URL",
  );
  assert.equal(await syncHermesDotenv({}, HERMES_CDP_ENV_KEYS), true);
  assert.doesNotMatch(await readFile(envPath, "utf8"), /^BROWSER_CDP_URL=/m, "no CDP address in ~/.hermes/.env of a cloud box");
  assert.match(await readFile(envPath, "utf8"), /^OPENROUTER_API_KEY=sk-test$/m);

  // A cloud box has no local browser agent, so its toolset leaves the platform lists.
  const cloudPlatforms = { platform_toolsets: { api_server: ["hermes-api-server", "joshu-browser-agent", "browser"] } };
  assert.equal(syncInteractivePlatformKanbanToolsets(cloudPlatforms, false, false), true);
  assert.ok(!cloudPlatforms.platform_toolsets.api_server.includes("joshu-browser-agent"));
  assert.ok(cloudPlatforms.platform_toolsets.api_server.includes("browser"));
  assert.equal(syncInteractivePlatformKanbanToolsets(cloudPlatforms, false, false), false);
  const localPlatforms = { platform_toolsets: { api_server: ["hermes-api-server"] } };
  syncInteractivePlatformKanbanToolsets(localPlatforms, false);
  assert.ok(localPlatforms.platform_toolsets.api_server.includes("joshu-browser-agent"));

  // A box on local Chromium: the CDP address, and no provider. A box that moved back from
  // Browser Use Cloud loses the provider.
  const localBox = { cloud_provider: "joshu", inactivity_timeout: 300 };
  assert.equal(applyJoshuBrowserConfig(localBox, { cdpUrl: "http://127.0.0.1:9222" }), true);
  assert.deepEqual(localBox, { inactivity_timeout: 300, backend: "off", cdp_url: "http://127.0.0.1:9222" });
  assert.deepEqual(hermesProcessEnv({ BROWSER_CDP_URL: "http://127.0.0.1:9222" }), { BROWSER_CDP_URL: "http://127.0.0.1:9222" });
  // A provider that Joshu did not write stays, and the old Camofox keys go.
  const other = { cloud_provider: "browserbase", camofox: { url: "x" } };
  applyJoshuBrowserConfig(other, { cdpUrl: "" });
  assert.deepEqual(other, { cloud_provider: "browserbase" });
  const camofox = { cloud_provider: "camofox" };
  applyJoshuBrowserConfig(camofox, { cdpUrl: "http://127.0.0.1:9222" });
  assert.deepEqual(camofox, { backend: "off", cdp_url: "http://127.0.0.1:9222" });

  console.log("hermes-env-no-camofox: ok");
} finally {
  await rm(home, { recursive: true, force: true });
}
