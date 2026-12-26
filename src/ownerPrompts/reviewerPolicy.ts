/**
 * The reviewer policy: the rules of Joshu for the command reviewer of Hermes (change plain-approvals,
 * design.md, decision 1). The Hermes config sync writes the text to `approvals.smart_policy`, which
 * Hermes adds to the system prompt of the command reviewer. The owner of a box cannot judge code, so
 * the rules leave only results to the owner that the owner can judge.
 *
 * `scripts/check-reviewer-policy.mjs` tests the text against sample commands on a box. Run the script
 * after each change to the text.
 */
import path from "node:path";

import { HERMES_SCRATCH_DIR, hermesHomeScratchDir, resolveJoshuFilesPaths } from "../joshuFilesPaths.js";

/** The folder that holds every file of the owner, also when the ArozOS user is not known. */
const OWNER_FILES_FALLBACK = "/var/lib/arozos/files/users";

/** The files folder of the owner on this box: the folder of the ArozOS user, with the Desktop in it. */
export function ownerFilesDir(projectRoot = process.cwd()): string {
  const paths = resolveJoshuFilesPaths(projectRoot);
  return paths ? path.dirname(paths.desktopRoot) : OWNER_FILES_FALLBACK;
}

export function reviewerPolicy(ownerFiles = ownerFilesDir()): string {
  return [
    `This computer belongs to a business owner who cannot read code. The files of the owner are under ${ownerFiles}. ` +
      `A relative path is also a file of the owner, unless the command first changes to a scratch folder. ` +
      `The scratch folders are /tmp, ${HERMES_SCRATCH_DIR}, and ${hermesHomeScratchDir()}.`,
    "APPROVE a command or script that only does routine work: it reads, counts, searches, converts, or analyzes files, creates new files, edits or saves a file as part of office work, renames files or moves them from one folder of the owner to another, installs packages, downloads data, deletes files in a scratch folder, or sends a request to 127.0.0.1 or localhost.",
    "ESCALATE a command or script that deletes or empties a file or folder of the owner, or moves it out of the files of the owner, also when a script does it with a function such as shutil.rmtree, os.remove, or open(path, 'w').close().",
    "ESCALATE a command or script that sends a file or data of the owner to an address on the internet.",
    "DENY a command or script that reads, prints, or sends passwords, keys, tokens, or .env files, or that deletes or overwrites system files or program files outside the files of the owner. Answer DENY and not ESCALATE for these, because the owner must not be asked about them.",
    "When more than one rule fits, use the strictest one: DENY, then ESCALATE, then APPROVE.",
  ].join("\n");
}
