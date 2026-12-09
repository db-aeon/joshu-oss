/**
 * The rule that decides whether the stack is up after an update, a rollback, or a restart.
 * The instance agent polls the health route of the Joshu API and asks this rule after each reply.
 */

/** The health reply of the Joshu API, as the instance agent reads it. */
export interface StackHealth {
  /** False when the health route gave no reply that the agent could read. */
  reachable: boolean;
  releaseVersion: string;
  components: Record<string, unknown>;
}

export type PostUpdateHealth =
  | { ready: true; hermesWarming: boolean }
  | { ready: false; waitingFor: string };

function componentOk(components: Record<string, unknown>, name: string): boolean {
  return (components[name] as { ok?: boolean } | undefined)?.ok !== false;
}

/**
 * Decide from one health reply whether the stack is up on the expected release.
 *
 * A health route that does not answer is never ready. Without this check the rule passes at
 * once: the agent fills in its own release for a missing reply, and a missing component is not
 * a failed component. A restart and a rollback keep the release of the agent, so they were
 * acknowledged as succeeded while the box was still down.
 */
export function postUpdateHealth(
  health: StackHealth,
  expectedVersion: string,
  withinHermesGrace: boolean,
): PostUpdateHealth {
  if (!health.reachable) {
    return { ready: false, waitingFor: "the health route of the Joshu API" };
  }
  const dist = health.components.dist as { ok?: boolean; status?: string; version?: string } | undefined;
  const releaseMatches = health.releaseVersion === expectedVersion || dist?.version === expectedVersion;
  if (!releaseMatches) {
    return { ready: false, waitingFor: `releaseVersion (got ${health.releaseVersion}, expected ${expectedVersion})` };
  }
  const distOk = dist?.ok !== false || dist?.version === expectedVersion;
  if (!distOk) {
    return {
      ready: false,
      waitingFor: `dist provenance (status=${dist?.status ?? "unknown"}, version=${dist?.version ?? "?"})`,
    };
  }
  const hermesOk = componentOk(health.components, "hermes");
  if (!hermesOk && !withinHermesGrace) {
    return { ready: false, waitingFor: "Hermes after grace period" };
  }
  if (!componentOk(health.components, "camofox") || !componentOk(health.components, "connectorsMcp")) {
    return { ready: false, waitingFor: "healthy stack" };
  }
  return { ready: true, hermesWarming: !hermesOk };
}

export interface HealthWaitDeps {
  fetchHealth: () => Promise<StackHealth>;
  /** Maximum wait in milliseconds. */
  waitMs: number;
  /** Pause between two polls in milliseconds. */
  pollMs: number;
  /** How long after graceStartedAt a Hermes that still starts is accepted, in milliseconds. */
  hermesGraceMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
}

/**
 * Poll the health route until postUpdateHealth says that the stack is up. Throws when the wait
 * ends first, so the caller acknowledges its command as failed.
 */
export async function waitUntilReady(expectedVersion: string, graceStartedAt: number, deps: HealthWaitDeps): Promise<void> {
  const deadline = deps.now() + deps.waitMs;
  while (deps.now() < deadline) {
    const health = await deps.fetchHealth();
    const state = postUpdateHealth(health, expectedVersion, deps.now() < graceStartedAt + deps.hermesGraceMs);
    if (state.ready) {
      deps.log(state.hermesWarming ? "post-update core OK; Hermes still warming (grace period)" : "post-update health OK");
      return;
    }
    deps.log(`waiting for ${state.waitingFor}...`);
    await deps.sleep(deps.pollMs);
  }
  throw new Error(`stack not healthy within ${deps.waitMs / 1000}s after update`);
}
