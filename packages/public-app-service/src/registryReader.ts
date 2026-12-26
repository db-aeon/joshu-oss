/**
 * Reads the public app registry, which only the Joshu API writes.
 *
 * `current` looks at the file at each call and parses it only after a change. So the gate knows a new
 * preview link at once: the owner clicks **Open preview**, and the browser brings the new link to the
 * gate a few milliseconds after the Joshu API wrote it.
 */
import { readFileSync, statSync } from "node:fs";
import { normalizeRegistry, type RegistryFile } from "./shared/registryModel.js";

export function registryReader(path: string, log: (line: string) => void): { current(): RegistryFile } {
  let registry: RegistryFile = normalizeRegistry(null);
  let known = "";
  return {
    current() {
      let stamp = "none";
      try {
        const stat = statSync(path);
        stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
      } catch {
        // No registry yet: the box has no public app.
      }
      if (stamp === known) return registry;
      known = stamp;
      try {
        registry = normalizeRegistry(stamp === "none" ? null : JSON.parse(readFileSync(path, "utf8")));
      } catch (error) {
        // The Joshu API writes the file with a rename, so a broken file is not a half write. Keep the last good registry.
        log(`cannot read the public app registry: ${(error as Error).message}`);
      }
      return registry;
    },
  };
}
