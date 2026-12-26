import { failureText, type Access, type AppRow } from "./appsView";

const API = "/joshu/api/public-apps-owner";

export type Answer = { app?: AppRow; passcode?: string };
export type AppList = { apps: AppRow[]; problem?: string };

/** One request of the owner. Throws an Error with a text for the owner. */
async function request<T>(path: string, method: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      cache: "no-store",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new Error("The box did not answer. Try again in a moment.");
  }
  const answer = (await res.json().catch(() => ({}))) as T;
  if (!res.ok) throw new Error(failureText(res.status, answer));
  return answer;
}

const at = (name: string, tail = "") => `/${encodeURIComponent(name)}${tail}`;

export const listApps = () => request<AppList>("", "GET");
export const rename = (name: string, title: string) => request<Answer>(at(name, "/title"), "POST", { title });
export const changeIcon = (name: string, icon: string) => request<Answer>(at(name, "/icon"), "POST", { icon });
export const putOnline = (name: string, access?: Access) => request<Answer>(at(name, "/online"), "POST", { access });
export const changeAccess = (name: string, access: Access) => request<Answer>(at(name, "/access"), "POST", { access });
/** With `passcode`, the one that the owner typed. Without it, the box makes one. */
export const newPasscode = (name: string, passcode?: string) => request<Answer>(at(name, "/new-passcode"), "POST", { passcode });
export const takeOffline = (name: string) => request<Answer>(at(name, "/offline"), "POST");
export const addToDesktop = (name: string) => request<Answer>(at(name, "/desktop"), "POST");
export const removeFromDesktop = (name: string) => request<Answer>(at(name, "/desktop"), "DELETE");
export const deleteApp = (name: string) => request<unknown>(at(name), "DELETE");
/** Opened as a link: the box makes a preview link and sends the browser there. */
export const previewUrl = (name: string) => `${API}${at(name, "/preview")}`;
