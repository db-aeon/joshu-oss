/**
 * Hermes model of this release (OpenRouter model id, not openrouter/auto). The release owns the
 * model: a box runs this model unless JOSHU_HERMES_MODEL in /etc/joshu/instance.env overrides it
 * on purpose. Change the model here, in the release (change release-hermes-model).
 * scripts/test-release-hermes-model.mjs checks that the fallbacks in the shell scripts and in the
 * voice service name the same model.
 */
export const JOSHU_OPENROUTER_DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1214";

/**
 * Hermes models that the control plane wrote into JOSHU_HERMES_MODEL of instance.env at
 * provision, before the release owned the model. A JOSHU_HERMES_MODEL value or a cron job pin
 * with one of these models is not a choice of the owner, so the box drops it and follows the
 * release. packages/instance-agent/src/releaseEnv.ts has the same list; the test compares them.
 */
export const CONTROL_PLANE_HERMES_MODELS: readonly string[] = [
  "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-flash-0731",
  "deepseek/deepseek-v4.1-flash",
];

/** OpenRouter model for Hermes session_search per-session summarization (auxiliary task). */
export const JOSHU_OPENROUTER_SESSION_SEARCH_MODEL = "google/gemini-3.5-flash-lite";

/**
 * Hindsight model of this release (OpenRouter model id) for retain, reflect, and consolidation.
 * A box whose Hindsight uses OpenRouter runs this model unless HINDSIGHT_API_LLM_MODEL in
 * /etc/joshu/instance.env overrides it on purpose (change release-hindsight-model).
 * scripts/start-hindsight.sh has the same model as its fallback; the test compares them.
 */
export const JOSHU_OPENROUTER_HINDSIGHT_LLM_MODEL = "google/gemini-3.5-flash-lite";

/**
 * Hindsight models that the control plane wrote into HINDSIGHT_API_LLM_MODEL of instance.env at
 * provision, before the release owned the model. The box drops such a value and follows the
 * release. packages/instance-agent/src/releaseEnv.ts has the same list; the test compares them.
 */
export const CONTROL_PLANE_HINDSIGHT_LLM_MODELS: readonly string[] = ["google/gemini-3.1-flash-lite"];

/**
 * OpenRouter model for the small classifiers: mail triage, the action guard, the realtime goal
 * router, and Day 0. Each caller has its own env override (for example JOSHU_EA_CLASSIFIER_MODEL).
 */
export const JOSHU_OPENROUTER_CLASSIFIER_MODEL = "anthropic/claude-haiku-5.5";

/**
 * Output budget of one call of a small classifier (mail triage, the action guard, the realtime
 * goal router). The JSON answer needs about 80 tokens, but the classifier model can think first
 * (claude-haiku-5.5 spends up to about 170 reasoning tokens on a short email), and the thinking
 * counts against max_tokens. With budgets of 128 to 350 tokens, calls ran out of tokens and
 * fell back: most mail lost its category, and with it scheduling.
 */
export const JOSHU_CLASSIFIER_MAX_TOKENS = 2048;

/**
 * instance.env keys that a box drops because the control plane wrote their value: a Hermes model
 * or a Hindsight model from before the release owned it. Another value is a deliberate override
 * and stays. The instance agent runs the same rule in a release update
 * (packages/instance-agent/src/releaseEnv.ts, releaseEnvRemovals); the test compares the two.
 */
export function controlPlaneEnvRemovals(current: Record<string, string | undefined>): string[] {
  const removals: string[] = [];
  const hermes = (current.JOSHU_HERMES_MODEL ?? "").trim().toLowerCase();
  if (hermes && CONTROL_PLANE_HERMES_MODELS.includes(hermes)) removals.push("JOSHU_HERMES_MODEL");
  // Only for OpenRouter: the release Hindsight model is an OpenRouter model id, and the start
  // script of Hindsight has a fallback only for that provider.
  const hindsight = (current.HINDSIGHT_API_LLM_MODEL ?? "").trim().toLowerCase();
  const hindsightProvider = (current.HINDSIGHT_API_LLM_PROVIDER ?? "").trim().toLowerCase();
  if (hindsight && hindsightProvider === "openrouter" && CONTROL_PLANE_HINDSIGHT_LLM_MODELS.includes(hindsight)) {
    removals.push("HINDSIGHT_API_LLM_MODEL");
  }
  return removals;
}

export const JOSHU_OPENROUTER_HINDSIGHT_LLM_PROVIDER = "openrouter";

/**
 * No-training routing (see openspec/glossary.md): OpenRouter does not send the request to an
 * upstream provider that may train on prompts or keep prompts for its own use.
 * Joshu does not require zero data retention.
 */
export const JOSHU_OPENROUTER_DATA_COLLECTION = "deny";

/**
 * Allowed quantizations (see openspec/glossary.md): OpenRouter sends a Joshu request only to an
 * endpoint with one of these quantization levels, so no 4-bit endpoint gets the request. Relace
 * (fp4) and Wafer (mxfp4) dropped the arguments of tool calls of deepseek/deepseek-v4.1-flash.
 * "unknown" keeps the endpoints whose level OpenRouter does not know, for example Google.
 * Joshu names no upstream provider in code: an operator excludes an upstream provider in the
 * list of allowed providers of the OpenRouter workspace. scripts/patch-hermes-openrouter-quantizations.py
 * has the same list for the case where Hermes cannot read config.yaml; the test compares the lists.
 */
export const JOSHU_OPENROUTER_QUANTIZATIONS: readonly string[] = [
  "int8",
  "fp6",
  "fp8",
  "mxfp8",
  "fp16",
  "bf16",
  "fp32",
  "unknown",
];

/**
 * OpenRouter app attribution (https://openrouter.ai/docs/app-attribution). OpenRouter counts a
 * request toward the app that HTTP-Referer names, and it lists apps by usage on its public
 * rankings, with a link to the app's site. Every Joshu call to OpenRouter names the same site, so
 * the usage of all boxes counts toward one app, Joshu. The URL is the apex domain, because
 * OpenRouter already had an app for https://joshu.me (from scripts/merge-hermes-factory-skill.mjs)
 * with its usage history; the site redirects it to www. X-OpenRouter-Title is the display name;
 * OpenRouter still reads the older X-Title. OpenRouter drops a category it does not know.
 */
export const JOSHU_OPENROUTER_APP_URL = "https://joshu.me";
export const JOSHU_OPENROUTER_APP_TITLE = "Joshu";
export const JOSHU_OPENROUTER_APP_CATEGORIES = "personal-agent";

/** The OpenRouter app attribution headers of Joshu. */
export const JOSHU_OPENROUTER_APP_HEADERS: Readonly<Record<string, string>> = {
  "HTTP-Referer": JOSHU_OPENROUTER_APP_URL,
  "X-OpenRouter-Title": JOSHU_OPENROUTER_APP_TITLE,
  "X-Title": JOSHU_OPENROUTER_APP_TITLE,
  "X-OpenRouter-Categories": JOSHU_OPENROUTER_APP_CATEGORIES,
};

/**
 * Request headers for a Joshu call to OpenRouter: the app attribution headers, and X-Joshu-Call
 * with the name of the Joshu feature that makes the call. OpenRouter ignores X-Joshu-Call; the
 * test fakes of the research pipeline read it to tell the steps apart.
 */
export function joshuOpenRouterHeaders(call: string): Record<string, string> {
  return { ...JOSHU_OPENROUTER_APP_HEADERS, "X-Joshu-Call": call };
}

/**
 * Put the Joshu app attribution headers into `model.default_headers` of the Hermes config.
 * Hermes sends its own attribution (Hermes Agent) to OpenRouter, and the headers in
 * `model.default_headers` replace it on main turns, Hermes cron jobs, workers, and subagents.
 * Hermes v0.23.5 does not apply them to the auxiliary tasks it sends to OpenRouter directly, so
 * those calls still count toward Hermes Agent. Other headers in the block stay. Returns true when
 * the config changed.
 */
export function syncJoshuOpenRouterAttribution(config: Record<string, unknown>): boolean {
  const model = asRecordOrEmpty(config.model);
  const headers = asRecordOrEmpty(model.default_headers);
  const desired = { ...headers, ...JOSHU_OPENROUTER_APP_HEADERS };
  if (JSON.stringify(model.default_headers) === JSON.stringify(desired)) return false;
  config.model = { ...model, default_headers: desired };
  return true;
}

function asProviderPrefs(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** True when the provider preferences already have a list of quantizations, which then stays. */
function hasQuantizations(prefs: Record<string, unknown>): boolean {
  return Array.isArray(prefs.quantizations) && prefs.quantizations.length > 0;
}

/**
 * Return provider preferences with no-training routing, and with the allowed quantizations when
 * the preferences have no list of quantizations. Other keys, such as an ignore list, stay.
 */
function withJoshuProviderPrefs(prefs: Record<string, unknown>): Record<string, unknown> {
  return {
    ...prefs,
    data_collection: JOSHU_OPENROUTER_DATA_COLLECTION,
    quantizations: hasQuantizations(prefs) ? prefs.quantizations : [...JOSHU_OPENROUTER_QUANTIZATIONS],
  };
}

/**
 * Return the OpenRouter request body with no-training routing and the allowed quantizations.
 * Other provider preferences stay.
 */
export function withOpenRouterDataPolicy<T extends Record<string, unknown>>(
  body: T,
): T & { provider: Record<string, unknown> } {
  return { ...body, provider: withJoshuProviderPrefs(asProviderPrefs(body.provider)) };
}

/**
 * The Hermes auxiliary tasks that call a model with `auxiliary.<task>.extra_body` (Hermes
 * v0.23.5, `auxiliary` in hermes_cli/config_defaults.py). Task `review` runs a subagent, which
 * follows provider_routing, so it is not in the list.
 */
export const HERMES_AUXILIARY_TASKS = [
  "vision",
  "compression",
  "approval",
  "mcp",
  "title_generation",
  "memory_query_rewrite",
  "tts_audio_tags",
  "voice_chat",
  "triage_specifier",
  "kanban_decomposer",
  "profile_describer",
  "goal_judge",
  "group_router",
  "curator",
  "monitor",
  "background_review",
  "moa_reference",
  "moa_aggregator",
] as const;

function asRecordOrEmpty(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * Set provider_routing.data_collection, and provider_routing.quantizations when it has no list,
 * in the Hermes config. Hermes sends provider_routing on main turns, Hermes cron jobs, workers,
 * and subagents; Hermes does not read quantizations, so the Hermes patch
 * scripts/patch-hermes-openrouter-quantizations.py adds them. Hermes does not send
 * provider_routing on auxiliary tasks, by design, so the same provider preferences go into
 * `auxiliary.<task>.extra_body.provider` of each auxiliary task (change hermes-v0234-upgrade).
 * Other keys, such as an ignore list that an operator or an earlier release wrote, stay.
 * Returns true when the config changed.
 */
export function syncJoshuOpenRouterDataPolicy(config: Record<string, unknown>): boolean {
  let changed = false;
  const routing = asProviderPrefs(config.provider_routing);
  const desired = withJoshuProviderPrefs(routing);
  if (JSON.stringify(config.provider_routing) !== JSON.stringify(desired)) {
    config.provider_routing = desired;
    changed = true;
  }
  const auxiliary = asRecordOrEmpty(config.auxiliary);
  for (const task of HERMES_AUXILIARY_TASKS) {
    const block = asRecordOrEmpty(auxiliary[task]);
    const extraBody = asRecordOrEmpty(block.extra_body);
    const provider = withJoshuProviderPrefs(asProviderPrefs(extraBody.provider));
    if (JSON.stringify(extraBody.provider) === JSON.stringify(provider)) continue;
    auxiliary[task] = { ...block, extra_body: { ...extraBody, provider } };
    changed = true;
  }
  if (changed) config.auxiliary = auxiliary;
  return changed;
}
