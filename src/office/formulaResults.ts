/**
 * The result of a suggested formula (change office-companion-edits, design decision 9). The
 * document builder of the office editor sets the new formula in a copy of the open file and reads
 * what the cell then shows. The open file does not change. The copy and the script are blobs of
 * the Joshu API on loopback for the time of the call.
 */

import { randomBytes } from "node:crypto";
import { SignJWT } from "jose";
import { localEditorUrl, OFFICE_EDITOR_LOCAL, type SaveDeps } from "./officeEditor.js";

export interface FormulaChange {
  id: string;
  sheet: string;
  /** Cells of the suggestion: address, content in the file now, suggested content. */
  cells: Array<{ at: string; old: string; new: string }>;
}

/** The card shows only the first cells of a block, so only these results are read. */
export const RESULT_CELLS = 5;

/** Bytes that the office editor may download once or more, on loopback, under a name that cannot be guessed. */
export class OfficeBlobs {
  private readonly blobs = new Map<string, Buffer>();

  get(id: string): Buffer | undefined {
    return this.blobs.get(id);
  }

  async use<T>(files: Record<string, Buffer>, run: (ids: Record<string, string>) => Promise<T>): Promise<T> {
    const ids = Object.fromEntries(Object.keys(files).map((name) => [name, `${randomBytes(16).toString("hex")}-${name}`]));
    for (const [name, bytes] of Object.entries(files)) this.blobs.set(ids[name]!, bytes);
    try {
      return await run(ids);
    } finally {
      for (const id of Object.values(ids)) this.blobs.delete(id);
    }
  }
}

/** JSON as a JavaScript literal. */
function literal(value: unknown): string {
  return JSON.stringify(value).replace(/[\u2028\u2029]/g, (c) => (c === "\u2028" ? "\\u2028" : "\\u2029"));
}

/** The script for the document builder. Each suggestion is calculated alone: its old content goes back before the next one. */
export function formulaScript(copyUrl: string, changes: FormulaChange[], resultSheet: string): string {
  return `builder.OpenFile(${literal(copyUrl)}, "");
var changes = ${literal(changes)};
var rows = [];
for (var i = 0; i < changes.length; i++) {
  var c = changes[i], texts = null;
  try {
    var sheet = Api.GetSheet(c.sheet);
    for (var j = 0; j < c.cells.length; j++) sheet.GetRange(c.cells[j].at).SetValue(c.cells[j]["new"]);
    texts = [];
    for (var k = 0; k < c.cells.length && k < ${RESULT_CELLS}; k++) texts.push(String(sheet.GetRange(c.cells[k].at).GetText()));
    for (var m = 0; m < c.cells.length; m++) sheet.GetRange(c.cells[m].at).SetValue(c.cells[m].old);
  } catch (e) { texts = null; }
  rows.push({ id: c.id, texts: texts });
}
Api.AddSheet(${literal(resultSheet)});
var out = Api.GetActiveSheet();
for (var r = 0; r < rows.length; r++) out.GetRange("A" + (r + 1)).SetValue("r" + JSON.stringify(rows[r]));
builder.SaveFile("csv", "out.csv");
builder.CloseFile();
`;
}

/** Reads the first column of the CSV that the script wrote. */
export function parseResults(csv: string): Record<string, string[]> {
  const results: Record<string, string[]> = {};
  for (const match of csv.replace(/^\uFEFF/, "").matchAll(/(?:^|\n)"((?:[^"]|"")*)"/g)) {
    const cell = match[1]!.replace(/""/g, '"');
    if (!cell.startsWith("r{")) continue;
    const row = JSON.parse(cell.slice(1)) as { id: string; texts: string[] | null };
    if (row.texts) results[row.id] = row.texts;
  }
  return results;
}

/** Calculates the results of the suggested formulas. Throws when the document builder does not answer. */
export async function formulaResults(
  deps: SaveDeps & { blobs: OfficeBlobs; blobBase: string },
  copy: Buffer,
  changes: FormulaChange[],
): Promise<Record<string, string[]>> {
  const copyName = "copy.xlsx";
  return deps.blobs.use({ [copyName]: copy }, async (copyIds) => {
    const script = formulaScript(`${deps.blobBase}/${copyIds[copyName]}`, changes, `r${randomBytes(6).toString("hex")}`);
    return deps.blobs.use({ "run.docbuilder": Buffer.from(script) }, async (ids) => {
      const body = { async: false, url: `${deps.blobBase}/${ids["run.docbuilder"]}`, key: randomBytes(12).toString("hex") };
      const token = await new SignJWT({ payload: body }).setProtectedHeader({ alg: "HS256" }).sign(deps.secret);
      const response = await deps.fetch(`${OFFICE_EDITOR_LOCAL}/docbuilder`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...body, token: await new SignJWT(body).setProtectedHeader({ alg: "HS256" }).sign(deps.secret) }),
        signal: AbortSignal.timeout(30_000),
      });
      const result = (await response.json().catch(() => ({}))) as { end?: boolean; error?: number; urls?: Record<string, string> };
      const raw = Object.values(result.urls ?? {})[0];
      const url = raw ? localEditorUrl(raw) : null;
      if (!response.ok || result.error || !result.end || !url) {
        throw new Error(`the document builder failed (HTTP ${response.status}, error ${result.error ?? "none"})`);
      }
      const csv = await deps.fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!csv.ok) throw new Error(`the result of the document builder is missing (HTTP ${csv.status})`);
      return parseResults(await csv.text());
    });
  });
}
