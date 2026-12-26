/**
 * Unit tests of the content goals client (change content-router, tasks 2.1 to 2.4 and 5.2): the
 * client of the router call route and its authentication, the box skill `joshu-content-cache` and
 * its seed, the recipe reader, learning a route and a recipe, dropping a route, the check of the
 * recipe output, the default social goals of skill `joshu-content-router`, and the media route.
 * Also the route cache with no wait (change route-cache-no-wait): no "no route" record, one new
 * route in the same report after the third fault, and the query input of a learned route. Also an
 * empty reply and HTTP 404 of a working route, and the names of a goal (change
 * router-empty-reply-and-social-query). No network: fake fetch, fake router, fake model.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fakeRouter, learnModel, POLY_ENDPOINT, polymarketReply, POLY_RECIPE, routeCandidateIds, tempHermesHome, VALYU_ENDPOINT } from "./lib/content-router-fakes.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-router-state-"));
// No provision file and a temporary state dir, so each setting comes from process.env.
process.env.JOSHU_COMPOSE_ENV_FILE = path.join(stateDir, "no-instance.env");
process.env.JOSHU_STATE_DIR = stateDir;

const { resolveRouterAuth, routerClient, RouterError, USAGE_WALLET_EMPTY } = await import("../src/contentRouter/client.ts");
const { writeMeteredProviderConfig } = await import("../src/meteredProviders/config.ts");
const store = await import("../src/contentRouter/store.ts");
const { applyRecipe, checkItems, checkRecipe, readPath } = await import("../src/contentRouter/recipe.ts");
const { resolveGoal, parseDefaultGoals, defaultSocialGoals, goalOfSource, COULD_NOT_BE_READ, BUILT_IN_SOCIAL_GOALS } = await import("../src/contentRouter/goals.ts");
const { makeMedia, parseMediaRequest, registerRouterMediaRoutes } = await import("../src/contentRouter/media.ts");
const learn = await import("../src/contentRouter/learn.ts");
const goals = await import("../src/contentRouter/goals.ts");
const { parseSources } = await import("../src/research/recurring/service.ts");

const ENV = ["JOSHU_ROUTER_MODE", "JOSHU_ROUTER_RELAY_URL", "JOSHU_ROUTER_API_KEY", "JOSHU_ROUTER_URL", "CONTROL_PLANE_URL", "JOSHU_INSTANCE_ID", "INSTANCE_AGENT_TOKEN"];
function resetEnv() {
  for (const name of ENV) delete process.env[name];
  fs.rmSync(path.join(stateDir, "connectors-providers.env"), { force: true });
}

/** A fake fetch that records each request and answers with `answer(url, init)`. */
function recordingFetch(answer) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    const { status = 200, body = {} } = answer(url, init);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return { requests, fetchImpl };
}

async function testClientAuth() {
  // Fleet box: the agent token, and the control plane of the box.
  resetEnv();
  Object.assign(process.env, {
    JOSHU_ROUTER_MODE: "relay",
    JOSHU_ROUTER_RELAY_URL: "https://cp.example/api/instances/providers/router/mcp",
    CONTROL_PLANE_URL: "https://cp.example",
    JOSHU_INSTANCE_ID: "inst-1",
    INSTANCE_AGENT_TOKEN: "tok",
    JOSHU_ROUTER_API_KEY: "jr_must_not_leak",
  });
  const fleet = resolveRouterAuth(stateDir);
  assert.deepEqual(fleet.auth, { kind: "agent token", bearer: "inst-1.tok", baseUrl: "https://cp.example" });
  const ok = recordingFetch(() => ({ body: { call_id: "rc_1", endpoint: "e1", capability: "c", channel: "treg", cost_usd: 0.002, body: { posts: [] } } }));
  const reply = await routerClient(fleet.auth, ok.fetchImpl).call({ endpoint: "e1", params: { query: "a" } }, Date.now() + 5000);
  assert.equal(ok.requests[0].url, "https://cp.example/api/router/call");
  assert.equal(ok.requests[0].init.headers.Authorization, "Bearer inst-1.tok");
  assert.deepEqual(JSON.parse(ok.requests[0].init.body), { endpoint: "e1", params: { query: "a" } });
  assert.deepEqual(reply.body, { posts: [] });

  // Self-hosted box: the router API key that the owner saved in Connectors.
  resetEnv();
  process.env.JOSHU_ROUTER_MODE = "direct";
  assert.deepEqual(resolveRouterAuth(stateDir), { auth: null, reason: "no router API key" });
  writeMeteredProviderConfig({ JOSHU_ROUTER_API_KEY: "jr_owner" }, stateDir);
  const own = resolveRouterAuth(stateDir);
  assert.deepEqual(own.auth, { kind: "router API key", bearer: "jr_owner", baseUrl: "https://hello.joshu.me" });
  const direct = recordingFetch(() => ({ body: { query: "x", capabilities: [] } }));
  await routerClient(own.auth, direct.fetchImpl).search("x posts", 20, Date.now() + 5000);
  assert.equal(direct.requests[0].url, "https://hello.joshu.me/api/router/catalog/search?q=x+posts&limit=20");
  assert.equal(direct.requests[0].init.headers.Authorization, "Bearer jr_owner");

  // Off.
  resetEnv();
  process.env.JOSHU_ROUTER_MODE = "off";
  assert.deepEqual(resolveRouterAuth(stateDir), { auth: null, reason: "content router off" });
  console.log("ok client: agent token on a fleet box, router API key on a self-hosted box");
}

async function testClientFailures() {
  const auth = { kind: "router API key", bearer: "jr_k", baseUrl: "https://hello.example" };
  const cases = [
    [402, { error: "insufficient_balance", balance_usd: 0, required_usd: 0.0021 }, USAGE_WALLET_EMPTY],
    [429, { error: "rate_limited", retry_after_seconds: 12 }, "rate limited"],
    [404, { error: "unknown_endpoint" }, "unknown endpoint"],
    [502, { error: "provider_error", status: 404, body: {} }, "provider error"],
    [503, { error: "no_channel_available" }, "no channel available"],
    [401, { error: "unauthorized" }, "unauthorized"],
  ];
  for (const [status, body, kind] of cases) {
    const { requests, fetchImpl } = recordingFetch(() => ({ status, body }));
    await assert.rejects(
      routerClient(auth, fetchImpl).call({ endpoint: "e1", params: {} }, Date.now() + 5000),
      (e) => e instanceof RouterError && e.kind === kind,
      `HTTP ${status}`,
    );
    assert.equal(requests.length, 1, `HTTP ${status}: no retry`);
  }
  const late = recordingFetch(() => ({}));
  await assert.rejects(routerClient(auth, late.fetchImpl).call({ endpoint: "e1", params: {} }, Date.now() - 1), (e) => e.kind === "timed out");
  const missing = recordingFetch(() => ({ status: 404, body: { error: "unknown_endpoint" } }));
  assert.equal(await routerClient(auth, missing.fetchImpl).endpoint("nope", Date.now() + 5000), null);
  console.log("ok client: HTTP 402 is 'usage wallet empty', and each other failure has its kind");
}

/** Write the route cache many times from two processes at once (task 2.2). */
function writerProcess(home, tag) {
  const script = `
    const store = await import(${JSON.stringify(path.join(repoRoot, "src", "contentRouter", "store.ts"))});
    for (let i = 0; i < 150; i++) {
      store.updateRoute("goal ${tag} " + (i % 5), () => ({ endpoint: "e-${tag}-" + i, queryInput: "query", fixedInputs: { pad: "x".repeat(2000) }, origin: "learned", learnedAt: "t", failures: 0 }), ${JSON.stringify(home)});
    }`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: repoRoot, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err))));
  });
}

async function testStore() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-hermes-"));
  try {
    const dir = store.ensureContentCache(home);
    assert.equal(dir, path.join(home, "skills", "joshu-content-cache"));
    assert.match(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8"), /^---\nname: joshu-content-cache/);
    const routes = store.readRoutes(home).routes;
    assert.equal(Object.keys(routes).length, 20, "5 default social goals and the 15 endpoints of joshu-social-posts");
    for (const kind of ["reddit posts", "youtube videos", "tiktok videos", "instagram reels", "x posts"]) assert.ok(routes[kind], kind);
    assert.equal(routes["instagram video transcript"].endpoint, "scrapecreators.x.v2-instagram-media-transcript");
    assert.equal(routes["instagram video transcript"].queryInput, "url");
    assert.equal(Object.values(routes).filter((r) => r.queryInput === "url").length, 15);
    assert.ok(Object.values(routes).every((r) => r.origin === "seed" && r.failures === 0));
    assert.equal(Object.keys(store.readShapes(home).shapes).length, 4, "the recipes of the four ScrapeCreators search endpoints");

    // A second ensure keeps what the box learned.
    store.updateRoute("Prediction  Market odds", () => ({ endpoint: "p", queryInput: "q", fixedInputs: {}, origin: "learned", learnedAt: "t", failures: 0 }), home);
    store.ensureContentCache(home);
    assert.equal(store.readRoutes(home).routes["prediction market odds"].endpoint, "p");

    await Promise.all([writerProcess(home, "a"), writerProcess(home, "b")]);
    const file = path.join(dir, "references", "routes.json");
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(parsed.schemaVersion, 1, "two writers at once leave valid JSON");
    assert.ok(Object.keys(parsed.routes).some((k) => k.startsWith("goal a") || k.startsWith("goal b")));
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith(".tmp")), [], "no temporary file is left");
    console.log("ok box skill joshu-content-cache: made at first use, seeded, safe with two writers at once");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function testRecipeReader() {
  const reply = polymarketReply();
  assert.equal(readPath(reply, "events.0.markets.0.outcomePrices.0"), "0.36", "a JSON string inside the reply is parsed");
  assert.equal(readPath(reply, ""), reply);
  assert.equal(readPath(reply, "events.9.title"), undefined);
  const recipe = checkRecipe(POLY_RECIPE);
  assert.ok(recipe && !recipe.publishedAt && !recipe.author);
  const items = applyRecipe(reply, recipe);
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], {
    url: "https://polymarket.com/event/democratic-presidential-nominee-2028",
    title: "Democratic Presidential Nominee 2028",
    text: "Will Gavin Newsom win the 2028 Democratic presidential nomination?",
    author: "",
    metrics: { odds: 0.36, volume: 412839210.52 },
  });
  assert.equal(checkRecipe({ list: "events", title: "title" }), null, "a recipe needs a url");
  assert.equal(checkRecipe("rm -rf /"), null);
  console.log("ok recipe reader: paths, templates, JSON strings, and the recipe check");
}

const POLY_GOAL = { id: "goal:prediction market odds", kind: "prediction market odds", label: "Prediction market odds", query: "2028 primaries", prefer: "Polymarket" };
const SEARCH = { sinceDay: "2026-10-02", today: "2026-11-01", deadline: Date.now() + 60_000 };
const NOW = () => new Date("2026-11-01T12:00:00.000Z");

async function testLearning() {
  const home = tempHermesHome();
  try {
    const router = fakeRouter();
    const model = learnModel();
    const deps = { client: router.client, llm: model.llm, home, now: NOW, hints: ["Polymarket for prediction market odds"] };

    // First use: one route model call and one recipe model call.
    const first = await resolveGoal(POLY_GOAL, SEARCH, deps);
    assert.equal(model.requests.length, 2, "one route model call and one recipe model call");
    assert.match(model.requests[0].messages[1].content, /Preferred provider: Polymarket/);
    assert.match(model.requests[0].messages[1].content, /success rate unknown/, "the route call sees the price and the health");
    assert.equal(first.endpoint, POLY_ENDPOINT.id);
    assert.deepEqual(router.calls[0], { endpoint: POLY_ENDPOINT.id, params: { limit_per_type: 5, q: "2028 primaries" } });
    assert.equal(first.state.state, "returned items");
    assert.equal(first.items.length, 3, "markets have no date, so all count");
    assert.equal(first.items[0].engagement.odds, 0.36);
    assert.equal(first.items[0].source, "goal:prediction market odds");
    const route = store.readRoutes(home).routes["prediction market odds"];
    assert.deepEqual([route.endpoint, route.queryInput, route.prefer, route.origin, route.failures], [POLY_ENDPOINT.id, "q", "Polymarket", "learned", 0]);
    assert.ok(store.readShapes(home).shapes[POLY_ENDPOINT.id], "the recipe is in the shape cache");

    // Second use with another query: no model call.
    const second = await resolveGoal({ ...POLY_GOAL, query: "2028 Iowa caucus" }, SEARCH, deps);
    assert.equal(model.requests.length, 2, "no model call on a second use");
    assert.equal(router.calls[1].params.q, "2028 Iowa caucus");
    assert.equal(second.items.length, 3);

    // The provider changes its reply: the recipe is learned again and replaced.
    const changed = fakeRouter({ replies: { [POLY_ENDPOINT.id]: () => ({ data: { results: polymarketReply().events } }) } });
    const relearn = learnModel({ recipe: { ...POLY_RECIPE, list: "data.results" } });
    const third = await resolveGoal(POLY_GOAL, SEARCH, { ...deps, client: changed.client, llm: relearn.llm });
    assert.equal(relearn.requests.length, 1, "one recipe model call, no route model call");
    assert.match(relearn.requests[0].messages[1].content, /The last recipe failed: no items/);
    assert.equal(third.items.length, 3);
    assert.equal(store.readShapes(home).shapes[POLY_ENDPOINT.id].list, "data.results");

    // The first and the second fault in a row keep the route, with no model call. The third fault
    // removes it, and the box learns one new route without the provider endpoint that failed.
    // Faults count once for each hour, so each of the three reports is one hour later.
    const failing = fakeRouter({ fail: { [POLY_ENDPOINT.id]: "provider error" } });
    for (let i = 1; i <= 3; i++) {
      const r = await resolveGoal(POLY_GOAL, SEARCH, { ...deps, client: failing.client, llm: relearn.llm, now: () => new Date(NOW().getTime() + i * 3_600_000) });
      // The third report shows the fault of the new route, for which the fake router has no reply.
      assert.deepEqual([r.state.state, r.state.engineStatus], ["could not be reached", i < 3 ? "provider error" : "unknown endpoint"]);
      const left = store.readRoutes(home).routes["prediction market odds"];
      if (i < 3) {
        assert.equal(left.failures, i);
        assert.equal(relearn.requests.length, 1, "no route model call before the third fault");
      } else assert.equal(left, undefined, "removed after three faults, and the new route that failed is not kept");
    }
    assert.equal(relearn.requests.length, 2, "one route model call at the third fault");
    assert.deepEqual(routeCandidateIds(relearn.requests[1].messages[1].content), [VALYU_ENDPOINT.id], "the failed provider endpoint is not a candidate");
    assert.deepEqual(failing.calls.map((c) => c.endpoint), [POLY_ENDPOINT.id, POLY_ENDPOINT.id, POLY_ENDPOINT.id, VALYU_ENDPOINT.id], "one more router call, for the new route");
    // An empty usage wallet is not a fault of the provider endpoint.
    store.updateRoute("reddit posts", (r) => r, home);
    const empty = fakeRouter({ failAll: "usage wallet empty" });
    const reddit = { id: "reddit", kind: "Reddit posts", label: "Reddit", query: "humanoid robots" };
    for (let i = 0; i < 3; i++) await resolveGoal(reddit, SEARCH, { ...deps, client: empty.client });
    assert.equal(store.readRoutes(home).routes["reddit posts"].failures, 0);
    assert.equal(model.requests.length, 2, "no route model call for an empty usage wallet");

    // Without a client, the goal says why.
    const none = await resolveGoal(reddit, SEARCH, { client: null, unavailable: "no router API key", home });
    assert.deepEqual([none.state.state, none.state.engineStatus], ["could not be reached", "no router API key"]);
    console.log("ok learning: route and recipe learned once, no model call the second time, relearn on a new shape, route removed after three faults");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function testRecipeCheck() {
  const home = tempHermesHome();
  try {
    // A recipe that maps the profile link instead of the link of each market.
    const profile = { ...POLY_RECIPE, url: "https://polymarket.com/profile/{markets.0.outcomes.0}" };
    store.saveShape(POLY_ENDPOINT.id, profile, "2026-11-01T00:00:00.000Z", home);
    store.updateRoute("prediction market odds", () => ({ endpoint: POLY_ENDPOINT.id, queryInput: "q", fixedInputs: {}, prefer: "Polymarket", origin: "learned", learnedAt: "t", failures: 0 }), home);
    const items = applyRecipe(polymarketReply(), profile);
    assert.deepEqual(checkItems(items, "2026-11-01", profile), { ok: false, reason: "3 items share 1 links" });

    const router = fakeRouter();
    const model = learnModel({ recipe: profile });
    const result = await resolveGoal(POLY_GOAL, SEARCH, { client: router.client, llm: model.llm, home, now: NOW });
    assert.equal(model.requests.length, 1, "one new learning");
    assert.match(model.requests[0].messages[1].content, /share 1 links/);
    assert.deepEqual([result.state.state, result.state.engineStatus, result.items.length], ["could not be reached", COULD_NOT_BE_READ, 0]);
    assert.equal(store.readRoutes(home).routes["prediction market odds"].failures, 1, "a goal that could not be read counts as a failure");

    // Dates after tomorrow fail the check, and so do items with no link.
    const dated = [{ url: "https://a/1", title: "a", text: "", author: "", publishedAt: "2027-01-01", metrics: {} }];
    assert.equal(checkItems(dated, "2026-11-01", { ...profile, publishedAt: { path: "d", format: "iso" } }).ok, false);
    assert.equal(checkItems([{ ...dated[0], url: "" }], "2026-11-01", profile).ok, false);
    console.log("ok recipe check: a profile link fails, one new learning, then 'could not be read'");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** Issue #246: a search that finds nothing is "returned no items" and no fault of the route. */
async function testEmptyReply() {
  const home = tempHermesHome();
  const YT = "scrapecreators.x.v1-youtube-search";
  const IG = "scrapecreators.x.v2-instagram-reels-search";
  const youtube = { id: "youtube", kind: "YouTube videos", label: "YouTube", query: "insurance claims AI Clara Analytics Lawdify" };
  const reels = { id: "instagram", kind: "Instagram reels", label: "Instagram", query: youtube.query };
  // The lists of a YouTube search reply (docs of ScrapeCreators, 2026-12-18): no video, and Shorts and shelves.
  const noVideos = {
    success: true, credits_remaining: 1, videos: [], channels: [], playlists: [], lives: [],
    shorts: [{ id: "s1", url: "https://www.youtube.com/watch?v=s1", title: "A Short" }],
    shelves: [{ type: "shelf", title: "People also watched", items: [{ id: "v1", title: "Another video" }] }],
  };
  const failures = (kind) => store.readRoutes(home).routes[kind]?.failures;
  try {
    const model = learnModel({ recipe: { list: "videos", url: "url", title: "title" } });
    const deps = { client: fakeRouter({ replies: { [YT]: () => noVideos } }).client, llm: model.llm, home, now: NOW };
    const seedShape = store.readShapes(home).shapes[YT];
    for (let i = 0; i < 3; i++) {
      const r = await resolveGoal(youtube, SEARCH, { ...deps, now: () => new Date(NOW().getTime() + i * 3_600_000) });
      assert.deepEqual([r.state.state, r.state.engineStatus, r.items.length], ["returned no items", "ok", 0]);
    }
    assert.equal(failures("youtube videos"), 0, "no fault of the route");
    assert.equal(model.requests.length, 0, "no recipe model call for an empty reply");

    // The first reply of a provider endpoint with no recipe is empty: the box does not keep a recipe that it could not check.
    const shapes = store.readShapes(home);
    delete shapes.shapes[YT];
    store.writeJsonAtomic(path.join(store.contentCacheDir(home), "references", "shapes.json"), shapes);
    assert.equal((await resolveGoal(youtube, SEARCH, deps)).state.state, "returned no items");
    assert.equal(store.readShapes(home).shapes[YT], undefined);
    assert.equal(failures("youtube videos"), 0);
    store.saveShape(YT, seedShape, "t", home);

    // Items that the recipe cannot read are still "could not be read".
    const unreadable = fakeRouter({ replies: { [YT]: () => ({ videos: [{ name: "no link and no title" }] }) } });
    const bad = await resolveGoal(youtube, SEARCH, { ...deps, client: unreadable.client });
    assert.deepEqual([bad.state.state, bad.state.engineStatus], ["could not be reached", COULD_NOT_BE_READ]);
    assert.equal(failures("youtube videos"), 1);

    // HTTP 404 of the provider: no results when the route returned items in the last 14 days, else a fault.
    const gone = (status) => fakeRouter({ fail: { [IG]: new RouterError("provider error", `the provider answered ${status}`, status) } }).client;
    const success = (days) => store.updateRoute("instagram reels", (r) => ({ ...r, failures: 0, lastFailureAt: undefined, lastSuccessAt: days === null ? undefined : new Date(NOW().getTime() - days * 86_400_000).toISOString() }), home);
    for (const [days, status, state, engine, count] of [
      [2, 404, "returned no items", "ok", 0],
      [2, 500, "could not be reached", "provider error", 1],
      [2, 400, "could not be reached", "provider error", 1],
      [15, 404, "could not be reached", "provider error", 1],
      [null, 404, "could not be reached", "provider error", 1],
    ]) {
      success(days);
      const before = store.readRoutes(home).routes["instagram reels"].lastSuccessAt;
      const r = await resolveGoal(reels, SEARCH, { ...deps, client: gone(status) });
      assert.deepEqual([r.state.state, r.state.engineStatus, failures("instagram reels")], [state, engine, count], `HTTP ${status}, last items ${days} days ago`);
      assert.equal(store.readRoutes(home).routes["instagram reels"].lastSuccessAt, before, "a 404 is not a success, so the 14 days run on");
    }
    // The content router itself answers 404 for a provider endpoint that its catalog does not have.
    success(2);
    const unknown = await resolveGoal(reels, SEARCH, { ...deps, client: fakeRouter({ fail: { [IG]: "unknown endpoint" } }).client });
    assert.deepEqual([unknown.state.engineStatus, failures("instagram reels")], ["unknown endpoint", 1]);
    console.log("ok empty reply: an empty list of results and HTTP 404 of a working route give no items and no fault");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** Issue #245: the names of a goal are searched as exact phrases on the same route. */
async function testNames() {
  const home = tempHermesHome();
  const RD = "scrapecreators.reddit.search.posts";
  const post = (id, title, extra = {}) => ({ permalink: `/r/x/${id}`, title, created_utc: Date.parse("2026-10-30T00:00:00Z") / 1000, score: 5, ...extra });
  const byQuery = {
    "insurance claims AI": [post("a", "AI reads insurance claims"), post("b", "Clara Analytics raises money")],
    '"Clara Analytics"': [post("b", "Clara Analytics raises money"), post("c", "We tried it", { selftext: "#ClaraAnalytics works" }), post("d", "Ten data analytics tips")],
    '"Lawdify"': [],
  };
  const goal = { id: "reddit", kind: "Reddit posts", label: "Reddit", query: "insurance claims AI", names: ["Clara Analytics", "Lawdify"] };
  try {
    const router = fakeRouter({ replies: { [RD]: (p) => ({ posts: byQuery[p.query] }) } });
    const r = await resolveGoal(goal, SEARCH, { client: router.client, home, now: NOW });
    assert.deepEqual(router.calls.map((c) => c.params.query), ["insurance claims AI", '"Clara Analytics"', '"Lawdify"']);
    assert.deepEqual(r.items.map((i) => i.url.at(-1)), ["a", "b", "c"], "merged, each post once, and no post without the name");
    assert.equal(r.state.state, "returned items");

    // The topic query finds nothing and a name does: the source returned items, and the route has a success.
    store.updateRoute("reddit posts", (e) => ({ ...e, lastSuccessAt: undefined }), home);
    const onlyName = await resolveGoal({ ...goal, query: "nothing" }, SEARCH, { client: fakeRouter({ replies: { [RD]: (p) => ({ posts: byQuery[p.query] ?? [] }) } }).client, home, now: NOW });
    assert.deepEqual([onlyName.state.state, onlyName.items.length], ["returned items", 2]);
    assert.equal(store.readRoutes(home).routes["reddit posts"].lastSuccessAt, NOW().toISOString());

    // A name whose call fails leaves out only its posts and is no fault of the route.
    const flaky = fakeRouter({ replies: { [RD]: (p) => ({ posts: byQuery[p.query] }) }, fail: { [RD]: (calls) => (calls.length === 2 ? "timed out" : undefined) } });
    const partial = await resolveGoal(goal, SEARCH, { client: flaky.client, home, now: NOW });
    assert.deepEqual([partial.state.state, partial.items.length, flaky.calls.length], ["returned items", 2, 3]);
    assert.equal(store.readRoutes(home).routes["reddit posts"].failures, 0);

    // When the topic query fails, the box does not pay for the names.
    const down = fakeRouter({ failAll: "usage wallet empty" });
    await resolveGoal(goal, SEARCH, { client: down.client, home, now: NOW });
    assert.equal(down.calls.length, 1);
    console.log("ok names: exact phrases on the same route, merged posts, one source state");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function testDefaultGoals() {
  const skill = fs.readFileSync(path.join(repoRoot, "integrations", "hermes", "skills", "research", "joshu-content-router", "SKILL.md"), "utf8");
  const goals = parseDefaultGoals(skill);
  assert.deepEqual(goals.map((g) => g.id), ["reddit", "youtube", "tiktok", "instagram", "x"]);
  assert.deepEqual(goals, BUILT_IN_SOCIAL_GOALS, "the skill and the built-in list agree");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-hermes-"));
  try {
    assert.deepEqual(defaultSocialGoals(repoRoot, home), goals, "the copy of the release when the box has none");
    const boxCopy = path.join(home, "skills", "research", "joshu-content-router");
    fs.mkdirSync(boxCopy, { recursive: true });
    fs.writeFileSync(path.join(boxCopy, "SKILL.md"), "## Default social goals\n\n| Id | Goal | Label |\n|---|---|---|\n| reddit | Reddit posts | Reddit |\n| hn | Hacker News stories | Hacker News |\n");
    assert.deepEqual(defaultSocialGoals(repoRoot, home).map((g) => g.id), ["reddit", "hn"], "a new default is a skill change");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  assert.equal(goalOfSource("youtube").kind, "YouTube videos", "an old source id maps to its goal");
  assert.equal(goalOfSource("goal:prediction market odds").label, "Prediction market odds");
  assert.equal(goalOfSource("web"), null);
  console.log("ok default social goals from skill joshu-content-router");
}

/** Security review, issue 1: a goal never learns a route to a costly or unchecked provider endpoint. */
async function testCostLimits() {
  const base = { provider: "P", provider_slug: "p", title: "t", capabilities: [], channels: [], served_via: "treg", success_rate_30d: null, median_latency_ms_30d: null, calls_30d: 0, price_varies: false };
  const endpoints = [
    { ...base, id: "ok.search", price_usd: 0.002 },
    { ...base, id: "varies.search", price_usd: 0.001, price_varies: true },
    { ...base, id: "treg.x.search.posts", price_usd: 0.001 },
    { ...base, id: "dear.search", price_usd: 0.05 },
    { ...base, id: "unpriced.search", price_usd: null },
    { ...base, id: "bad id; rm", price_usd: 0.001 },
  ];
  const client = {
    async search() {
      return { capabilities: [{ id: "x.search", kind: "data", endpoints }, { id: "video.generate", kind: "media", endpoints: [{ ...base, id: "fal.video.cheap", price_usd: 0.001 }] }] };
    },
  };
  assert.deepEqual((await learn.routeCandidates(client, "x posts", undefined, Date.now() + 5000)).map((e) => e.id), ["ok.search", "dear.search"], "data only, a known fixed price, no treg.");
  assert.equal(learn.goalEndpointAllowed("data", { id: "dear.search", price_usd: 0.05, price_varies: false }), true, "no price cap");

  // The model answer is checked against the JSON Schema of the endpoint.
  const detail = { id: "ok.search", inputs: { type: "object", properties: { query: {}, limit: {}, sort: {}, max_results: {} } } };
  const details = new Map([["ok.search", detail]]);
  assert.equal(learn.checkRouteAnswer({ endpoint: "ok.search", query_input: "q", fixed_inputs: {} }, details), null, "a query input that the schema does not have");
  assert.equal(learn.checkRouteAnswer({ endpoint: "other", query_input: "query" }, details), null, "an endpoint that is not a candidate");
  assert.deepEqual(
    learn.checkRouteAnswer({ endpoint: "ok.search", query_input: "query", fixed_inputs: { limit: 500, max_results: "200", sort: "top", unknown: 1, query: "x", nested: { a: 1 } } }, details),
    { endpoint: "ok.search", queryInput: "query", fixedInputs: { sort: "top" } },
    "unknown names, objects, and counts above 50 are left out",
  );
  assert.deepEqual(learn.cleanFixedInputs({ limit: 20, sort: "<script>" }), { limit: 20 });

  // A route cache entry that someone edited is checked before a paid call.
  assert.equal(goals.usableRoute({ endpoint: "treg.x.search.posts", queryInput: "q", fixedInputs: {}, failures: 0 }), null);
  assert.equal(goals.usableRoute({ endpoint: "a b", queryInput: "q", fixedInputs: {}, failures: 0 }), null);
  assert.deepEqual(goals.usableRoute({ endpoint: "ok.search", queryInput: "q", fixedInputs: { limit: 9999, sort: "top" }, failures: 0 }).fixedInputs, { sort: "top" });

  // At most five goal: sources.
  assert.equal(parseSources(["web", ...[1, 2, 3, 4, 5, 6].map((n) => `goal:kind ${n}`)]), null);
  assert.equal(parseSources(["web", ...[1, 2, 3, 4, 5].map((n) => `goal:kind ${n}`)]).length, 6);
  const home = tempHermesHome();
  try {
    const router = fakeRouter({ failAll: "usage wallet empty" });
    const many = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ id: `goal:kind ${n}`, kind: `kind ${n}`, label: `Kind ${n}`, query: "q" }));
    const reddit = { id: "reddit", kind: "Reddit posts", label: "Reddit", query: "q" };
    const out = await goals.resolveGoals([reddit, ...many], SEARCH, { client: router.client, llm: learnModel().llm, home, now: NOW });
    assert.equal(out.sources.length, 8);
    assert.deepEqual(out.sources.filter((s) => s.engineStatus === goals.TOO_MANY_GOALS).map((s) => s.name), ["goal:kind 6", "goal:kind 7"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  console.log("ok cost limits: data endpoints at a fixed price under the cap, inputs checked against the schema, at most five goal sources");
}

/** The route cache is a plain cache (change route-cache-no-wait): no "no route" record and no wait. */
async function testNoWait() {
  const home = tempHermesHome();
  const routesFile = path.join(home, "skills", "joshu-content-cache", "references", "routes.json");
  try {
    // A learned route that gives no items is not kept, and the next use learns again.
    const router = fakeRouter({ replies: { [POLY_ENDPOINT.id]: () => ({ events: [] }) } });
    const model = learnModel();
    const deps = { client: router.client, llm: model.llm, home, now: NOW };
    const first = await resolveGoal(POLY_GOAL, SEARCH, deps);
    assert.equal(first.state.state, "returned no items");
    assert.equal(store.readRoutes(home).routes["prediction market odds"], undefined, "no entry for a route with no items");
    assert.deepEqual([model.requests.length, router.calls.length], [1, 1]);
    const second = await resolveGoal(POLY_GOAL, SEARCH, deps);
    assert.equal(second.state.state, "returned no items");
    assert.deepEqual([model.requests.length, router.calls.length], [2, 2], "the next use searches and learns again, with no wait");

    // No provider endpoint in the router catalog: no record, and the next use searches again.
    store.updateRoute("x posts", () => undefined, home);
    const empty = fakeRouter({ catalog: [] });
    const x = { id: "x", kind: "X posts", label: "X", query: "q" };
    for (const searches of [1, 2]) {
      const none = await resolveGoal(x, SEARCH, { ...deps, client: empty.client });
      assert.deepEqual([none.state.state, none.state.engineStatus], ["could not be reached", goals.NO_ROUTE]);
      assert.equal(empty.searches.length, searches);
    }
    assert.equal(store.readRoutes(home).routes["x posts"], undefined);
    assert.doesNotMatch(fs.readFileSync(routesFile, "utf8"), /retryAfter|"reason"/);

    // The records that an older release wrote on a box (2026-11-20) are removed, and the other entries stay.
    const old = store.readRoutes(home);
    const record = (endpoint) => ({ endpoint, queryInput: "", fixedInputs: {}, origin: "learned", learnedAt: "2026-11-18T08:00:00.000Z", failures: 0, retryAfter: "2099-01-01T00:00:00.000Z", reason: "returned no items" });
    old.routes["youtube videos"] = record("youtube.x.youtube-activities-list");
    old.routes["instagram reels"] = record("crawl4ai.instagram.user.reels");
    old.routes["x posts"] = record("anyapi.instagram.user_reposts");
    store.writeJsonAtomic(routesFile, old);
    store.ensureContentCache(home);
    const healed = JSON.parse(fs.readFileSync(routesFile, "utf8")).routes;
    assert.deepEqual(["youtube videos", "instagram reels", "x posts"].map((k) => healed[k]), [undefined, undefined, undefined]);
    assert.equal(healed["reddit posts"].endpoint, "scrapecreators.reddit.search.posts", "the other entries stay");
    assert.equal(Object.keys(healed).length, 17);

    // The goal kind of a removed record is learned at the next use.
    const youtubeSearch = { ...POLY_ENDPOINT, id: "scrapecreators.x.v1-youtube-search", provider: "ScrapeCreators", provider_slug: "scrapecreators", title: "Search YouTube videos" };
    const tube = fakeRouter({ catalog: [youtubeSearch] });
    const tubeModel = learnModel();
    const videos = await resolveGoal({ id: "youtube", kind: "YouTube videos", label: "YouTube", query: "humanoid robots" }, SEARCH, { ...deps, client: tube.client, llm: tubeModel.llm });
    assert.equal(tubeModel.requests.length, 1, "one route model call at that use");
    assert.equal(tube.calls[0].endpoint, youtubeSearch.id);
    assert.equal(videos.state.state, "returned items");
    assert.deepEqual([store.readRoutes(home).routes["youtube videos"].endpoint, store.readRoutes(home).routes["youtube videos"].queryInput], [youtubeSearch.id, "q"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  console.log("ok no wait: a route with no items is not kept, old 'no route' records are removed, and each use learns again");
}

/** The third fault in a row removes a cached route, and the same report gets one new route (change route-cache-no-wait). */
async function testRemovedRouteIsReplaced() {
  const home = tempHermesHome();
  try {
    const goal = { id: "goal:prediction market odds", kind: "prediction market odds", label: "Prediction market odds", query: "2028 primaries" };
    store.updateRoute(goal.kind, () => ({ endpoint: POLY_ENDPOINT.id, queryInput: "q", fixedInputs: {}, origin: "learned", learnedAt: "t", failures: 2 }), home);
    const router = fakeRouter({ fail: { [POLY_ENDPOINT.id]: "provider error" }, replies: { [VALYU_ENDPOINT.id]: () => polymarketReply() } });
    const model = learnModel();
    const deps = { client: router.client, llm: model.llm, home, now: NOW };
    const result = await resolveGoal(goal, SEARCH, deps);
    assert.deepEqual([result.state.state, result.endpoint, result.items.length], ["returned items", VALYU_ENDPOINT.id, 3], "the same report has the items of the new route");
    assert.deepEqual(router.calls.map((c) => c.endpoint), [POLY_ENDPOINT.id, VALYU_ENDPOINT.id], "one more router call");
    assert.equal(model.requests.length, 2, "one route model call and the recipe model call of the new provider endpoint");
    assert.deepEqual(routeCandidateIds(model.requests[0].messages[1].content), [VALYU_ENDPOINT.id], "the failed provider endpoint is not a candidate");
    const kept = store.readRoutes(home).routes[goal.kind];
    assert.deepEqual([kept.endpoint, kept.queryInput, kept.origin, kept.failures], [VALYU_ENDPOINT.id, "q", "learned", 0]);
    // The next report uses the new route with no model call.
    await resolveGoal(goal, SEARCH, deps);
    assert.equal(model.requests.length, 2);

    // A goal learns at most one route: a goal with no entry whose new route fails does not learn a second one.
    store.updateRoute(goal.kind, () => undefined, home);
    const broken = fakeRouter({ fail: { [POLY_ENDPOINT.id]: "provider error", [VALYU_ENDPOINT.id]: "provider error" } });
    const once = learnModel();
    const failed = await resolveGoal(goal, SEARCH, { ...deps, client: broken.client, llm: once.llm });
    assert.deepEqual([failed.state.state, failed.state.engineStatus], ["could not be reached", "provider error"]);
    assert.deepEqual([once.requests.length, broken.calls.length], [1, 1], "one route model call and one router call");
    assert.equal(store.readRoutes(home).routes[goal.kind], undefined);

    // The new route cannot be learned (the router catalog has only the failed provider endpoint): the goal keeps the fault of the cached route.
    store.updateRoute(goal.kind, () => ({ endpoint: POLY_ENDPOINT.id, queryInput: "q", fixedInputs: {}, origin: "learned", learnedAt: "t", failures: 2 }), home);
    const alone = fakeRouter({ catalog: [POLY_ENDPOINT], fail: { [POLY_ENDPOINT.id]: "timed out" } });
    const none = await resolveGoal(goal, SEARCH, { ...deps, client: alone.client, llm: once.llm });
    assert.deepEqual([none.state.state, none.state.engineStatus, none.endpoint], ["could not be reached", "timed out", POLY_ENDPOINT.id]);
    assert.deepEqual([once.requests.length, alone.calls.length, alone.searches.length], [1, 1, 1], "a catalog search, no model call, no second router call");
    assert.equal(store.readRoutes(home).routes[goal.kind], undefined);

    // The topics of one recurring report call the same provider endpoint at the same time: their
    // faults count as one, so one passing fault does not remove a route that works.
    store.updateRoute(goal.kind, () => ({ endpoint: POLY_ENDPOINT.id, queryInput: "q", fixedInputs: {}, origin: "learned", learnedAt: "t", failures: 0 }), home);
    const blip = fakeRouter({ fail: { [POLY_ENDPOINT.id]: "provider error" } });
    const idle = learnModel();
    await Promise.all([1, 2, 3, 4].map((n) => resolveGoal({ ...goal, query: `topic ${n}` }, SEARCH, { ...deps, client: blip.client, llm: idle.llm })));
    const counted = store.readRoutes(home).routes[goal.kind];
    assert.deepEqual([counted.endpoint, counted.failures, counted.lastFailureAt], [POLY_ENDPOINT.id, 1, NOW().toISOString()], "four faults at the same time count as one");
    assert.equal(idle.requests.length, 0);
    // A call that returns items sets the count back to zero.
    await resolveGoal(goal, SEARCH, { ...deps, client: fakeRouter().client, llm: idle.llm });
    assert.deepEqual([store.readRoutes(home).routes[goal.kind].failures, store.readRoutes(home).routes[goal.kind].lastFailureAt], [0, undefined]);

    // A fault does not count against an entry of another provider endpoint that another report wrote.
    store.updateRoute(goal.kind, () => ({ endpoint: POLY_ENDPOINT.id, queryInput: "q", fixedInputs: {}, origin: "learned", learnedAt: "t", failures: 2 }), home);
    const swap = fakeRouter({
      fail: {
        [POLY_ENDPOINT.id]: () => {
          store.updateRoute(goal.kind, () => ({ endpoint: VALYU_ENDPOINT.id, queryInput: "q", fixedInputs: {}, origin: "learned", learnedAt: "t", failures: 0 }), home);
          return "provider error";
        },
      },
    });
    const quiet = learnModel();
    await resolveGoal(goal, SEARCH, { ...deps, client: swap.client, llm: quiet.llm });
    assert.deepEqual([store.readRoutes(home).routes[goal.kind].endpoint, store.readRoutes(home).routes[goal.kind].failures], [VALYU_ENDPOINT.id, 0]);
    assert.equal(quiet.requests.length, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  console.log("ok a removed route: one new route in the same report, without the failed provider endpoint, and at most one new route for a goal");
}

/** A learned route is valid only when its query input is an input of the provider endpoint (change route-cache-no-wait). */
async function testQueryInput() {
  const detail = { id: "ok.search", inputs: { type: "object", properties: { query: {}, limit: {} } } };
  const details = new Map([["ok.search", detail]]);
  assert.equal(learn.checkRouteAnswer({ endpoint: "ok.search", query_input: "", fixed_inputs: {} }, details), null, "an empty query input");
  assert.equal(learn.checkRouteAnswer({ endpoint: "ok.search", fixed_inputs: {} }, details), null, "no query input");
  assert.equal(learn.checkRouteAnswer({ endpoint: "ok.search", query_input: "keywords", fixed_inputs: {} }, details), null, "a name that the JSON Schema does not have");
  assert.deepEqual(learn.checkRouteAnswer({ endpoint: "ok.search", query_input: " query ", fixed_inputs: {} }, details), { endpoint: "ok.search", queryInput: "query", fixedInputs: {} });
  assert.equal(goals.usableRoute({ endpoint: "ok.search", queryInput: "", fixedInputs: {}, failures: 0 }), null, "a cached entry with an empty query input is not called");

  const home = tempHermesHome();
  try {
    for (const query_input of ["", "keywords"]) {
      const router = fakeRouter();
      const model = learnModel({ route: { query_input } });
      const result = await resolveGoal(POLY_GOAL, SEARCH, { client: router.client, llm: model.llm, home, now: NOW });
      assert.deepEqual([result.state.state, result.state.engineStatus], ["could not be reached", goals.NO_ROUTE]);
      assert.equal(router.calls.length, 0, `no router call for query input "${query_input}"`);
      assert.equal(store.readRoutes(home).routes["prediction market odds"], undefined);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  console.log("ok query input: an empty or unknown query input gives no router call and no entry");
}

/** Security review, issue 2: recipes are strict paths, and only the link can be an https template. */
function testStrictRecipes() {
  for (const [endpoint, recipe] of Object.entries(store.seedShapes().shapes)) assert.ok(checkRecipe(recipe), `seed ${endpoint}`);
  assert.ok(checkRecipe(POLY_RECIPE));
  const ok = { list: "items", url: "url", title: "title" };
  const bad = [
    { ...ok, list: "items; rm -rf" },
    { ...ok, title: "{title}" },
    { ...ok, url: "http://evil.example/{id}" },
    { ...ok, url: "javascript:alert(1)//{id}" },
    { ...ok, url: "https://evil.example/{id}<script>" },
    { ...ok, url: `https://a.example/${"x".repeat(200)}{id}` },
    { ...ok, text: ["a", "b", "c", "d", "e"] },
    { ...ok, author: "a".repeat(101) },
    { ...ok, metrics: { views: "$(id)" } },
    { ...ok, metrics: { "Views!": "v" } },
    { ...ok, publishedAt: { path: "{d}", format: "iso" } },
  ];
  for (const r of bad) assert.equal(checkRecipe(r), null, JSON.stringify(r).slice(0, 80));
  assert.ok(checkRecipe({ ...ok, url: "https://www.youtube.com/watch?v={id}" }));
  console.log("ok strict recipes: paths and https link templates only");
}

/** An optional field given as an empty list is "no field"; url and title stay required (a You.com web search, 2026-11-06). */
function testEmptyListFields() {
  // The answer of deepseek/deepseek-v4.1-flash for you.web.search that the box refused.
  const answer = { list: "results.web", url: "url", title: "title", text: "description", author: [], publishedAt: { path: "page_age", format: "iso" }, metrics: {} };
  const recipe = checkRecipe(answer);
  assert.ok(recipe, "a recipe with author [] is valid");
  assert.equal(recipe.author, undefined);
  assert.equal(recipe.metrics, undefined);
  const reply = {
    results: {
      web: [
        { url: "https://example.com/a", title: "First result", description: "About &quot;a&quot;", page_age: "2026-11-05T21:24:23", snippets: [] },
        { url: "https://example.com/b", title: "Second result", description: "About b", page_age: "2026-11-04T08:00:00", snippets: [] },
      ],
    },
  };
  const items = applyRecipe(reply, recipe);
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], { url: "https://example.com/a", title: "First result", text: 'About "a"', author: "", publishedAt: "2026-11-05", metrics: {} });
  assert.deepEqual(checkItems(items, "2026-11-06", recipe), { ok: true });

  // Other optional fields: an empty list is left out, and a date with no path means no date.
  const base = { list: "items", url: "url", title: "title" };
  assert.deepEqual(checkRecipe({ ...base, text: [], metrics: { views: [], likes: "likes" }, publishedAt: { path: [], format: "iso" } }), { ...base, metrics: { likes: "likes" } });
  // url and title stay required.
  for (const r of [{ ...base, url: [] }, { ...base, title: [] }, { ...base, url: "" }, { ...base, title: "" }, { list: "items", url: "url" }]) {
    assert.equal(checkRecipe(r), null, JSON.stringify(r));
  }
  // Too many paths and bad paths are still refused.
  assert.equal(checkRecipe({ ...base, author: ["a", "b", "c", "d", "e"] }), null);
  assert.equal(checkRecipe({ ...base, author: ["a", "$(id)"] }), null);
  assert.equal(checkRecipe({ ...base, metrics: { views: ["v", "{x}"] } }), null);
  console.log("ok empty optional fields: author [] counts as no author, url and title stay required");
}

async function testMedia() {
  const desktop = fs.mkdtempSync(path.join(os.tmpdir(), "joshu-desktop-"));
  try {
    const calls = [];
    const client = {
      async call(request, _deadline, opts) {
        calls.push({ request, opts });
        const body = request.capability === "image.generate" ? { images: [{ url: "https://fal.media/files/a/b.png" }] } : { video: { url: "https://fal.media/files/c/d.mp4" } };
        return { call_id: "rc_1", endpoint: request.endpoint === "auto" ? "fal.image.flux" : request.endpoint, capability: request.capability, channel: "fal", cost_usd: 0.04, body: opts?.body ?? nextBody ?? body };
      },
      async endpoint(id) {
        const listed = { "fal.video.seedance-2-pro": ["video.generate"], "fal.image.nano-banana-pro": ["image.generate"], "scrapecreators.reddit.search.posts": ["reddit.search.posts"] };
        return listed[id] ? { id, capabilities: listed[id] } : null;
      },
    };
    let nextBody = null;
    const downloads = [];
    const fetchImpl = async (url, init) => {
      downloads.push({ url, init });
      return new Response(Buffer.from(url.endsWith(".png") ? "PNGDATA" : "MP4DATA"), { status: 200, headers: { "content-type": url.endsWith(".png") ? "image/png" : "video/mp4" } });
    };
    // fal.media is public; the other names point to the private network or to the box itself.
    const lookup = async (host) => ({ "fal.media": ["151.101.1.1"], "evil.example": ["10.0.0.5"], "rebind.example": ["93.184.216.34", "127.0.0.1"] })[host] ?? [];
    const deps = { client, desktopRoot: desktop, fetchImpl, lookup, now: NOW };

    const image = await makeMedia({ kind: "image", prompt: "a red bicycle", options: { aspect_ratio: "square" } }, deps);
    assert.equal(image.ok, true);
    assert.deepEqual(calls[0].request, { endpoint: "auto", capability: "image.generate", params: { aspect_ratio: "square", prompt: "a red bicycle" } });
    assert.equal(fs.readFileSync(image.path, "utf8"), "PNGDATA");
    assert.equal(path.dirname(image.path), desktop, "the file is on the Desktop");
    assert.match(image.desktopPath, /^image-20261101-120000-[0-9a-f]{6}\.png$/);

    const video = await makeMedia({ kind: "video", prompt: "a red bicycle in the rain", endpoint: "fal.video.seedance-2-pro" }, deps);
    assert.equal(video.ok, true);
    assert.deepEqual(calls[1].request, { endpoint: "fal.video.seedance-2-pro", capability: "video.generate", params: { prompt: "a red bicycle in the rain" } });
    assert.equal(calls[1].opts.timeoutMs, 600_000, "a video may take ten minutes");
    assert.ok(video.path.endsWith(".mp4"));

    // Download checks (security review): https only, public hosts, each redirect, and the byte limit.
    assert.equal(downloads[0].init.redirect, "manual", "the box follows no redirect without a check");
    for (const [link, reason] of [
      ["http://fal.media/files/a.png", /not https/],
      ["https://evil.example/a.png", /not public/],
      ["https://rebind.example/a.png", /not public/],
      ["https://127.0.0.1/a.png", /not public/],
      ["https://[::1]/a.png", /not public/],
      ["https://169.254.169.254/latest/meta-data", /not public/],
      ["https://localhost/a.png", /not public/],
    ]) {
      nextBody = { images: [{ url: link }] };
      const r = await makeMedia({ kind: "image", prompt: "x" }, deps);
      assert.equal(r.ok, false, link);
      assert.match(r.error, reason, link);
    }
    nextBody = { images: [{ url: "https://fal.media/files/redirect.png" }] };
    const redirecting = async (url, init) => {
      downloads.push({ url, init });
      if (url.endsWith("redirect.png")) return new Response(null, { status: 302, headers: { location: "https://127.0.0.1:8788/joshu/api/secret.png" } });
      return new Response(Buffer.from("PNGDATA"), { status: 200, headers: { "content-type": "image/png" } });
    };
    const redirected = await makeMedia({ kind: "image", prompt: "x" }, { ...deps, fetchImpl: redirecting });
    assert.match(redirected.error, /127\.0\.0\.1 is not public/, "a redirect to the box itself is refused");
    assert.ok(!downloads.some((d) => d.url.includes("127.0.0.1")), "the box never fetched the private link");
    nextBody = { images: [{ url: "https://fal.media/files/huge.png" }] };
    const declaredHuge = async () => new Response(Buffer.from("x"), { status: 200, headers: { "content-type": "image/png", "content-length": String(26 * 1024 * 1024) } });
    assert.match((await makeMedia({ kind: "image", prompt: "x" }, { ...deps, fetchImpl: declaredHuge })).error, /too large/);
    const streamedHuge = async () => new Response(new ReadableStream({
      pull(c) { c.enqueue(new Uint8Array(1024 * 1024)); },
    }), { status: 200, headers: { "content-type": "image/png" } });
    assert.match((await makeMedia({ kind: "image", prompt: "x" }, { ...deps, fetchImpl: streamedHuge })).error, /too large/, "the stream stops at 25 MB");
    nextBody = null;

    // An explicit provider endpoint must be listed in the router catalog under the capability.
    const before = calls.length;
    const unlisted = await makeMedia({ kind: "video", prompt: "x", endpoint: "scrapecreators.reddit.search.posts" }, deps);
    assert.deepEqual([unlisted.ok, unlisted.status], [false, 400]);
    const unknown = await makeMedia({ kind: "image", prompt: "x", endpoint: "fal.image.does-not-exist" }, deps);
    assert.deepEqual([unknown.ok, unknown.status], [false, 400]);
    assert.equal(calls.length, before, "no router call for an endpoint that the catalog does not list");
    assert.equal((await makeMedia({ kind: "image", prompt: "x", endpoint: "fal.image.nano-banana-pro" }, deps)).ok, true);

    const empty = await makeMedia({ kind: "image", prompt: "x" }, { ...deps, client: { call: async () => { throw new RouterError("usage wallet empty", "empty"); } } });
    assert.deepEqual([empty.ok, empty.status, empty.kind], [false, 402, "usage wallet empty"]);
    const off = await makeMedia({ kind: "image", prompt: "x" }, { ...deps, client: null, unavailable: "content router off" });
    assert.deepEqual([off.ok, off.status], [false, 503]);

    assert.equal(parseMediaRequest({ kind: "sound", prompt: "x" }), "kind must be image, video, or audio");
    assert.equal(parseMediaRequest({ kind: "image" }), "prompt is required");
    assert.deepEqual(parseMediaRequest({ kind: "video", prompt: " p ", endpoint: "auto" }), { kind: "video", prompt: "p", options: {} });

    // The route: a fake express router.
    const handlers = {};
    registerRouterMediaRoutes({ post: (p, h) => (handlers[p] = h) }, { projectRoot: repoRoot, allowRequest: () => true, media: (r) => makeMedia(r, deps) });
    const send = async (body) => {
      const res = { code: 200, json(v) { this.body = v; return this; }, status(c) { this.code = c; return this; } };
      await handlers["/api/router/media"]({ body }, res);
      return res;
    };
    const bad = await send({ kind: "image" });
    assert.deepEqual([bad.code, bad.body.ok], [400, false]);
    const good = await send({ kind: "image", prompt: "a red bicycle" });
    assert.deepEqual([good.code, good.body.ok, good.body.endpoint], [200, true, "fal.image.flux"]);
    console.log("ok media route: image and video through the content router, saved on the Desktop, safe download, listed endpoints only");
  } finally {
    fs.rmSync(desktop, { recursive: true, force: true });
  }
}

await testClientAuth();
await testClientFailures();
await testStore();
testRecipeReader();
await testLearning();
await testRecipeCheck();
await testEmptyReply();
await testNames();
testDefaultGoals();
await testCostLimits();
await testNoWait();
await testRemovedRouteIsReplaced();
await testQueryInput();
testStrictRecipes();
testEmptyListFields();
await testMedia();
resetEnv();
fs.rmSync(stateDir, { recursive: true, force: true });
console.log("content router: all tests passed");
