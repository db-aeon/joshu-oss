#!/usr/bin/env npx tsx
/**
 * Tests: scripts/start-hindsight.sh starts Hindsight with the reranker that the box sets, the
 * OpenRouter reranker included, and logs no warning about it (spec model-provider-privacy,
 * requirement "Hindsight reranks through OpenRouter under the workspace guardrail").
 * The test runs start-hindsight.sh with a fake hindsight-api that prints the reranker it gets.
 *
 * Usage: npm run test:hindsight-openrouter-rerank
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "start-hindsight.sh");
const root = await mkdtemp(path.join(tmpdir(), "joshu-hindsight-rerank-"));

function run(env) {
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: root,
      JOSHU_HINDSIGHT_ENABLED: "true",
      HINDSIGHT_API_LLM_PROVIDER: "gemini",
      HINDSIGHT_API_BIN: path.join(root, "fake-hindsight-api"),
      HINDSIGHT_API_PORT: "1",
      HINDSIGHT_LOG_FILE: path.join(root, "hindsight-api.log"),
      HINDSIGHT_STARTUP_ATTEMPTS: "1",
      HINDSIGHT_PRIVATE_SECRETS_DIR: path.join(root, "private"),
      ...env,
    },
  });
  const output = result.stdout + result.stderr;
  return { output, provider: output.split("\n").findLast((line) => line.startsWith("PROVIDER=")) };
}

try {
  const fakeApi = path.join(root, "fake-hindsight-api");
  await writeFile(fakeApi, '#!/usr/bin/env bash\necho "PROVIDER=${HINDSIGHT_API_RERANKER_PROVIDER:-}"\nexit 1\n');
  await chmod(fakeApi, 0o755);
  const key = path.join(root, "google-reranker-service-account.json");
  await writeFile(key, '{"type":"service_account"}\n');

  // The OpenRouter reranker stays, with or without a Google key, and without a warning.
  let r = run({ HINDSIGHT_API_RERANKER_PROVIDER: "openrouter" });
  assert.equal(r.provider, "PROVIDER=openrouter", r.output);
  assert.doesNotMatch(r.output, /HINDSIGHT_API_RERANKER_PROVIDER/);
  r = run({ HINDSIGHT_API_RERANKER_PROVIDER: "openrouter", HINDSIGHT_API_RERANKER_GOOGLE_SERVICE_ACCOUNT_KEY: key });
  assert.equal(r.provider, "PROVIDER=openrouter", r.output);

  // Another reranker is kept as it is.
  r = run({ HINDSIGHT_API_RERANKER_PROVIDER: "google", HINDSIGHT_API_RERANKER_GOOGLE_SERVICE_ACCOUNT_KEY: key });
  assert.equal(r.provider, "PROVIDER=google");
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log("test-hindsight-openrouter-rerank: ok");
