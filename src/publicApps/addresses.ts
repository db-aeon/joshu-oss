/**
 * Where the public app address of a public app comes from (change public-apps, design.md, D8; spec
 * public-app-addresses).
 *
 * - A box with a control plane asks the control plane for the hostname
 *   `<box slug>-<app name>.<domain suffix>`, with the token of the instance agent. The control plane
 *   answers after the hostname points at the box.
 * - A box that the owner runs takes `<app name>.<apps domain>` from `JOSHU_PUBLIC_APPS_DOMAIN`.
 * - A box with neither makes no public app.
 */
import { provisionEnvTrim } from "../provisionInstanceEnv.js";

/** The longest wait for the control plane (spec: "does not answer within 30 seconds"). */
export const CONTROL_PLANE_TIMEOUT_MS = 30_000;

export type AddressFailure = "name_refused" | "not_available" | "unreachable" | "no_address_source";

/**
 * Refusals of the control plane that another name does not solve: the box has no box tunnel, or
 * the box holds the largest number of public app addresses.
 */
const NOT_AVAILABLE_REASONS = new Set(["no_box_tunnel", "address_limit"]);

export type ClaimResult = { ok: true; hostname: string } | { ok: false; reason: AddressFailure; message: string };
export type ReleaseResult = { ok: true } | { ok: false; message: string };

export interface AddressSource {
  kind: "control_plane" | "apps_domain" | "none";
  /** Get the hostname of a new public app. Makes nothing on the box. */
  claim(name: string): Promise<ClaimResult>;
  /** Give up the hostname of a deleted public app. */
  release(name: string): Promise<ReleaseResult>;
}

export type AddressSourceDeps = {
  env?: (name: string) => string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

const NO_SOURCE_MESSAGE =
  "This box has no apps domain, so it cannot give a public app an address. The owner sets JOSHU_PUBLIC_APPS_DOMAIN and points a wildcard name at the box first. The steps are in the self-host guide (docs/self-host.md, section \"Public apps\").";

const HOSTNAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

function controlPlaneSource(base: string, bearer: string, deps: AddressSourceDeps): AddressSource {
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? CONTROL_PLANE_TIMEOUT_MS;
  const url = `${base}/api/instances/public-apps`;
  const call = async (method: "POST" | "DELETE", target: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> } | null> => {
    try {
      const res = await doFetch(target, {
        method,
        headers: { authorization: `Bearer ${bearer}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = (await res.json().catch(() => ({}))) as unknown;
      return { status: res.status, json: json && typeof json === "object" ? (json as Record<string, unknown>) : {} };
    } catch {
      return null;
    }
  };
  const later = "The address service did not answer, so the box made nothing. Try again in a few minutes.";
  return {
    kind: "control_plane",
    async claim(name) {
      const answer = await call("POST", url, { name });
      if (!answer || answer.status >= 500) return { ok: false, reason: "unreachable", message: later };
      const hostname = typeof answer.json.hostname === "string" ? answer.json.hostname.toLowerCase() : "";
      if (answer.status >= 200 && answer.status < 300 && HOSTNAME.test(hostname)) return { ok: true, hostname };
      if (answer.status === 409 && typeof answer.json.reason === "string" && NOT_AVAILABLE_REASONS.has(answer.json.reason)) {
        const text = typeof answer.json.error === "string" ? answer.json.error.slice(0, 300) : "";
        return { ok: false, reason: "not_available", message: text || "This box cannot get a public app address now." };
      }
      if (answer.status === 409 || answer.status === 400 || answer.status === 422) {
        const why = typeof answer.json.error === "string" && answer.json.error ? ` (${answer.json.error.slice(0, 200)})` : "";
        return { ok: false, reason: "name_refused", message: `The name "${name}" cannot be used for a public app address${why}. Choose another name.` };
      }
      return { ok: false, reason: "unreachable", message: later };
    },
    async release(name) {
      const answer = await call("DELETE", `${url}?name=${encodeURIComponent(name)}`);
      if (answer && ((answer.status >= 200 && answer.status < 300) || answer.status === 404)) return { ok: true };
      return { ok: false, message: answer ? `the control plane answered ${answer.status}` : "the control plane did not answer" };
    },
  };
}

/** The address source of this box, from its settings. */
export function addressSource(deps: AddressSourceDeps = {}): AddressSource {
  const env = deps.env ?? provisionEnvTrim;
  const base = env("CONTROL_PLANE_URL")?.replace(/\/+$/, "");
  const instanceId = env("JOSHU_INSTANCE_ID");
  const token = env("INSTANCE_AGENT_TOKEN");
  if (base && instanceId && token) return controlPlaneSource(base, `${instanceId}.${token}`, deps);

  const domain = (env("JOSHU_PUBLIC_APPS_DOMAIN") ?? "").toLowerCase().replace(/^\.+|\.+$/g, "");
  if (domain && HOSTNAME.test(domain)) {
    const desktopHostname = (env("CUSTOMER_DOMAIN") ?? "").toLowerCase();
    return {
      kind: "apps_domain",
      claim: async (name) => {
        const hostname = `${name}.${domain}`;
        // Caddy sends the desktop hostname to the desktop, so a public app can never have it.
        if (hostname === desktopHostname) {
          return { ok: false, reason: "name_refused", message: `The name "${name}" gives the address of the desktop of this box. Choose another name.` };
        }
        return { ok: true, hostname };
      },
      release: async () => ({ ok: true }),
    };
  }
  return {
    kind: "none",
    claim: async () => ({ ok: false, reason: "no_address_source", message: NO_SOURCE_MESSAGE }),
    release: async () => ({ ok: true }),
  };
}
