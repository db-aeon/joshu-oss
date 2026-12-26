/**
 * The social sources of Research reports and report updates (change content-router, design
 * decision D6). Each social source is a content goal that goes through the content router: the
 * default social goals of skill `joshu-content-router` (Reddit posts, YouTube videos, TikTok
 * videos, Instagram reels, X posts) and the extra goals of hints. This module names no provider
 * endpoint and no provider path. A failed goal gives its source the state "could not be reached"
 * and never fails the caller (spec `content-goals`).
 */

import { boxRouterClient, type RouterClient, type RouterUnavailable } from "../../contentRouter/client.js";
import {
  defaultSocialGoals,
  goalOfSource,
  resolveGoals,
  type ContentGoal,
  type GoalDeps,
  type GoalKind,
} from "../../contentRouter/goals.js";
import type { LearnLlm } from "../../contentRouter/learn.js";
import type { CollectedItem, SourceState } from "../types.js";

/** A post before it gets its identifier in a Research report or a report update. */
export type SocialPost = Omit<CollectedItem, "id" | "relevance" | "theme">;

/** A source id of a social source: a default goal id (`reddit`) or `goal:<kind>`. */
export type SocialSource = string;

/**
 * A goal of a report: a goal kind, the provider that a hint names, and its own query when it has
 * one (an extra goal of a hint). Without a query, the goal uses the query of the search.
 */
export type GoalRequest = GoalKind & { prefer?: string; query?: string };

export type SocialSearch = {
  /** A short keyword query, see `shortSocialQuery`. */
  query: string;
  /** Names that each default social goal searches too, each as an exact phrase. At most `MAX_SOCIAL_NAMES`. */
  names?: readonly string[];
  /** The first day of the period, `YYYY-MM-DD`. Posts before it are left out. */
  sinceDay: string;
  /** The number of days of the period. */
  days: number;
  deadline: number;
};

export type SocialDeps = {
  /** The content router client; null means the box has none. Default: the client of this box. */
  client?: RouterClient | null;
  unavailable?: RouterUnavailable;
  llm?: LearnLlm;
  hints?: readonly string[];
  /** HERMES_HOME of the box skill `joshu-content-cache`. Tests pass a temporary folder. */
  home?: string;
  projectRoot?: string;
  now?: () => Date;
};

/** The most words of a social query: a platform treats every word as required, so a longer query finds nothing. */
export const MAX_SOCIAL_WORDS = 4;
/** The most names of one Research report that the social sources search. Each one is one more router call for each default social goal. */
export const MAX_SOCIAL_NAMES = 3;

const words = (text: string) => text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));

/**
 * A social query of at most four words. When `query` is longer, the named terms go first, from the
 * last one in the query, until it is short enough ("insurance claims AI Clara Analytics Lawdify"
 * becomes "insurance claims AI"). Then the first four words stay.
 */
export function shortSocialQuery(query: string, namedTerms: readonly string[] = []): string {
  let left = words(query);
  const same = (a: string, b: string) => a.toLowerCase().replace(/[,;:.]+$/, "") === b.toLowerCase();
  const names = namedTerms
    .map((t) => words(t))
    .map((name) => ({ name, at: name.length ? left.findIndex((_, i) => name.every((w, n) => same(left[i + n] ?? "", w))) : -1 }))
    .filter((n) => n.at >= 0)
    .sort((a, b) => b.at - a.at);
  let end = left.length;
  for (const { name, at } of names) {
    if (left.length <= MAX_SOCIAL_WORDS) break;
    // Skip a name that overlaps the one that just went, and a name that is the whole query.
    if (at + name.length > end || name.length === left.length) continue;
    left = [...left.slice(0, at), ...left.slice(at + name.length)];
    end = at;
  }
  return left.slice(0, MAX_SOCIAL_WORDS).join(" ").replace(/[,;:.]+$/, "");
}

/** The default social goals of this box (skill `joshu-content-router`). */
export function socialGoalKinds(deps: SocialDeps = {}): GoalKind[] {
  return defaultSocialGoals(deps.projectRoot ?? process.cwd(), deps.home);
}

/** The ids of the default social goals, when the box can call the content router; else none. */
export function availableSocialSources(deps: SocialDeps = {}): SocialSource[] {
  const client = deps.client === undefined ? boxRouterClient(deps.projectRoot ?? process.cwd()).client : deps.client;
  return client ? socialGoalKinds(deps).map((g) => g.id) : [];
}

/** The goal requests of source ids: default goal ids and `goal:<kind>` ids; base sources are left out. */
export function goalsOfSources(ids: readonly string[], deps: SocialDeps = {}): GoalRequest[] {
  const defaults = socialGoalKinds(deps);
  const out: GoalRequest[] = [];
  for (const id of ids) {
    const goal = goalOfSource(id, defaults);
    if (goal && !out.some((g) => g.id === goal.id)) out.push(goal);
  }
  return out;
}

function goalDeps(deps: SocialDeps): GoalDeps {
  if (deps.client !== undefined) {
    return { client: deps.client, ...(deps.unavailable ? { unavailable: deps.unavailable } : {}), llm: deps.llm, hints: deps.hints, home: deps.home, now: deps.now };
  }
  const box = boxRouterClient(deps.projectRoot ?? process.cwd());
  return {
    client: box.client,
    ...(box.client ? {} : { unavailable: box.reason }),
    llm: deps.llm,
    hints: deps.hints,
    home: deps.home,
    now: deps.now,
  };
}

/**
 * Search the goals in parallel, each with the query of the search. A goal with no query of its own
 * also searches the names of the search, except a name that is the query. Posts keep the order of
 * the goals and of each reply. One source state for each goal.
 */
export async function searchSocial(
  goals: readonly GoalRequest[],
  search: SocialSearch,
  deps: SocialDeps = {},
): Promise<{ posts: SocialPost[]; sources: SourceState[] }> {
  const names = (search.names ?? []).filter((n) => n.toLowerCase() !== search.query.toLowerCase()).slice(0, MAX_SOCIAL_NAMES);
  const full: ContentGoal[] = goals.map((g) => (g.query ? { ...g, query: g.query } : { ...g, query: search.query, ...(names.length ? { names } : {}) }));
  const found = await resolveGoals(full, { sinceDay: search.sinceDay, deadline: search.deadline }, goalDeps(deps));
  const posts: SocialPost[] = found.items;
  return { posts, sources: found.sources };
}
