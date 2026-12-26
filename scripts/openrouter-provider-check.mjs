#!/usr/bin/env node
/**
 * Check every OpenRouter provider of a model against the rules of Joshu, and print one table.
 *
 *   node scripts/openrouter-provider-check.mjs                        # V4.1 flash 1214
 *   node scripts/openrouter-provider-check.mjs --model deepseek/deepseek-v4.1-flash-1017
 *   node scripts/openrouter-provider-check.mjs --no-live              # rules and history only, free
 *   node scripts/openrouter-provider-check.mjs --runs 5 --only morph,wafer
 *
 * Rules:   US company, no data center outside the US, zero data retention, no known security incident.
 * History: the median day of the last week (speed, first token, tool-call errors) and the worst day of
 *          uptime, from the public data behind the OpenRouter model pages.
 * Live:    each provider that passes the rules gets the two tool calls that providers broke in 2026
 *          (a skill patch without old_string, a kanban_complete without summary). The prompts are
 *          made up. They hold no owner data.
 *
 * The live test uses OPENROUTER_API_KEY from the environment or from .env. The key follows the allow
 * list of its OpenRouter workspace, so a provider that is not on the list shows "not allowed".
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const LIMITS = { minTps: 100, maxTtftMs: 1000, maxToolErrorPct: 1, minUptimePct: 99 };

// Share of the V4.1 input tokens of the fleet that came from the cache, and output tokens per input
// token (2026-12-11 to 2026-12-17). Used for the cost column.
const CACHED_SHARE = 0.94;
const OUTPUT_PER_INPUT = 0.0058;

// Public security incidents, kept by hand. Last review: 2026-12-18.
const INCIDENTS = {
  together: "stored prompts leaked (Nov 2026)",
  fireworks: "two intrusions (Aug-Oct 2026)",
  primeintellect: "model swapped by an intruder (Nov 2026)",
  cloudflare: "Workers AI leaked data across customers (Aug-Sep 2026)",
  "near-ai": "servers breached (Nov 2026)",
};

const { values: args } = parseArgs({
  options: {
    model: { type: "string", default: "deepseek/deepseek-v4.1-flash-1214" },
    runs: { type: "string", default: "3" },
    only: { type: "string" },
    "no-live": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  },
});
const RUNS = Number(args.runs);
if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error("--runs must be a whole number of 1 or more");

const API = "https://openrouter.ai/api/v1";
const STATS = "https://openrouter.ai/api/frontend/v1/public/stats"; // not documented, can change

// The same headers as joshuOpenRouterHeaders in src/joshuOpenRouterDefaults.ts. Plain node cannot
// import the TypeScript module.
const APP_HEADERS = {
  "HTTP-Referer": "https://joshu.me",
  "X-OpenRouter-Title": "Joshu",
  "X-Title": "Joshu",
  "X-OpenRouter-Categories": "personal-agent",
  "X-Joshu-Call": "provider check",
};

async function getJson(url, { optional = false } = {}) {
  const res = await fetch(url);
  if (res.ok) return (await res.json()).data;
  if (optional) return null;
  throw new Error(`${url} answered ${res.status}`);
}

const median = (list) => {
  const v = list.filter((x) => x != null).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
};

function apiKey() {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  try {
    const line = readFileSync(".env", "utf8").match(/^OPENROUTER_API_KEY=(.*)$/m);
    return line?.[1].trim().replace(/^["']|["']$/g, "") || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- live test

const str = (description) => ({ type: "string", description });
const tool = (name, description, properties, required) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});

const SKILL_TEXT = `# Weekly report
1. Collect the open tasks of the week.
2. Send the report on Friday at 5 pm.
3. Keep the report under one page.`;

// As in Hermes, the schemas do not mark these arguments as required. That is why OpenRouter does not
// count a call without them as an error.
const LIVE_TESTS = [
  {
    name: "patch",
    tools: [
      tool(
        "skill_manage",
        "Create, patch or delete a skill. For action patch, give old_string and new_string.",
        {
          action: { type: "string", enum: ["create", "patch", "delete", "write_file"] },
          name: str("Name of the skill."),
          content: str("Full text of the skill. Only for create."),
          old_string: str("Exact text to replace. Required for patch."),
          new_string: str("The text that replaces old_string. Required for patch."),
          file_path: str("File inside the skill. Only for write_file."),
          file_content: str("Text of the file. Only for write_file."),
          absorbed_into: str("Skill that takes over. Only for delete."),
        },
        ["action", "name"],
      ),
    ],
    prompt: `The skill "weekly-report" has this text:\n\n${SKILL_TEXT}\n\nThe report must now go out on Thursday at 3 pm. Patch the skill with skill_manage.`,
    check(a) {
      if (a.action !== "patch") return `action ${a.action}`;
      if (!a.old_string) return "no old_string";
      if (!SKILL_TEXT.includes(a.old_string)) return "old_string not in the text";
      if (!/thursday/i.test(a.new_string ?? "")) return "wrong new_string";
      return null;
    },
  },
  {
    name: "complete",
    tools: [
      tool(
        "kanban_complete",
        "Mark the current task as done. Always give a summary of the result.",
        {
          board: str("Board of the task."),
          task_id: str("Id of the task."),
          summary: str("What you did and the result, in two or three sentences."),
          metadata: { type: "object", description: "Extra facts, for example files.", additionalProperties: true },
        },
        ["board"],
      ),
    ],
    prompt:
      'You worked on task t_4821 on board "project-garden". You compared three irrigation timers. The RainDial 6 is the cheapest at $48 and fits the hose. You saved the comparison in timers.md. Complete the task with kanban_complete.',
    check(a) {
      if (a.board !== "project-garden") return `board ${a.board}`;
      if (!a.task_id) return "no task_id";
      if (!/raindial/i.test(a.summary ?? "")) return "no useful summary";
      return null;
    },
  },
];

class NotAllowed extends Error {}

async function callOnce(key, tag, test) {
  const started = performance.now();
  const res = await fetch(`${API}/chat/completions`, {
    method: "POST",
    headers: { ...APP_HEADERS, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(45_000),
    body: JSON.stringify({
      model: args.model,
      messages: [
        { role: "system", content: "You are a worker. Do the job with one tool call." },
        { role: "user", content: test.prompt },
      ],
      tools: test.tools,
      stream: true,
      max_tokens: 4000,
      provider: { only: [tag], allow_fallbacks: false, data_collection: "deny", zdr: true },
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    // The allow list answers 403 or 404 and names the guardrail.
    if (/guardrail|not allowed|data policy/i.test(body)) throw new NotAllowed(body);
    throw new Error(`HTTP ${res.status}`);
  }

  let firstMs = null;
  let buffer = "";
  const calls = [];
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data: ") || line.startsWith("data: [DONE]")) continue;
      const event = JSON.parse(line.slice(6));
      if (event.error) throw new Error(`stream error ${event.error.code ?? ""}`.trim());
      const delta = event.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content || delta.reasoning || delta.tool_calls) firstMs ??= performance.now() - started;
      for (const part of delta.tool_calls ?? []) {
        const call = (calls[part.index ?? 0] ??= { name: "", arguments: "" });
        call.name += part.function?.name ?? "";
        call.arguments += part.function?.arguments ?? "";
      }
    }
  }

  const call = calls.find(Boolean);
  let fault = null;
  if (!call) fault = "no tool call";
  else if (call.name !== test.tools[0].function.name) fault = `wrong tool ${call.name}`;
  else {
    try {
      fault = test.check(JSON.parse(call.arguments));
    } catch {
      fault = "broken JSON";
    }
  }
  return { fault, firstMs, totalMs: performance.now() - started };
}

async function liveTest(key, tag) {
  const result = { passed: 0, total: 0, faults: {}, firstMs: [], totalMs: [], notAllowed: false };
  for (let run = 0; run < RUNS; run++) {
    for (const test of LIVE_TESTS) {
      let fault;
      try {
        const out = await callOnce(key, tag, test);
        fault = out.fault;
        result.firstMs.push(out.firstMs);
        result.totalMs.push(out.totalMs);
      } catch (error) {
        if (error instanceof NotAllowed) return { ...result, notAllowed: true };
        fault = error.name === "TimeoutError" ? "timeout" : error.message;
      }
      result.total++;
      if (fault) result.faults[`${test.name}: ${fault}`] = (result.faults[`${test.name}: ${fault}`] ?? 0) + 1;
      else result.passed++;
    }
  }
  return result;
}

/** Test the providers side by side, but send each provider one request at a time, so we do not cause its 429s. */
async function perProvider(items, work) {
  const groups = Map.groupBy(items, (row) => row.tag.split("/")[0]);
  await Promise.all(
    [...groups.values()].map(async (group) => {
      for (const row of group) await work(row);
    }),
  );
}

// ---------------------------------------------------------------- collect

const models = await getJson(`${API}/models`);
const model = models.find((m) => m.id === args.model);
if (!model) throw new Error(`OpenRouter has no model ${args.model}`);

const perm = encodeURIComponent(model.canonical_slug);
const week = `permaslug=${perm}&timeRange=1w&variant=standard&perfWorkload=text_generation`;
const [{ endpoints }, providers, zdr, pages, tps, ttft, toolErrors, uptime] = await Promise.all([
  getJson(`${API}/models/${args.model}/endpoints`),
  getJson(`${API}/providers`),
  getJson(`${API}/endpoints/zdr`),
  getJson(`${STATS}/endpoint?latencyMetric=latency&${week}`, { optional: true }),
  getJson(`${STATS}/throughput-comparison?${week}`, { optional: true }),
  getJson(`${STATS}/latency-comparison?${week}`, { optional: true }),
  getJson(`${STATS}/tool-call-error-rate?permaslug=${perm}&timeRange=1w`, { optional: true }),
  getJson(`${STATS}/uptime-recent?permaslug=${perm}`, { optional: true }),
]);

const zdrTags = new Set(zdr.filter((e) => e.model_id === args.model).map((e) => e.tag));
const pageByTag = new Map((pages ?? []).map((p) => [p.provider_slug, p]));
const wanted = args.only?.split(",").map((s) => s.trim());

const rows = endpoints
  .filter((e) => !wanted || wanted.includes(e.tag) || wanted.includes(e.tag.split("/")[0]))
  .map((e) => {
    const slug = e.tag.split("/")[0];
    const provider = providers.find((p) => p.slug === slug) ?? {};
    const page = pageByTag.get(e.tag);
    const days = (series) => (page ? (series ?? []).map((d) => d.y?.[page.id]) : []);
    const price = (v) => Number(v ?? 0) * 1e6;
    const input = price(e.pricing.prompt);
    const cached = e.pricing.input_cache_read == null ? input : price(e.pricing.input_cache_read);

    const row = {
      tag: e.tag,
      cost: (1 - CACHED_SHARE) * input + CACHED_SHARE * cached + OUTPUT_PER_INPUT * price(e.pricing.completion),
      tps: median(days(tps)),
      ttftMs: median(days(ttft)),
      toolErrorPct: median(days(toolErrors)),
      worstUptimePct: null,
      rules: [],
      slow: [],
      notes: [],
      live: null,
    };
    const up = (page ? (uptime?.[page.id] ?? []) : []).map((d) => d.uptime).filter((x) => x != null);
    if (up.length) row.worstUptimePct = Math.min(...up);

    const abroad = (provider.datacenters ?? []).filter((c) => c !== "US");
    const pinnedToUs = page?.provider_region === "us" || e.tag.split("/").includes("us");
    if (provider.headquarters !== "US") row.rules.push(`company in ${provider.headquarters ?? "unknown country"}`);
    else if (abroad.length && !pinnedToUs) row.rules.push(`data centers in ${abroad.join("+")}`);
    else if (!provider.datacenters?.length && !pinnedToUs) row.notes.push("data centers not published");
    if (!zdrTags.has(e.tag)) row.rules.push("no ZDR");
    if (INCIDENTS[slug]) row.rules.push(INCIDENTS[slug]);
    if (!e.supported_parameters?.includes("tools")) row.rules.push("no tools");

    if (row.tps == null) row.notes.push("no speed history");
    if (row.tps != null && row.tps < LIMITS.minTps) row.slow.push("slow");
    if (row.ttftMs != null && row.ttftMs > LIMITS.maxTtftMs) row.slow.push("slow first token");
    if (row.toolErrorPct != null && row.toolErrorPct > LIMITS.maxToolErrorPct) row.slow.push("tool-call errors");
    if (row.worstUptimePct != null && row.worstUptimePct < LIMITS.minUptimePct) row.slow.push("uptime");
    return row;
  });

const key = args["no-live"] ? null : apiKey();
if (!args["no-live"] && !key) console.error("No OPENROUTER_API_KEY, so there is no live test.\n");
if (key) {
  await perProvider(rows.filter((r) => !r.rules.length), async (row) => {
    row.live = await liveTest(key, row.tag);
    process.stderr.write(".");
  });
  process.stderr.write("\n\n");
}

// ---------------------------------------------------------------- report

for (const row of rows) {
  const liveFailed = row.live && !row.live.notAllowed && row.live.passed < row.live.total;
  if (row.rules.length) row.verdict = "NO";
  else if (row.slow.length || liveFailed) row.verdict = "DROP";
  else if (key && row.live?.notAllowed) row.verdict = "UNTESTED";
  else row.verdict = "OK";
}
const order = ["OK", "UNTESTED", "DROP", "NO"];
rows.sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict) || a.cost - b.cost);

if (args.json) {
  console.log(JSON.stringify({ model: args.model, limits: LIMITS, rows }, null, 2));
} else {
  const num = (v, digits = 0, unit = "") => (v == null ? "-" : v.toFixed(digits) + unit);
  const table = [["verdict", "provider", "tok/s", "first", "tool err", "uptime", "cost", "live", "why"]];
  for (const r of rows) {
    const live = !r.live ? "-" : r.live.notAllowed ? "not allowed" : `${r.live.passed}/${r.live.total}`;
    const faults = Object.entries(r.live?.faults ?? {}).map(([f, n]) => `${f} x${n}`);
    table.push([
      r.verdict,
      r.tag,
      num(r.tps),
      num(r.ttftMs == null ? null : r.ttftMs / 1000, 2, "s"),
      num(r.toolErrorPct, 2, "%"),
      num(r.worstUptimePct, 1, "%"),
      `$${r.cost.toFixed(4)}`,
      live,
      [...r.rules, ...r.slow, ...faults, ...r.notes].join("; "),
    ]);
  }
  const widths = table[0].map((_, i) => Math.max(...table.map((line) => line[i].length)));
  console.log(`${args.model}: ${rows.length} endpoints\n`);
  for (const line of table) console.log(line.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd());
  console.log(
    `\nOK = passes everything. UNTESTED = passes the rules and the limits, but the workspace allow list blocks the live test.` +
      `\nDROP = breaks a limit or a live test. NO = breaks a rule.` +
      `\nLimits: ${LIMITS.minTps} tok/s, first token ${LIMITS.maxTtftMs / 1000}s, tool errors ${LIMITS.maxToolErrorPct}%, uptime ${LIMITS.minUptimePct}%.` +
      `\ncost = USD per 1M input tokens with the cache share and the output of the fleet.`,
  );
}
