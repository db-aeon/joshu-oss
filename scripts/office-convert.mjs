#!/usr/bin/env node
/**
 * Office convert command (change office-editor, glossary: Office convert command). The image
 * installs it as /usr/local/bin/soffice. It is not LibreOffice: it takes the LibreOffice
 * arguments that the Hermes office skill uses,
 *
 *   soffice --headless [--calc] --convert-to <format>[:<filter>] [--outdir <folder>] <file>...
 *
 * and converts each file with the Conversion API of the office editor on 127.0.0.1:8793. The
 * office editor downloads the input from a one-file HTTP server on a random loopback port that
 * this command runs for the time of the call.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

export const INPUT_TYPES = ["docx", "xlsx", "pptx", "csv", "md"];
export const OUTPUT_TYPES = ["pdf", "docx", "xlsx", "pptx", "csv"];
/** LibreOffice flags that change nothing here. */
const IGNORED_FLAGS = new Set(["--headless", "--calc", "--writer", "--impress", "--invisible", "--norestore", "--nologo", "--nodefault", "--nolockcheck", "--nofirststartwizard"]);

export class UsageError extends Error {}

/** Parses the LibreOffice arguments. Throws UsageError for an argument it does not know. */
export function parseArgs(argv) {
  let format = null;
  let outdir = null;
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (IGNORED_FLAGS.has(arg) || arg.startsWith("-env:")) continue;
    if (arg === "--convert-to") {
      const value = argv[++i];
      if (!value) throw new UsageError("--convert-to needs a format");
      format = value.split(":")[0].trim().toLowerCase();
      continue;
    }
    if (arg === "--outdir") {
      outdir = argv[++i];
      if (!outdir) throw new UsageError("--outdir needs a folder");
      continue;
    }
    if (arg.startsWith("-")) throw new UsageError(`unknown argument ${arg}; this soffice is the office convert command of Joshu and only converts files`);
    files.push(arg);
  }
  if (!format) throw new UsageError("missing --convert-to <format>");
  if (!OUTPUT_TYPES.includes(format)) throw new UsageError(`format ${format} is not supported; use one of ${OUTPUT_TYPES.join(", ")}`);
  if (files.length === 0) throw new UsageError("missing the file to convert");
  for (const file of files) {
    const ext = path.extname(file).slice(1).toLowerCase();
    if (!INPUT_TYPES.includes(ext)) throw new UsageError(`${file}: only ${INPUT_TYPES.map((t) => `.${t}`).join(", ")} files can be converted`);
  }
  return { format, outdir, files };
}

/** The office editor secret: the environment, or else the instance config of the box. */
export function readSecret(env = process.env, instanceEnv = "/etc/joshu/instance.env") {
  const direct = (env.JOSHU_OFFICE_JWT_SECRET ?? "").trim();
  if (direct) return direct;
  try {
    const line = fs.readFileSync(instanceEnv, "utf8").split("\n").find((l) => l.startsWith("JOSHU_OFFICE_JWT_SECRET="));
    return line ? line.slice("JOSHU_OFFICE_JWT_SECRET=".length).trim().replace(/^["']|["']$/g, "") : "";
  } catch {
    return "";
  }
}

export function officeEditorOff(env = process.env, instanceEnv = "/etc/joshu/instance.env") {
  if ((env.JOSHU_OFFICE_EDITOR ?? "").trim() === "0") return true;
  try {
    return /^JOSHU_OFFICE_EDITOR=["']?0["']?\s*$/m.test(fs.readFileSync(instanceEnv, "utf8"));
  } catch {
    return false;
  }
}

/** Serves one file on a random loopback port until close() is called. */
function serveOnce(file) {
  const token = randomBytes(16).toString("hex");
  const name = encodeURIComponent(path.basename(file));
  const server = http.createServer((req, res) => {
    if (req.url !== `/${token}/${name}`) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}/${token}/${name}`, close: () => server.close() });
    });
  });
}

async function editorUp() {
  try {
    const res = await fetch("http://127.0.0.1:8793/healthcheck", { signal: AbortSignal.timeout(3000) });
    return res.ok && (await res.text()).trim() === "true";
  } catch {
    return false;
  }
}

async function convertOne(office, secret, file, format, outdir) {
  const abs = path.resolve(file);
  if (!fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) throw new Error(`${file}: no such file`);
  const target = path.join(path.resolve(outdir ?? process.cwd()), `${path.parse(abs).name}.${format}`);
  const served = await serveOnce(abs);
  try {
    const deps = { fetch, secret: new TextEncoder().encode(secret) };
    const resultUrl = await office.convertWithEditor(deps, {
      url: served.url,
      fileType: path.extname(abs).slice(1).toLowerCase(),
      outputType: format,
      title: path.basename(abs),
    });
    const res = await fetch(resultUrl, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`download of the result failed (HTTP ${res.status})`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    office.replaceFile(target, Buffer.from(await res.arrayBuffer()));
  } finally {
    served.close();
  }
  console.log(`convert ${abs} -> ${target} using the office editor`);
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`soffice: ${err.message}`);
    return 2;
  }
  if (officeEditorOff()) {
    console.error("soffice: the office editor is off on this box (JOSHU_OFFICE_EDITOR=0)");
    return 1;
  }
  const secret = readSecret();
  if (!secret || !(await editorUp())) {
    console.error("soffice: the office editor is down; check box health component office");
    return 1;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const office = await import(path.join(here, "..", "dist", "office", "officeEditor.js"));
  let failed = 0;
  for (const file of args.files) {
    try {
      await convertOne(office, secret, file, args.format, args.outdir);
    } catch (err) {
      failed += 1;
      console.error(`soffice: ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
