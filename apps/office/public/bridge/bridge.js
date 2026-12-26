/*
 * Office bridge of Joshu: a hidden plugin of the office editor (ONLYOFFICE Docs). The Office panel
 * is our page around the editor. It asks this bridge to read the open file, to show a suggestion,
 * and to apply the decision of the owner. README.md names the editor functions that this file uses.
 *
 * Each function that runs in the editor goes there as source text, together with `inEditor`. Such a
 * function sees only `Api` (the document), `A` (its arguments), and the helpers in `inEditor`.
 */
(function () {
  "use strict";
  const page = window.parent.parent;
  const origin = window.location.origin;

  // ---------- Helpers that run inside the editor ----------

  function inEditor() {
    // The same length for each character, so that a position in one text is a position in the other.
    const norm = (t) => String(t).replace(/[   ]/g, " ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

    /** The text parts of a paragraph in order: run, text, and whether a tracked change of `author` added or removed it. */
    const parts = (para, author) => {
      const out = [];
      const walk = (node, top) => {
        const count = node.GetElementsCount();
        for (let i = 0; i < count; i++) {
          const e = node.GetElement(i);
          if (!e || !e.GetClassType) continue;
          const type = e.GetClassType();
          if (type === "run") {
            const json = JSON.parse(e.ToJSON());
            const by = json.reviewInfo && json.reviewType && json.reviewType !== "common" ? json.reviewInfo.author : null;
            const texts = (json.content || []).map((c) => (typeof c === "string" ? c : c && c.type === "tab" ? "\t" : c && c.type === "break" ? "\n" : null));
            const text = texts.map((t) => t || "").join("");
            out.push({
              // `whole`: the run holds more than text, for example a picture, so it cannot be split.
              run: e, top, text, pr: json.rPr || {}, whole: texts.includes(null),
              ours: by && by === author ? json.reviewType : null,
              gone: by && by !== author && json.reviewType === "remove",
            });
          } else if (e.GetElementsCount && e.GetElement) walk(e, false);
        }
      };
      walk(para, true);
      return out;
    };
    /** The text without the open suggestions: our removed text is still there, our new text is not. */
    const baseParts = (list) => list.filter((s) => s.ours !== "add" && !s.gone && s.text);
    const baseText = (list) => baseParts(list).map((s) => s.text).join("");
    const plain = (para) => String(para.GetText()).replace(/\r\n?$|\n$/, "").replace(/\r\n?/g, "\n");

    /** Splits a change into the words that stay and the words that change, so that only whole changed words are marked. */
    const trim = (was, next) => {
      const words = (t) => t.split(/(\s+|[.,;:!?]+(?=\s|$))/).filter(Boolean);
      const a = words(was), b = words(next);
      const same = (x, y) => norm(x) === norm(y);
      let head = 0;
      while (head < a.length && head < b.length && same(a[head], b[head])) head++;
      let tail = 0;
      while (tail < a.length - head && tail < b.length - head && same(a[a.length - 1 - tail], b[b.length - 1 - tail])) tail++;
      return {
        before: a.slice(0, head).join("").length,
        cut: a.slice(head, a.length - tail).join(""),
        add: b.slice(head, b.length - tail).join(""),
      };
    };
    const countOf = (text, find) => {
      let n = 0;
      for (let i = text.indexOf(find); find && i >= 0; i = text.indexOf(find, i + 1)) n++;
      return n;
    };
    /** Why `old` cannot be changed in this text, or null. */
    const findError = (text, old) => {
      const n = countOf(norm(text), norm(old));
      if (n === 1) return null;
      return n === 0 ? "the old text was not found in this paragraph" : `the old text is ${n} times in this paragraph; give more of the sentence`;
    };
    /** Number of elements of a run before a character: a pair of code units (an emoji) is one element. */
    const unit = (text, at) => Array.from(text.slice(0, at)).length;
    /** Position of a run in its paragraph. */
    const position = (para, run) => {
      const at = run.GetPosInParent();
      for (let i = 0; i < para.GetElementsCount(); i++) {
        const e = para.GetElement(i);
        if (e && e.GetClassType && e.GetClassType() === "run" && e.GetPosInParent() === at) return i;
      }
      return -1;
    };

    // ---------- Runs and their format (Word and PowerPoint) ----------

    const FIXED = "a part of these words cannot be changed alone, for example a link or a picture";
    /** The text parts that the companion reads, without the open suggestions of `author`. */
    const base = (para, author) => baseParts(parts(para, author));
    const newRun = (text, pr) => {
      const run = Api.FromJSON(JSON.stringify({ bFromDocument: !!pr.bFromDocument, rPr: { ...pr, type: "textPr" }, content: [], footnotes: [], endnotes: [], reviewType: "common", type: "run" }));
      if (text) run.AddText(text);
      return run;
    };
    /** Splits the run at a character of the paragraph, so that a part can get another format. */
    const cutAt = (para, author, at) => {
      let pos = 0;
      for (const s of base(para, author)) {
        const end = pos + s.text.length;
        if (at > pos && at < end) {
          const i = s.top && !s.whole && !s.ours ? position(para, s.run) : -1;
          if (i < 0) throw new Error(FIXED);
          const [left, right] = [s.text.slice(0, at - pos), s.text.slice(at - pos)].map((t) => { const r = s.run.Copy(); r.ClearContent(); r.AddText(t); return r; });
          para.RemoveElement(i);
          para.AddElement(right, i);
          para.AddElement(left, i);
          return;
        }
        pos = end;
      }
    };
    /** The whole runs with the characters from..to. */
    const runsIn = (para, author, from, to) => {
      cutAt(para, author, from);
      cutAt(para, author, to);
      let pos = 0;
      return base(para, author).filter((s) => { const a = pos; pos += s.text.length; return a >= from && pos <= to; });
    };
    /** Puts text with its old format in place of the characters from..to. `runs`: the text and the format of each part. */
    const swap = (para, author, from, to, runs) => {
      const gone = to > from ? runsIn(para, author, from, to) : [];
      if (gone.some((s) => !s.top || s.ours)) throw new Error(FIXED);
      if (to === from) cutAt(para, author, from);
      let pos = 0, at = 0;
      for (const s of base(para, author)) {
        if (pos >= from) break;
        pos += s.text.length;
        const i = s.top ? position(para, s.run) : -1;
        if (i >= 0) at = i + 1;
      }
      if (gone.length) at = position(para, gone[0].run);
      for (const s of gone.slice().reverse()) para.RemoveElement(position(para, s.run));
      runs.forEach((r, k) => para.AddElement(newRun(r.t, r.p), at + k));
    };
    const slides = !!Api.GetPresentation;
    const hex = (c) => "#" + [c.r, c.g, c.b].map((n) => Number(n).toString(16).padStart(2, "0")).join("").toUpperCase();
    const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
    /** Where ONLYOFFICE keeps each format in the properties of a run. */
    const KEYS = { font: ["rFonts", "latin", "ea", "cs"], size: ["sz", "szCs"], bold: ["b", "bCs"], italic: ["i", "iCs"], underline: ["u"], color: ["color", "uniFill"], highlight: ["highlight"] };
    const only = (pr, format) => {
      const out = {};
      for (const k of Object.keys(format)) for (const key of KEYS[k] || []) if (pr[key] !== undefined) out[key] = pr[key];
      return out;
    };
    /** The format that a run has on its own. What its style or its slide layout gives is missing. */
    const formatOf = (s) => {
      const r = s.run, pr = s.pr, out = {};
      const color = pr.uniFill ? (((pr.uniFill.fill || {}).color || {}).color || {}).rgba : pr.color && !pr.color.auto ? pr.color : null;
      const font = r.GetFontFamily(), size = r.GetFontSize(), highlight = r.GetHighlight();
      if (font) out.font = font;
      if (size) out.size = size / 2;
      if (pr.b !== undefined) out.bold = !!pr.b;
      if (pr.i !== undefined) out.italic = !!pr.i;
      if (pr.u !== undefined) out.underline = pr.u === true || (typeof pr.u === "string" && pr.u !== "none");
      if (color) out.color = hex(color.red === undefined ? color : { r: color.red, g: color.green, b: color.blue });
      if (highlight && highlight !== "none") out.highlight = highlight;
      return out;
    };
    const setRun = (run, f) => {
      if (f.font !== undefined) run.SetFontFamily(f.font);
      if (f.size !== undefined) run.SetFontSize(Math.round(f.size * 2));
      if (f.bold !== undefined) run.SetBold(f.bold);
      if (f.italic !== undefined) run.SetItalic(f.italic);
      if (f.underline !== undefined) run.SetUnderline(f.underline);
      if (f.color !== undefined) slides ? run.SetFill(Api.CreateSolidFill(Api.CreateRGBColor(...rgb(f.color)))) : run.SetColor(Api.HexColor(f.color));
      if (f.highlight !== undefined) run.SetHighlight(f.highlight);
    };
    const ofText = (f) => Object.keys(KEYS).some((k) => f[k] !== undefined);
    /** Gives the characters from..to a format, and their paragraph a style and an alignment. Returns what Undo needs. */
    const setFormat = (para, author, from, to, f) => {
      const undo = { k: "format", from, to, format: f };
      if (f.style !== undefined) {
        const was = para.GetStyle();
        undo.style = was ? was.GetName() : null;
        para.SetStyle(Api.GetDocument().GetStyle(f.style));
      }
      if (f.align !== undefined) {
        const pr = JSON.parse(para.ToJSON()).pPr || {};
        undo.align = pr.jc || pr.algn ? para.GetJc() : null;
        para.SetJc(f.align === "justify" ? "both" : f.align);
      }
      if (ofText(f)) {
        const runs = runsIn(para, author, from, to);
        undo.runs = runs.map((s) => [s.text.length, only(s.pr, f)]);
        for (const s of runs) setRun(s.run, f);
      }
      return undo;
    };
    /** Does the place still have the format that the change gave it? */
    const hasFormat = (para, author, u) => {
      const f = u.format, style = para.GetStyle();
      if (f.style !== undefined && (!style || style.GetName() !== f.style)) return false;
      if (f.align !== undefined && para.GetJc() !== (f.align === "justify" ? "both" : f.align)) return false;
      if (!ofText(f)) return true;
      let pos = 0;
      return base(para, author).every((s) => {
        const a = pos;
        pos += s.text.length;
        if (pos <= u.from || a >= u.to) return true;
        const now = formatOf(s);
        return Object.keys(KEYS).every((k) => f[k] === undefined || (k === "highlight" && f[k] === "none" ? !now[k] : now[k] === f[k]));
      });
    };
    const undoFormat = (para, author, u) => {
      if (u.style !== undefined) para.SetStyle(u.style === null ? null : Api.GetDocument().GetStyle(u.style));
      if (u.align !== undefined) para.SetJc(u.align === null ? undefined : u.align);
      let at = u.from;
      for (const [length, was] of u.runs || []) {
        const runs = runsIn(para, author, at, at + length);
        at += length;
        for (const s of runs) {
          const i = s.top && !s.whole && !s.ours ? position(para, s.run) : -1;
          if (i < 0) throw new Error(FIXED);
          const pr = { ...s.pr };
          for (const key of Object.keys(only(pr, u.format))) delete pr[key];
          para.RemoveElement(i);
          para.AddElement(newRun(s.text, { ...pr, ...was }), i);
        }
      }
    };
    /**
     * Finds words again: `list` has the text of each paragraph, and `u` tells the paragraph (text and
     * position) and the place of the words in it. When another change touched the paragraph, the
     * words must be there once, with the same text next to them.
     */
    const unchanged = (text, u) => (u.para.length < 1000 ? text === u.para : text.slice(0, u.para.length) === u.para) && text.substr(u.from, u.words.length) === u.words;
    const spot = (list, u) => {
      const near = (hits) => hits.sort((a, b) => Math.abs(a.i - u.at) - Math.abs(b.i - u.at))[0];
      const size = u.para.length;
      const same = list.map((text, i) => ({ text, i, from: u.from })).filter((t) => unchanged(t.text, u));
      if (same.length) return near(same);
      for (const width of [40, 15, 5]) {
        const before = u.para.slice(Math.max(0, u.from - width), u.from), after = u.para.substr(u.from + u.words.length, width);
        if (!u.words.trim() && !(before && after)) continue;
        const key = before + u.words + after;
        // Words at the start or the end of their paragraph must still be there.
        const fits = (t) => countOf(t.text, key) === 1 && (before || t.from === 0) && (after || size >= 1000 || t.from + u.words.length === t.text.length);
        const hits = list.map((text, i) => ({ text, i, from: text.indexOf(key) + before.length })).filter(fits);
        if (hits.length) return near(hits);
      }
      return null;
    };
    /** `spot` for paragraphs. Looks at the old position first, because a long document has many paragraphs. */
    const locate = (paras, author, u) => {
      const text = (p) => baseText(parts(p, author));
      const here = paras[u.at] && text(paras[u.at]);
      if (here !== undefined && unchanged(here, u)) return { i: u.at, from: u.from };
      return spot(paras.map(text), u);
    };
    const GONE = "This place changed after that, so your version stays.";
    /**
     * Puts one change back. `paras`: the paragraphs of the file. `box`: adds and removes a paragraph,
     * because Word and PowerPoint do it in different ways. Returns why it did not, or null.
     */
    const undo = (paras, author, u, box) => {
      if (u.k === "paragraph") {
        const hit = locate(paras, author, { para: u.text, at: u.at, from: 0, words: u.text });
        if (!hit || baseText(parts(paras[hit.i], author)) !== u.text) return GONE;
        box.remove(hit.i);
        return null;
      }
      if (u.k === "whole") {
        if (!u.side) {
          // The paragraph was alone in its cell or text box, so an empty one is still there.
          if (!paras[u.at] || baseText(parts(paras[u.at], author))) return GONE;
          swap(paras[u.at], author, 0, 0, u.runs);
          return null;
        }
        const hit = locate(paras, author, { para: u.near, at: u.side === "after" ? u.at - 1 : u.at, from: 0, words: u.near });
        if (!hit) return GONE;
        box.add(hit.i, u.side, u);
        return null;
      }
      const hit = locate(paras, author, u);
      if (!hit) return GONE;
      const p = paras[hit.i], to = hit.from + u.words.length;
      if (u.k === "text") swap(p, author, hit.from, to, u.runs);
      else {
        const moved = { ...u, from: hit.from, to };
        if (!hasFormat(p, author, moved)) return GONE;
        undoFormat(p, author, moved);
      }
      return null;
    };
    /** A paragraph as it was before the change, without the marks of an open suggestion. */
    const keepPara = (p) => {
      const json = JSON.parse(p.ToJSON());
      const plainRuns = (node) => { for (const c of node.content || []) if (c && typeof c === "object") { if (c.reviewType) { c.reviewType = "common"; delete c.reviewInfo; } plainRuns(c); } };
      json.content = (json.content || []).filter((c) => c.reviewType !== "add");
      json.changes = [];
      plainRuns(json);
      return json;
    };
    return { keepPara, newRun, locate, undo, norm, parts, position, base, baseParts, baseText, plain, trim, countOf, findError, unit, runsIn, swap, formatOf, setRun, setFormat, hasFormat, undoFormat, ofText, spot };
  }

  // ---------- The format in words of the owner ----------

  const ALIGN = { left: "aligned left", center: "centered", right: "aligned right", justify: "justified", both: "justified" };
  const FORMAT_KEYS = { word: ["style", "font", "size", "bold", "italic", "underline", "color", "highlight", "align"], slide: ["font", "size", "bold", "italic", "underline", "color", "highlight", "align"], cell: ["font", "size", "bold", "italic", "underline", "color", "fill", "align", "number_format"] };
  /** "Heading 2, bold, text color #C00000" */
  const describe = (f) => {
    const yes = (k, word) => (f[k] === undefined ? "" : f[k] === null ? `partly ${word}` : f[k] ? word : `not ${word}`);
    const words = [
      f.style && (/^normal$/i.test(f.style) ? "normal text" : f.style), f.font, f.size && `${f.size} pt`, yes("bold", "bold"), yes("italic", "italic"), yes("underline", "underlined"),
      f.color && (f.color === "usual" ? "usual text color" : `text color ${f.color}`), f.highlight && (f.highlight === "none" ? "no highlight" : `${f.highlight} highlight`), f.fill && (f.fill === "none" ? "no cell color" : `cell color ${f.fill}`),
      f.align && ALIGN[f.align], f.shown !== undefined ? `shown as ${f.shown}` : f.number_format && `number format ${f.number_format}`,
    ].filter(Boolean).join(", ");
    return words.charAt(0).toUpperCase() + words.slice(1);
  };
  /** Why a format cannot be used in this kind of file, or null. */
  const formatError = (f) => {
    const allowed = FORMAT_KEYS[window.Asc.plugin.info.editorType];
    const bad = Object.keys(f).find((k) => !allowed.includes(k));
    return bad ? `"${bad}" is not possible in this kind of file; possible are ${allowed.join(", ")}` : null;
  };
  /** One format for several runs or cells: a value that differs is null for yes or no, and missing for the rest. */
  const common = (list, keys) => {
    const out = {};
    for (const k of keys) {
      const values = list.map((f) => f[k]);
      if (values.every((v) => v !== undefined && v === values[0])) out[k] = values[0];
      else if (/^(bold|italic|underline)$/.test(k) && values.includes(true)) out[k] = null;
    }
    return out;
  };

  /** The old and the new format for the card. `shown` has a cell in both number formats. */
  const cardLook = (was, f, sample) => {
    const shown = sample || [];
    const old = common(was, Object.keys(f));
    if (f.color && was.every((w) => !w.color)) old.color = "usual";
    return { old: describe({ ...old, shown: shown[0] }) || "Several formats", new: describe({ ...f, shown: shown[1] }) };
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const BUSY_WAIT_MS = 15_000;

  /**
   * Runs a function in the editor. `recalculate` is for a function that changes the file. While the
   * editor loads, saves, or makes a copy of the file, it does not run the function and answers
   * undefined, so the bridge tries again.
   */
  const command = async (args, fn, recalculate = false) => {
    // The editor drops an exception, so the wrapper gives it back as text.
    const source = `try { const A = Asc.scope.args; const H = (${inEditor})(); return { value: (${fn})(A, H) }; } catch (e) { return { failed: String((e && e.stack) || e) }; }`;
    for (const end = Date.now() + BUSY_WAIT_MS; ; await sleep(150)) {
      Asc.scope.args = args || {};
      const r = await new Promise((resolve) => window.Asc.plugin.callCommand(new Function(source), false, recalculate, resolve));
      if (r && r.failed) throw new Error(r.failed);
      if (r) return r.value;
      if (Date.now() > end) throw new Error("The office editor is busy. Try again.");
    }
  };
  const method = (name, args) => new Promise((resolve) => window.Asc.plugin.executeMethod(name, args || [], resolve));

  // ---------- Paragraph numbers ----------

  // The companion names a paragraph by the number that it read. The owner can add a paragraph in
  // the meantime, so a number always means the same paragraph, and not the same position.
  const idOf = new Map();
  const numberOf = new Map();
  const number = (id, position) => {
    if (numberOf.has(id)) return numberOf.get(id);
    let n = String(position);
    for (let i = 2; idOf.has(n); i++) n = `${position}-${i}`;
    idOf.set(n, id);
    numberOf.set(id, n);
    return n;
  };

  /** The editor gives each paragraph a new id at the next open, so an id counts only while this bridge runs. */
  const SESSION = Math.random().toString(36).slice(2);
  const live = (t) => {
    const [session, id] = String(t.id || "").split(":");
    return { ...t, id: session === SESSION ? id : undefined };
  };

  /** The first words of the selection, as the panel shows them above the text field. */
  const quote = (text) => {
    const words = text.replace(/\s+/g, " ").trim();
    return `"${words.length > 40 ? `${words.slice(0, 40).trimEnd()}...` : words}"`;
  };

  /** The own format of a paragraph and of words in it, for office_read: `centered; "$48,000" bold`. */
  const lookText = (align, runs) => {
    const text = (f) => describe(Object.fromEntries(Object.entries(f).filter(([, v]) => v))).replace(/^./, (c) => c.toLowerCase());
    const groups = [];
    for (const [t, f] of runs) {
      const key = JSON.stringify(f), last = groups[groups.length - 1];
      if (last && last.key === key) last.t += t;
      else groups.push({ key, f, t });
    }
    const words = groups.length === 1 ? [text(groups[0].f)] : groups.filter((g) => g.t.trim() && Object.values(g.f).some(Boolean)).slice(0, 6).map((g) => `${quote(g.t)} ${text(g.f)}`);
    return [align && align !== "left" ? ALIGN[align] : "", ...words].filter(Boolean).join("; ");
  };

  /** Finishes the answer for a change of the format: its words for the owner, and the open suggestions that it replaces. */
  const withFormat = ({ was, words, ...r }, open) => {
    const t = r.ok && r.suggestion.target;
    if (!t || !t.format) return r;
    const f = t.format, keys = Object.keys(f);
    const old = was ? common(was, keys) : {};
    if (was && keys.every((k) => old[k] === f[k])) return { id: r.id, ok: false, error: "this place already has this format" };
    const only = t.kind === "format";
    return {
      ...r,
      suggestion: { ...r.suggestion, place: only ? [r.suggestion.place, quote(words)].filter(Boolean).join(", ") : r.suggestion.place, format: was ? cardLook(was, f) : { old: "", new: describe(f) } },
      // An earlier open suggestion for the same format of the same words goes away.
      withdraws: only ? open.filter(({ target: o }) => o.kind === "format" && o.para === t.para && o.at === t.at && o.from < t.from + t.words.length && t.from < o.from + o.words.length && keys.some((k) => k in o.format)).map((s) => s.id) : r.withdraws,
    };
  };

  const MAX_READ = 20000;
  /** A suggestion keeps this much of the text of its paragraph, so that `restore` finds the paragraph. */
  const KEEP_PARA = 1000;
  const CARD_CELLS = 5;

  /** Cuts a list of lines at the read limit. Gives the lines and the position of the next one. */
  const cutLines = (lines) => {
    let size = 0;
    const end = lines.findIndex((l) => (size += l.text.length + 1) > MAX_READ);
    // A single line above the limit is cut, so that each call goes forward.
    const keep = end === -1 ? lines : end === 0 ? [{ ...lines[0], text: `${lines[0].text.slice(0, MAX_READ)}...` }] : lines.slice(0, end);
    const next = lines[keep.length];
    return { content: keep.map((l) => l.text).join("\n"), next: next ? next.at : undefined };
  };

  // ---------- Word ----------

  const word = {
    read: async ({ from, author, formats }) => {
      const list = await command({ author }, function (A, H) {
        const doc = Api.GetDocument();
        const marked = new Set();
        const report = doc.GetReviewReport();
        for (const who of Object.keys(report || {})) for (const c of [].concat(report[who])) if (c && c.ReviewedElement && c.ReviewedElement.GetInternalId) marked.add(c.ReviewedElement.GetInternalId());
        return doc.GetAllParagraphs().map((p) => {
          const id = p.GetInternalId();
          const style = p.GetStyle();
          return [id, marked.has(id) ? H.baseText(H.parts(p, A.author)) : H.plain(p), style ? style.GetName() : "", p.GetParentTableCell() ? 1 : 0];
        });
      });
      const lines = list
        .map(([id, text, style, table], i) => ({ at: number(id, i + 1), text: table ? text.trimEnd() : text, info: [/^(normal|no spacing|list paragraph)?$/i.test(style) ? "" : style, table ? "table" : ""].filter(Boolean).join(", ") }))
        .filter((l) => l.text.trim());
      if (lines.length === 0) {
        const place = number(list[list.length - 1][0], list.length);
        return { kind: "Word document", paragraphs: 0, content: "", note: `The file is blank. For a first draft, give each new paragraph the place ${place}, in the order of reading.` };
      }
      const start = from === undefined ? 0 : lines.findIndex((l) => l.at === String(from));
      if (start < 0) return { content: "", note: `there is no paragraph ${from}` };
      const looks = formats ? await word.looks(lines.slice(start).map((l) => idOf.get(l.at)), author) : new Map();
      const { content, next } = cutLines(lines.slice(start).map((l) => {
        const info = [l.info, looks.get(l.at)].filter(Boolean).join("; ");
        return { at: l.at, text: `[${l.at}]${info ? ` (${info})` : ""} ${l.text}` };
      }));
      return { kind: "Word document", format: "[paragraph] (style) text. A number that is missing is not an empty paragraph.", paragraphs: lines.length, content, next_from: next };
    },

    selection: async () => {
      const got = await command({}, function (A, H) {
        const range = Api.GetDocument().GetRangeBySelect();
        const text = range ? String(range.GetText() || "").replace(/\r\n?/g, "\n").replace(/\n$/, "") : "";
        if (!text.trim()) return null;
        const all = new Map(Api.GetDocument().GetAllParagraphs().map((p, i) => [p.GetInternalId(), i + 1]));
        return { text, paras: range.GetAllParagraphs().map((p) => p.GetInternalId()).filter((id) => all.has(id)).map((id) => [id, all.get(id)]) };
      });
      if (!got || got.paras.length === 0) return null;
      const places = got.paras.map(([id, i]) => number(id, i));
      return { text: got.text, places, label: places.length === 1 ? quote(got.text) : `${places.length} paragraphs` };
    },

    /** The format that paragraphs and words have on their own, by paragraph number. At most the first 400 paragraphs. */
    looks: async (ids, author) => {
      const got = await command({ ids: ids.slice(0, 400), author }, function (A, H) {
        const paras = new Map(Api.GetDocument().GetAllParagraphs().map((p) => [p.GetInternalId(), p]));
        return A.ids.filter((id) => paras.has(id)).map((id) => [id, paras.get(id).GetJc(), H.base(paras.get(id), A.author).map((s) => [s.text, H.formatOf(s)])]);
      });
      return new Map(got.map(([id, align, runs]) => [numberOf.get(id), lookText(align, runs)]));
    },

    /** Writes each change into the document as a tracked change of the companion, with a bookmark around it. */
    suggest: async ({ changes, selection, author, open = [] }) => {
      const ask = changes.map((c) => ({ ...c, para: idOf.get(String(c.place).replace(/[[\]]/g, "").trim()) }));
      const made = await command({ session: SESSION, ask, selection, author, keep: KEEP_PARA }, function (A, H) {
        const doc = Api.GetDocument();
        const paras = new Map(doc.GetAllParagraphs().map((p) => [p.GetInternalId(), p]));
        const order = [...paras.keys()];
        const selected = A.selection ? new Set(A.selection.ids) : null;
        const tracking = doc.IsTrackRevisions();
        const results = [];
        const bounds = (list, from, to) => {
          // First and last run with the characters from..to of the base text.
          let at = 0, first = null, last = null;
          for (const s of list) {
            const end = at + s.text.length;
            if (!first && from < end) first = { s, off: from - at };
            if (first && to <= end) { last = { s, off: to - at }; break; }
            at = end;
          }
          return first && last ? { first, last } : null;
        };
        const isNew = (q) => {
          const texts = H.parts(q, A.author).filter((s) => s.text);
          return texts.length > 0 && texts.every((s) => s.ours === "add");
        };
        const rangeOf = ({ first, last }) => {
          const U = H.unit;
          if (first.s === last.s) return first.s.run.GetRange(U(first.s.text, first.off), U(first.s.text, last.off));
          const a = first.s.run.GetRange(U(first.s.text, first.off), U(first.s.text, first.s.text.length));
          return a.ExpandTo(last.s.run.GetRange(0, U(last.s.text, last.off)));
        };
        doc.SetAssistantTrackRevisions(true, A.author);
        try {
          for (const c of A.ask) {
            const fail = (error) => results.push({ id: c.id, ok: false, error });
            const p = c.para && paras.get(c.para);
            if (!p) { fail("there is no paragraph with this number; call office_read again"); continue; }
            if (selected && !selected.has(c.para)) { fail("this paragraph is not in the selection of the owner"); continue; }
            const f = c.format;
            if (f && f.style && !doc.GetStyle(f.style)) { fail(`the file has no style "${f.style}"; use a style that office_read shows, or for example Heading 1, Heading 2, Title, or Normal`); continue; }
            const name = "JoshuChange_" + c.id;
            const list = H.parts(p, A.author);
            const base = H.baseParts(list);
            const text = H.baseText(list);
            const done = (kind, cut, add, old, next, more) => results.push({
              id: c.id, ok: true,
              suggestion: { place: "", old, new: next, reason: c.reason, target: { kind, cut, add, author: A.author, para: text.slice(0, A.keep), at: order.indexOf(c.para), ...more } },
            });

            if (f && (c.new === undefined || c.new === c.old)) {
              // Only the format: the document stays as it is until Approve.
              if (!text.trim()) { fail("this paragraph is empty"); continue; }
              const error = c.old && H.findError(text, c.old);
              if (error) { fail(error); continue; }
              const from = c.old ? H.norm(text).indexOf(H.norm(c.old)) : 0;
              const words = c.old ? text.substr(from, c.old.length) : text;
              if (selected && !H.norm(A.selection.text).includes(H.norm(words.trim()))) { fail("the place is larger than the selection of the owner; give the selected words as old"); continue; }
              let at = 0, taken = false;
              const runs = [];
              for (const s of list) {
                if (s.ours === "add") { taken = taken || (at > from && at < from + words.length); continue; }
                if (s.gone || !s.text) continue;
                if (at < from + words.length && at + s.text.length > from) { runs.push(s); taken = taken || !!s.ours; }
                at += s.text.length;
              }
              if (taken && H.ofText(f)) { fail("an open suggestion changes these words; suggest the new text and the format together in one change"); continue; }
              const style = p.GetStyle(), all = JSON.parse(doc.GetDefaultTextPr().ToJSON()), own = style && style.GetTextPr();
              const or = (a, b) => (a === null || a === undefined ? b : a);
              const usual = { bold: or(own && own.GetBold(), all.b), italic: or(own && own.GetItalic(), all.i), underline: or(own && own.GetUnderline(), all.u), size: or(own && own.GetFontSize(), all.sz) / 2, font: own ? or(own.GetFontFamily(), undefined) : undefined };
              results.push({
                id: c.id, ok: true, words,
                was: runs.map((s) => ({ ...usual, ...H.formatOf(s), style: style ? style.GetName() : "Normal", align: p.GetJc() === "both" ? "justify" : p.GetJc() })),
                suggestion: { place: "", old: "", new: "", reason: c.reason, target: { kind: "format", format: f, author: A.author, id: A.session + ":" + c.para, all: !c.old, para: text.slice(0, A.keep), at: order.indexOf(c.para), from, words } },
              });
              continue;
            }
            if (!c.old) {
              if (!c.new) { fail("give the old text, the new text, the format, or several of them"); continue; }
              if (selected) { fail("a new paragraph changes more than the selection"); continue; }
              const words = c.new.replace(/\s*\n\s*/g, " ");
              // The empty paragraph of a blank file stays below the draft, so that no empty line is on top.
              const above = !text.trim() && !isNew(p);
              let fresh, skipped = 0;
              if (above) {
                p.InsertParagraph(words, "before", true);
                fresh = p.GetPrevious();
              } else {
                // After the open new paragraphs at this place, so that several of them keep their order.
                let after = p;
                for (let next = after.GetNext(); next && next.GetClassType() === "paragraph" && isNew(next); next = after.GetNext()) { after = next; skipped++; }
                after.InsertParagraph(words, "after", true);
                fresh = after.GetNext();
              }
              if (f) {
                // Not a tracked change of its own: the format belongs to the new paragraph.
                doc.SetAssistantTrackRevisions(false, A.author);
                if (doc.IsTrackRevisions()) doc.SetTrackRevisions(false);
                if (f.style) fresh.SetStyle(doc.GetStyle(f.style));
                if (f.align) fresh.SetJc(f.align === "justify" ? "both" : f.align);
                for (const s of H.parts(fresh, A.author)) if (s.text) H.setRun(s.run, f);
                doc.SetAssistantTrackRevisions(true, A.author);
              }
              fresh.GetRange().AddBookmark(name);
              done("paragraph", "", c.new, "", c.new, { format: f, skipped, above });
              continue;
            }
            const error = H.findError(text, c.old);
            if (error) { fail(error); continue; }
            if (selected && !H.norm(A.selection.text).includes(H.norm(c.old))) { fail("the old text is not in the selection of the owner"); continue; }
            const start = H.norm(text).indexOf(H.norm(c.old));
            const old = text.slice(start, start + c.old.length);
            const t = H.trim(old, c.new || "");
            if (!t.cut && !t.add) { fail("the new text is the same as the old text"); continue; }
            const from = start + t.before;
            let where;
            if (t.cut) where = bounds(base, from, from + t.cut.length);
            else where = from > 0 ? bounds(base, from - 1, from) : bounds(base, 0, 1);
            if (!where) { fail("the place in the paragraph was not found"); continue; }
            const i = list.indexOf(where.first.s), j = list.indexOf(where.last.s);
            if (list.slice(i, j + 1).some((s) => s.ours)) { fail("another open suggestion is at this place"); continue; }

            const range = rangeOf(where);
            if (t.cut) {
              // The new text first: the range then covers the old and the new text, and so does the bookmark.
              if (t.add) range.AddText(t.add, "after");
              range.AddBookmark(name);
              // Find the old text again: the new text changed the runs.
              const now = H.parts(p, A.author);
              rangeOf(bounds(H.baseParts(now), from, from + t.cut.length)).Delete();
            } else {
              range.AddText(t.add, from > 0 ? "after" : "before");
              range.AddBookmark(name);
            }
            done(!c.new && H.norm(old) === H.norm(text.trim()) ? "whole" : "text", t.cut, t.add, old, c.new || "", { format: c.new ? f : undefined, before: t.before });
          }
        } finally {
          doc.SetAssistantTrackRevisions(false, A.author);
          if (doc.IsTrackRevisions() !== tracking) doc.SetTrackRevisions(tracking);
        }
        return results;
      }, true);
      return made.map((r) => withFormat(r, open));
    },

    /**
     * After an open: the suggestions of the box whose mark is not in the file, because the window
     * closed before the office editor got the change. Makes each one again in the paragraph that it
     * was in. When this paragraph has the new text already, the decision is in the file.
     */
    restore: async ({ list }) => {
      // A change of only the format has no mark in the document.
      const marked = list.filter((s) => s.target.kind !== "format");
      const found = await command({ list: marked.map((s) => ({ id: s.id, target: s.target, old: s.old, new: s.new })), keep: KEEP_PARA }, function (A, H) {
        const doc = Api.GetDocument();
        const lost = A.list.filter((s) => !doc.GetBookmarkRange("JoshuChange_" + s.id));
        if (!lost.length) return [];
        const texts = doc.GetAllParagraphs().map((p) => ({ id: p.GetInternalId(), text: H.baseText(H.parts(p, lost[0].target.author)) }));
        const near = (text, at) => texts
          .map((t, i) => ({ ...t, i }))
          .filter((t) => H.norm(t.text.slice(0, A.keep)) === H.norm(text.slice(0, A.keep)))
          .sort((x, y) => Math.abs(x.i - at) - Math.abs(y.i - at))[0];
        return lost.map((s) => {
          const { para, at, kind } = s.target;
          // In a blank file, the open new paragraphs count as empty too, and the own empty one is the last.
          const here = s.target.above ? texts.map((t, i) => ({ ...t, i })).filter((t) => !t.text.trim()).pop() : near(para, at);
          if (kind === "paragraph") {
            const next = s.target.above ? texts.slice(0, here ? here.i : undefined) : here ? texts.slice(here.i + 1, here.i + 2 + (s.target.skipped || 0)) : [];
            if (next.some((t) => H.norm(t.text) === H.norm(s.new))) return { id: s.id, state: "approved" };
            return here ? { id: s.id, para: here.id, at: here.i } : { id: s.id };
          }
          if (here) return { id: s.id, para: here.id, at: here.i };
          // Another approved suggestion can have changed the same paragraph, so look at the new words alone too.
          const same = texts[at] && H.norm(texts[at].text);
          const has = (t) => t && same && same.includes(H.norm(t));
          if (kind === "whole" || near(para.replace(s.old, () => s.new), at) || (has(s.new) && !has(s.old))) return { id: s.id, state: "approved" };
          return { id: s.id };
        });
      });
      const states = [];
      for (const f of found) {
        const s = list.find((x) => x.id === f.id);
        if (s.decision === "denied") { states.push({ id: f.id, state: "denied" }); continue; }
        if (f.state) { states.push(f); continue; }
        const [made] = f.para
          ? await word.suggest({ changes: [{ id: s.id, place: number(f.para, f.at + 1), old: s.old, new: s.new, reason: s.reason, format: s.target.format }], selection: null, author: s.target.author })
          : [{ ok: false }];
        if (!made.ok) states.push({ id: f.id, state: "refused", note: "The text is not in the file any more." });
      }
      return states;
    },

    show: ({ s }) =>
      command({ id: s.id, t: s.target }, function (A, H) {
        const r = Api.GetDocument().GetBookmarkRange("JoshuChange_" + A.id);
        if (r) { r.Select(); return true; }
        if (A.t.kind !== "format") return false;
        const paras = Api.GetDocument().GetAllParagraphs();
        const hit = H.locate(paras, A.t.author, A.t);
        if (!hit) return false;
        paras[hit.i].GetRange().Select();
        return true;
      }),

    /** Is the tracked change of each suggestion still open? The owner can also decide in the document itself. */
    status: ({ list }) =>
      command({ list: list.map((s) => ({ id: s.id, target: s.target })) }, function (A, H) {
        const doc = Api.GetDocument();
        return A.list.map(({ id, target }) => {
          if (target.kind === "format") return { id, state: "open" };
          const r = doc.GetBookmarkRange("JoshuChange_" + id);
          if (!r) return { id, state: "refused", missing: true, note: "The text is not in the file any more." };
          const paras = r.GetAllParagraphs();
          let open = false, text = "";
          for (const p of paras) {
            for (const s of H.parts(p, target.author)) {
              if (!s.text) continue;
              const inside = r.IntersectWith(s.run.GetRange(0, H.unit(s.text, s.text.length)));
              if (!inside) continue;
              if (s.ours) open = true;
              else text += s.text;
            }
          }
          if (open) return { id, state: "open" };
          // No tracked text is left: the text that stayed tells what the owner chose.
          const has = (t) => t && H.norm(text).includes(H.norm(t.trim()));
          if (target.add ? has(target.add) : !has(target.cut)) return { id, state: "approved" };
          if (target.cut ? has(target.cut) : true) return { id, state: "denied" };
          return { id, state: "refused", note: "The text is not in the file any more." };
        });
      }),

    /** Gives the words of a suggestion their new format. `t`: where the words are, as for H.locate. */
    setFormat: (t, author, format, again) =>
      command({ t: live(t), author, format, again: !!again }, function (A, H) {
        const doc = Api.GetDocument(), paras = doc.GetAllParagraphs(), t = A.t;
        // The whole paragraph: its text does not matter, so the owner may have changed it.
        const i = t.all && t.id ? paras.findIndex((p) => p.GetInternalId() === t.id) : -1;
        const hit = i >= 0 ? { i, from: 0, to: H.baseText(H.parts(paras[i], A.author)).length } : H.locate(paras, A.author, t);
        if (!hit) return { state: "refused", note: "The text changed after the suggestion." };
        const p = paras[hit.i], from = hit.from, to = hit.to === undefined ? from + t.words.length : hit.to;
        if (A.again && H.hasFormat(p, A.author, { format: A.format, from, to })) return { state: "approved" };
        const tracking = doc.IsTrackRevisions();
        if (tracking) doc.SetTrackRevisions(false);
        try {
          const text = H.baseText(H.parts(p, A.author));
          const undo = H.setFormat(p, A.author, from, to, A.format);
          return { state: "approved", undo: { ...undo, para: text.slice(0, 1000), at: hit.i, words: text.slice(from, to) } };
        } finally {
          if (tracking) doc.SetTrackRevisions(true);
        }
      }, true),

    undo: ({ s }) =>
      command({ list: s.undo, author: s.target.author }, function (A, H) {
        const doc = Api.GetDocument();
        const tracking = doc.IsTrackRevisions();
        if (tracking) doc.SetTrackRevisions(false);
        try {
          for (const u of A.list.slice().reverse()) {
            const paras = doc.GetAllParagraphs();
            const note = H.undo(paras, A.author, u, {
              remove: (i) => paras[i].Delete(),
              add: (i, side, w) => {
                paras[i].InsertParagraph(Api.FromJSON(JSON.stringify(w.json)), side, true);
                const back = side === "after" ? paras[i].GetNext() : paras[i].GetPrevious();
                if (w.style) back.SetStyle(doc.GetStyle(w.style));
              },
            });
            if (note) return note;
          }
        } finally {
          if (tracking) doc.SetTrackRevisions(true);
        }
        return null;
      }, true),

    decide: async ({ s, decision, again }) => {
      if (s.target.kind === "format") {
        if (decision === "denied") return { id: s.id, state: "denied" };
        const { undo, ...done } = await word.setFormat(s.target, s.target.author, s.target.format, again);
        return { id: s.id, ...done, undo: undo && [undo] };
      }
      const [before] = await word.status({ list: [s] });
      if (before.state !== "open") {
        // Decided in the document, or the window closed before the bridge cleaned up.
        if (!before.missing) await word.clean({ s, state: before.state });
        return before;
      }
      const { nested: left, undo } = await command({ id: s.id, target: s.target, approve: decision === "approved" }, function (A, H) {
        const doc = Api.GetDocument();
        const tracking = doc.IsTrackRevisions();
        // The change must not become a new tracked change of the owner.
        if (tracking) doc.SetTrackRevisions(false);
        let nested = 0, undo = null, usual = null;
        try {
          const r = doc.GetBookmarkRange("JoshuChange_" + A.id);
          const drop = A.approve ? "remove" : "add";
          for (const p of r.GetAllParagraphs()) {
            const list = H.parts(p, A.target.author);
            const inside = list.filter((s) => s.text && r.IntersectWith(s.run.GetRange(0, H.unit(s.text, s.text.length))));
            const added = inside.filter((s) => s.ours === "add");
            const first = list.indexOf(added[0]), last = list.indexOf(added[added.length - 1]);
            if (A.approve && !undo) {
              // What Undo needs: the old words with their format, and the place and the text of the new words.
              const marks = inside.filter((s) => s.ours).map((s) => list.indexOf(s));
              const part = list.slice(Math.min(...marks), Math.max(...marks) + 1);
              const after = (s) => (part.includes(s) ? s.ours !== "remove" && !s.gone : s.ours !== "add" && !s.gone);
              const text = (some) => some.filter(after).map((s) => s.text).join("");
              const at = doc.GetAllParagraphs().findIndex((q) => q.GetInternalId() === p.GetInternalId());
              if (A.target.kind === "paragraph") undo = { k: "paragraph", text: text(list), at };
              else if (A.target.kind === "whole") {
                // Its neighbor in the same cell or in the main text. GetPrevious also gives a paragraph of another cell.
                const cell = p.GetParentTableCell(), content = cell ? cell.GetContent() : doc;
                const all = Array.from({ length: content.GetElementsCount() }, (_, i) => content.GetElement(i)), is = (q) => q && q.GetClassType() === "paragraph";
                const i = all.findIndex((q) => is(q) && q.GetInternalId() === p.GetInternalId()), [prev, next] = i < 0 ? [] : [all[i - 1], all[i + 1]];
                const side = is(prev) ? "after" : is(next) ? "before" : null, near = side && (side === "after" ? prev : next);
                undo = { k: "whole", ...(side ? { json: H.keepPara(p) } : { runs: list.filter((s) => s.ours !== "add" && s.text).map((s) => ({ t: s.text, p: s.pr })) }), style: p.GetStyle() ? p.GetStyle().GetName() : null, at, side, near: near ? H.baseText(H.parts(near, A.target.author)).slice(0, 1000) : "" };
              } else undo = { k: "text", para: text(list).slice(0, 1000), at, from: text(list.slice(0, Math.min(...marks))).length, words: text(part), runs: part.filter((s) => s.ours === "remove" && s.text).map((s) => ({ t: s.text, p: s.pr })) };
            }
            // Old words with several formats: the editor gives the new words the format of the last ones. The most usual one fits better.
            const old = inside.filter((s) => s.ours === "remove" && s.text);
            if (A.approve && added.length && new Set(old.map((s) => JSON.stringify(s.pr))).size > 1) usual = old.reduce((a, s) => (s.text.length > a.text.length ? s : a)).pr;
            for (const s of inside) {
              const at = list.indexOf(s);
              // Words that the owner typed into the new text go away with it after Deny.
              const typed = !A.approve && !s.ours && !s.gone && at > first && at < last;
              if (!s.ours && !typed) continue;
              if (!s.top) { nested++; continue; }
              const pos = H.position(p, s.run);
              if (pos < 0) { nested++; continue; }
              if (typed || s.ours === drop) p.RemoveElement(pos);
              else {
                // A copy has no tracked mark. Accept of ONLYOFFICE leaves a half of the change when the owner typed inside.
                const copy = usual && s.text && !s.whole ? H.newRun(s.text, usual) : s.run.Copy();
                p.RemoveElement(pos);
                p.AddElement(copy, pos);
              }
            }
          }
        } finally {
          if (tracking) doc.SetTrackRevisions(true);
        }
        return { nested, undo };
      }, true);
      if (left > 0) {
        // Text inside a link or a field: only the editor itself can accept it.
        await word.show({ s });
        await method(decision === "approved" ? "AcceptReviewChanges" : "RejectReviewChanges", [false]);
      }
      const [after] = await word.status({ list: [s] });
      if (after.state === "open") return { id: s.id, state: "open", note: "The change could not be finished. Try again." };
      await word.clean({ s, state: decision });
      if (decision === "denied") return { id: s.id, state: decision };
      const steps = undo ? [undo] : [];
      if (undo && undo.k === "text" && s.target.format) {
        // The whole new text of the change, and not only the words that differ from the old text.
        const from = undo.from - (s.target.before || 0);
        const size = s.new.length + undo.words.length - s.target.add.length;
        const made = await word.setFormat({ ...undo, from, words: undo.para.substr(from, size) }, s.target.author, s.target.format);
        if (made.undo) steps.push(made.undo);
      }
      return { id: s.id, state: decision, undo: steps.length ? steps : undefined };
    },

    /** Removes what a decided suggestion leaves: the bookmark, empty tracked parts, and an empty paragraph. */
    clean: async ({ s, state }) => {
      if (s.target.kind === "format") return true;
      if (state === "approved" && s.target.kind === "paragraph") {
        // The mark of a new paragraph is a tracked change of its own. Only the editor itself can accept it.
        const there = await command({ id: s.id }, function (A) {
          const r = Api.GetDocument().GetBookmarkRange("JoshuChange_" + A.id);
          if (!r) return false;
          r.GetAllParagraphs()[0].Select();
          return true;
        });
        if (there) await method("AcceptReviewChanges", [false]);
      }
      return command({ id: s.id, target: s.target }, function (A, H) {
        const doc = Api.GetDocument();
        const r = doc.GetBookmarkRange("JoshuChange_" + A.id);
        const paras = r ? r.GetAllParagraphs() : [];
        doc.DeleteBookmark("JoshuChange_" + A.id);
        const tracking = doc.IsTrackRevisions();
        if (tracking) doc.SetTrackRevisions(false);
        try {
          for (const p of paras) {
            if (A.target.kind !== "text" && !H.plain(p).trim()) { p.Delete(); continue; }
            for (const x of H.parts(p, A.target.author).filter((x) => x.ours && !x.text && x.top).reverse()) {
              const at = H.position(p, x.run);
              if (at >= 0) p.RemoveElement(at);
            }
          }
        } finally {
          if (tracking) doc.SetTrackRevisions(true);
        }
      }, true);
    },
  };

  // ---------- Excel ----------

  const colNumber = (letters) => [...letters.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  const colLetters = (n) => (n > 0 ? colLetters(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26)) : "");
  const MAX_COL = 16384, MAX_ROW = 1048576;
  /** "B2:D4" or "B:B" as numbers, or null. */
  const parseRange = (a1) => {
    const m = /^\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/i.exec(a1.trim());
    if (m) {
      const c = [colNumber(m[1]), colNumber(m[3] || m[1])].sort((x, y) => x - y);
      const r = [Number(m[2]), Number(m[4] || m[2])].sort((x, y) => x - y);
      return { c1: c[0], c2: c[1], r1: r[0], r2: r[1] };
    }
    const cols = /^\$?([A-Z]{1,3}):\$?([A-Z]{1,3})$/i.exec(a1.trim());
    if (cols) return { c1: colNumber(cols[1]), c2: colNumber(cols[2]), r1: 1, r2: MAX_ROW };
    const rows = /^\$?(\d+):\$?(\d+)$/.exec(a1.trim());
    return rows ? { c1: 1, c2: MAX_COL, r1: Number(rows[1]), r2: Number(rows[2]) } : null;
  };
  const address = (c, r) => colLetters(c) + r;
  const rangeText = (b) => address(b.c1, b.r1) + (b.c1 === b.c2 && b.r1 === b.r2 ? "" : `:${address(b.c2, b.r2)}`);
  /** "Budget!B5" or "'My sheet'!B5" as sheet and range. */
  const parsePlace = (place) => {
    const m = /^(?:'((?:[^']|'')+)'|([^!]+))!(.+)$/.exec(String(place).trim());
    const box = m && parseRange(m[3]);
    return box ? { sheet: m[1] ? m[1].replace(/''/g, "'") : m[2], box } : null;
  };
  /** Moves the relative references of a formula, as Excel does when it fills a block. */
  const shiftFormula = (formula, down, right) =>
    formula.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'|(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\w(.!])/gi, (all, d1, col, d2, row, at) => {
      if (col === undefined || /[\w.]/.test(formula[at - 1] || "")) return all;
      const c = d1 ? colNumber(col) : colNumber(col) + right;
      const r = d2 ? Number(row) : Number(row) + down;
      return c < 1 || r < 1 || c > MAX_COL || r > MAX_ROW ? "#REF!" : `${d1}${colLetters(c)}${d2}${r}`;
    });
  const overlap = (a, b) => a.c1 <= b.c2 && b.c1 <= a.c2 && a.r1 <= b.r2 && b.r1 <= a.r2;
  const within = (a, b) => a.c1 >= b.c1 && a.c2 <= b.c2 && a.r1 >= b.r1 && a.r2 <= b.r2;
  const MAX_CELLS = 2000;

  /** The editor writes "50,000" as 50000 and "=sum(b2)" as "=SUM(B2)". */
  const sameContent = (a, b) => {
    const plain = (t) => (t.startsWith("=") ? t.replace(/\s/g, "").toUpperCase() : t.trim());
    if (plain(a) === plain(b)) return true;
    const number = (t) => (/\d/.test(t) && !t.startsWith("=") ? Number(t.replace(/[$,\s]/g, "")) : NaN);
    return number(a) === number(b);
  };

  /** Content (formula or value) and shown text of cells, in order. */
  const readCells = (sheet, cells) =>
    command({ sheet, cells }, function (A) {
      const s = Api.GetSheet(A.sheet);
      return s ? A.cells.map((at) => { const r = s.GetRange(at); return [String(r.GetFormula()), String(r.GetText())]; }) : null;
    });

  /** Old and new content as text for the card: one cell, or the first cells of a block. */
  const cellsText = (cells, key) => {
    if (cells.every((c) => c[key] === "")) return "";
    if (cells.length === 1) return cells[0][key];
    const shown = cells.slice(0, CARD_CELLS).map((c) => `${c.at}: ${c[key]}`);
    return shown.concat(cells.length > CARD_CELLS ? [`and ${cells.length - CARD_CELLS} more cells`] : []).join("\n");
  };

  /** Keeps a list of equal values short: [[3, a], [1, b]] for a, a, a, b. */
  const pack = (list) => {
    const out = [];
    for (const x of list) {
      const key = JSON.stringify(x), last = out[out.length - 1];
      if (last && JSON.stringify(last[1]) === key) last[0]++;
      else out.push([1, x]);
    }
    return out;
  };
  const unpack = (packed) => packed.flatMap(([n, x]) => Array(n).fill(x));

  /** The format of each cell. The editor has no documented way to read the alignment: see `alignsOf`. */
  const formatsOf = (sheet, cells, keys) =>
    command({ sheet, cells, keys }, function (A) {
      const s = Api.GetSheet(A.sheet);
      const hex = (c) => { const v = c && c.GetRGB ? c.GetRGB() : null; return v ? "#" + [v.r, v.g, v.b].map((n) => Number(n).toString(16).padStart(2, "0")).join("").toUpperCase() : undefined; };
      return A.cells.map((at) => {
        const r = s.GetRange(at), f = r.GetCharacters(1, 1).GetFont(), fill = r.GetFillColor();
        const all = {
          font: () => f.GetName(), size: () => f.GetSize(), bold: () => !!f.GetBold(), italic: () => !!f.GetItalic(),
          underline: () => !/none/i.test(String(f.GetUnderline() || "none")), color: () => hex(f.GetColor()), fill: () => (typeof fill === "string" ? "none" : hex(fill)), number_format: () => String(r.GetNumberFormat()),
        };
        return Object.fromEntries(A.keys.filter((k) => all[k]).map((k) => [k, all[k]()]));
      });
    });
  const HORIZONTAL = ["right", "left", "center", "justify"];
  /** The alignment of each cell on the sheet that is open, or null for the usual one. Moves the selection. */
  const alignsOf = (cells) => {
    const editor = window.parent.Asc && window.parent.Asc.editor;
    if (!editor || typeof editor.asc_findCell !== "function" || typeof editor.asc_getCellInfo !== "function") return null;
    return cells.map((at) => {
      editor.asc_findCell(at);
      const n = editor.asc_getCellInfo().asc_getXfs().asc_getHorAlign();
      return HORIZONTAL[n] || null;
    });
  };
  /** Sets the format of blocks of cells: [range, format]. */
  const setFormats = (sheet, blocks) =>
    command({ sheet, blocks }, function (A) {
      const s = Api.GetSheet(A.sheet);
      const rgb = (h) => Api.CreateColorFromRGB(...[1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
      for (const [at, f] of A.blocks) {
        const r = s.GetRange(at);
        if (f.font) r.SetFontName(f.font);
        if (f.size) r.SetFontSize(f.size);
        if (f.bold !== undefined) r.SetBold(f.bold);
        if (f.italic !== undefined) r.SetItalic(f.italic);
        if (f.underline !== undefined) r.SetUnderline(f.underline ? "single" : "none");
        if (f.color) r.SetFontColor(rgb(f.color));
        if (f.fill) r.SetFillColor(f.fill === "none" ? Api.CreateNoFill() : rgb(f.fill));
        if (f.number_format) r.SetNumberFormat(f.number_format);
        if (f.align) r.SetAlignHorizontal(f.align);
      }
    }, true);
  /** What the bridge wrote into a cell in this window, so that a second suggestion for the cell still finds its place. */
  const wrote = new Map();
  const SAMPLE = (A) => {
    // How the first number of the cells looks with the new number format.
    const s = Api.GetSheet(A.sheet);
    for (const at of A.cells.slice(0, 200)) {
      const r = s.GetRange(at), v = r.GetValue2();
      if (v !== "" && v !== null && Number.isFinite(Number(v))) return [String(r.GetText()), String(Api.Format(String(v), A.format))];
    }
    return null;
  };

  const cell = {
    read: async ({ sheet, range, formats }) => {
      const box = range ? parseRange(range) : null;
      if (range && !box) return { content: "", note: `${range} is not a range such as A1:F40` };
      const got = await command({ sheet }, function (A) {
        const active = Api.GetActiveSheet();
        const sheets = Api.GetSheets().map((s) => [s.GetName(), String(s.GetUsedRange().GetAddress(false, false)), s.GetVisible ? !!s.GetVisible() : true]);
        const s = A.sheet ? Api.GetSheet(A.sheet) : active;
        return { sheets, name: s ? s.GetName() : null };
      });
      const sheets = got.sheets.map(([name, used, visible]) => `${name} (${used.replace(/^.*!/, "").replace(/\$/g, "")}${visible ? "" : ", hidden"})`);
      if (!got.name) return { content: "", sheets, note: `there is no sheet ${sheet}` };
      const used = parseRange(got.sheets.find((s) => s[0] === got.name)[1].replace(/^.*!/, "")) || { c1: 1, c2: 1, r1: 1, r2: 1 };
      const want = box ? { c1: Math.max(box.c1, 1), c2: Math.min(box.c2, used.c2), r1: box.r1, r2: Math.min(box.r2, used.r2) } : used;
      const rowsAtOnce = Math.max(1, Math.floor(4000 / Math.max(1, want.c2 - want.c1 + 1)));
      const end = Math.min(want.r2, want.r1 + rowsAtOnce - 1);
      const rows = want.c2 < want.c1 || end < want.r1 ? [] : await command({ name: got.name, want, end, formats: !!formats }, function (A) {
        const s = Api.GetSheet(A.name);
        const out = [];
        for (let r = A.want.r1; r <= A.end; r++) {
          const row = [];
          for (let c = A.want.c1; c <= A.want.c2; c++) {
            const x = s.GetRangeByNumber(r - 1, c - 1);
            const f = String(x.GetFormula());
            if (f) row.push([c, f, String(x.GetText()), A.formats ? String(x.GetNumberFormat()) : ""]);
          }
          if (row.length) out.push([r, row]);
        }
        return out;
      });
      const looks = new Map();
      if (formats) {
        const at = rows.flatMap(([r, row]) => row.map(([c, , , number]) => [address(c, r), number]));
        const own = await formatsOf(got.name, at.map((x) => x[0]), ["font", "size", "bold", "italic", "underline", "color", "fill"]);
        // Only what differs from the most usual format of the cells.
        const usual = {};
        for (const k of Object.keys(own[0] || {})) {
          const count = new Map();
          for (const f of own) count.set(f[k], (count.get(f[k]) || 0) + 1);
          usual[k] = [...count].sort((a, b) => b[1] - a[1])[0][0];
        }
        own.forEach((f, i) => {
          const look = describe({ ...Object.fromEntries(Object.entries(f).filter(([k, v]) => v !== usual[k])), number_format: /^general$/i.test(at[i][1]) ? undefined : at[i][1] });
          if (look) looks.set(at[i][0], ` {${look.charAt(0).toLowerCase()}${look.slice(1)}}`);
        });
      }
      const lines = rows.map(([r, row]) => ({ at: r, text: row.map(([c, f, t]) => `${address(c, r)}: ${f}${t !== f ? ` [${t}]` : ""}${looks.get(address(c, r)) || ""}`).join(" | ") }));
      const { content, next } = cutLines(lines);
      const nextRow = next || (end < want.r2 ? end + 1 : 0);
      return {
        kind: "Excel workbook", format: formats ? "cell: content [shown text] {format that differs from the other cells}" : "cell: content [shown text]", sheets, sheet: got.name, content,
        next_range: nextRow ? rangeText({ ...want, r1: nextRow }) : undefined,
      };
    },

    selection: async () => {
      const got = await command({}, function () {
        const r = Api.GetSelection();
        return { sheet: Api.GetActiveSheet().GetName(), at: String(r.GetAddress(false, false)), count: r.GetCount ? r.GetCount() : 0 };
      });
      const at = got.at.replace(/^.*!/, "").replace(/\$/g, "");
      const box = parseRange(at);
      if (!box) return null;
      const read = await cell.read({ sheet: got.sheet, range: rangeText(box) });
      return { sheet: got.sheet, range: at, text: read.content, label: `${got.sheet}, ${at}` };
    },

    suggest: async ({ changes, selection, open }) => {
      const results = [];
      for (const c of changes) {
        const fail = (error) => results.push({ id: c.id, ok: false, error });
        const at = parsePlace(c.place);
        if (!at) { fail("the place must be a sheet and cells, for example Budget!B5 or Budget!E2:E40"); continue; }
        let { box } = at;
        const f = c.format, keep = f && (c.new === undefined || c.new === null);
        if (keep && (box.c2 - box.c1 + 1) * (box.r2 - box.r1 + 1) > MAX_CELLS) {
          // A whole column or row: only its part with content.
          const used = parseRange((await command({ sheet: at.sheet }, function (A) { const s = Api.GetSheet(A.sheet); return s ? String(s.GetUsedRange().GetAddress(false, false)) : ""; })).replace(/^.*!/, ""));
          if (used && overlap(used, box)) box = { c1: Math.max(box.c1, used.c1), c2: Math.min(box.c2, used.c2), r1: Math.max(box.r1, used.r1), r2: Math.min(box.r2, used.r2) };
        }
        const count = (box.c2 - box.c1 + 1) * (box.r2 - box.r1 + 1);
        if (count > MAX_CELLS) { fail(`at most ${MAX_CELLS} cells in one suggestion`); continue; }
        if (selection && !(selection.sheet === at.sheet && within(box, parseRange(selection.range)))) { fail("these cells are not in the selection of the owner"); continue; }
        if ((c.new === undefined || c.new === null) && !f) { fail("give the new content, the format, or both; an empty text clears the cell"); continue; }
        const list = [];
        for (let r = box.r1; r <= box.r2; r++) for (let k = box.c1; k <= box.c2; k++) list.push({ at: address(k, r), r: r - box.r1, c: k - box.c1 });
        const now = await readCells(at.sheet, list.map((x) => x.at));
        if (!now) { fail(`there is no sheet ${at.sheet}`); continue; }
        // `old` is a check that the companion knows the cell. The shown text is fine too.
        const says = String(c.old === undefined || c.old === null ? "" : c.old).trim();
        if (list.length === 1 && says && says !== now[0][0] && says !== now[0][1]) { fail(`the cell holds ${JSON.stringify(now[0][0])}, and not the old content that you gave`); continue; }
        const rows = Array.isArray(c.new) ? c.new.map((row) => (Array.isArray(row) ? row : [row])) : null;
        if (rows && (rows.length !== box.r2 - box.r1 + 1 || rows.some((row) => row.length !== box.c2 - box.c1 + 1))) { fail("the rows of the new content do not match the cells"); continue; }
        const cells = list.map((x, i) => {
          if (keep) return { at: x.at, old: now[i][0], shown: now[i][1], new: now[i][0] };
          const next = rows ? rows[x.r][x.c] : c.new;
          const value = String(next === null || next === undefined ? "" : next);
          return { at: x.at, old: now[i][0], shown: now[i][1], new: !rows && value.startsWith("=") ? shiftFormula(value, x.r, x.c) : value };
        });
        const same = cells.every((x) => sameContent(x.old, x.new));
        if (same && !f) { fail("the cells already have this content"); continue; }
        let look;
        if (f) {
          const keys = Object.keys(f);
          const was = await formatsOf(at.sheet, cells.map((x) => x.at), keys), old = common(was, keys);
          if (same && keys.every((k) => old[k] === f[k])) { fail("the cells already have this format"); continue; }
          const sample = same && f.number_format ? await command({ sheet: at.sheet, cells: cells.map((x) => x.at), format: f.number_format }, SAMPLE) : null;
          look = cardLook(was, f, sample);
        }
        const kind = same ? "format" : "cells";
        results.push({
          id: c.id, ok: true,
          // An earlier open suggestion for the same cells goes away.
          withdraws: open
            .filter(({ target: o }) => o.sheet === at.sheet && overlap(parseRange(o.range), box) && (kind === "format" ? o.kind === "format" && Object.keys(f).some((k) => k in o.format) : o.kind !== "format"))
            .map((s) => s.id),
          suggestion: {
            place: `${at.sheet}, ${rangeText(box)}`, old: same ? "" : cellsText(cells, "old"), new: same ? "" : cellsText(cells, "new"), format: look, reason: c.reason,
            target: { kind, format: f, sheet: at.sheet, range: rangeText(box), cells },
          },
        });
      }
      return results;
    },

    show: ({ s }) =>
      command({ t: { sheet: s.target.sheet, range: s.target.range } }, function (A) {
        const sheet = Api.GetSheet(A.t.sheet);
        if (!sheet) return false;
        sheet.SetActive();
        sheet.GetRange(A.t.range).Select();
        return true;
      }),

    status: async ({ list }) => list.map((s) => ({ id: s.id, state: "open" })),
    clean: async () => true,

    /** Ends the typing in a cell and keeps its text, as Enter does. False when the editor does not offer it. */
    closeCell: async () => {
      const editor = window.parent.Asc && window.parent.Asc.editor;
      if (!editor) return true;
      const busy = () => editor.isCellEdited === true;
      if (!busy()) return true;
      if (typeof editor.asc_closeCellEditor !== "function") return false;
      editor.asc_closeCellEditor();
      for (let i = 0; i < 20 && busy(); i++) await sleep(50);
      return !busy();
    },

    decide: async ({ s, decision }) => {
      if (decision === "denied") return { id: s.id, state: "denied" };
      if (!(await cell.closeCell())) return { id: s.id, state: "open", note: "Press Enter in the cell first, then approve." };
      const { sheet, cells, range, format } = s.target, only = s.target.kind === "format";
      const at = cells.map((c) => c.at);
      const now = await readCells(sheet, at);
      if (!now) return { id: s.id, state: "refused", note: `The sheet ${sheet} is not in the file any more.` };
      const done = cells.every((c, i) => sameContent(now[i][0], c.new));
      const moved = cells.findIndex((c, i) => now[i][0] !== c.old && wrote.get(`${sheet}!${c.at}`) !== now[i][0]);
      if (!done && moved >= 0) {
        return { id: s.id, state: "refused", note: `${cells[moved].at} changed after the suggestion. It now holds ${now[moved][1] === "" ? "nothing" : now[moved][1]}.` };
      }
      // What Undo needs. A new value can also change the number format of its cell.
      const keys = [...new Set(["number_format", ...Object.keys(format || {})])];
      const look = async () => {
        const list = await formatsOf(sheet, at, keys);
        if (!keys.includes("align")) return pack(list);
        await cell.show({ s });
        const aligns = alignsOf(at);
        return pack(aligns ? list.map((f, i) => ({ ...f, align: aligns[i] })) : list);
      };
      const was = await look();
      if (!done && !only) {
        const wrong = await command({ sheet, cells }, function (A) {
          const t = Api.GetSheet(A.sheet);
          const bad = A.cells.filter((c) => {
            const r = t.GetRange(c.at);
            r.SetValue(c.new);
            // The editor reads "50,000" as a number, so the content can differ from the text. It must not be the old one.
            return c.new !== c.old && String(r.GetFormula()) === c.old;
          });
          if (bad.length) for (const c of A.cells) t.GetRange(c.at).SetValue(c.old);
          return bad.length;
        }, true);
        if (wrong) return { id: s.id, state: "refused", note: "Excel did not take the new content." };
      }
      if (format) await setFormats(sheet, [[range, format]]);
      const has = await look();
      const after = await readCells(sheet, at);
      at.forEach((x, i) => wrote.set(`${sheet}!${x}`, after[i][0]));
      await cell.show({ s });
      // After a close right after the decision, the file can have the change already, and the old format is then unknown.
      if (only && JSON.stringify(was) === JSON.stringify(has)) return { id: s.id, state: "approved" };
      return { id: s.id, state: "approved", undo: [{ k: "cells", keys, was, has, old: only ? undefined : pack(done ? cells.map((c) => c.old) : now.map((x) => x[0])), content: pack(after.map((x) => x[0])) }] };
    },

    undo: async ({ s }) => {
      const gone = "This place changed after that, so your version stays.";
      if (!(await cell.closeCell())) return "Press Enter in the cell first, then click Undo.";
      const [u] = s.undo, { sheet, range, cells } = s.target;
      const at = cells.map((c) => c.at);
      const now = await readCells(sheet, at);
      if (!now || JSON.stringify(pack(now.map((x) => x[0]))) !== JSON.stringify(u.content)) return gone;
      const look = await formatsOf(sheet, at, u.keys);
      await cell.show({ s });
      const aligns = u.keys.includes("align") ? alignsOf(at) : null;
      if (JSON.stringify(pack(aligns ? look.map((f, i) => ({ ...f, align: aligns[i] })) : look)) !== JSON.stringify(u.has)) return gone;
      if (u.old) {
        const old = unpack(u.old);
        await command({ sheet, cells: at.map((x, i) => [x, old[i]]) }, function (A) {
          const t = Api.GetSheet(A.sheet);
          for (const [x, v] of A.cells) t.GetRange(x).SetValue(v);
        }, true);
        at.forEach((x, i) => wrote.set(`${sheet}!${x}`, old[i]));
      }
      const blocks = u.was.length === 1 ? [[range, u.was[0][1]]] : unpack(u.was).map((f, i) => [at[i], f]);
      await setFormats(sheet, blocks);
      if (aligns) {
        // The documented functions cannot bring back the usual alignment.
        await cell.show({ s });
        const editor = window.parent.Asc.editor;
        for (const [x, f] of blocks) if (f.align === null && editor.asc_setCellAlign) { editor.asc_findCell(x); editor.asc_setCellAlign(null); }
      }
      await cell.show({ s });
      return null;
    },
  };

  // ---------- PowerPoint ----------

  function onSlides() {
    /** The paragraphs of a slide in order: text boxes, titles, and table cells. */
    const slideParas = (slide) => {
      const out = [];
      const add = (content, name) => {
        for (let i = 0; content && i < content.GetElementsCount(); i++) {
          const p = content.GetElement(i);
          if (p && p.GetClassType && p.GetClassType() === "paragraph") out.push({ p, content, i, name });
        }
      };
      for (const d of slide.GetAllDrawings()) {
        const type = d.GetClassType();
        if (type === "table") {
          for (let r = 0; r < d.GetRowsCount(); r++) {
            const row = d.GetRow(r);
            for (let c = 0; c < row.GetCellsCount(); c++) add(row.GetCell(c).GetContent(), "table");
          }
        } else if (d.GetDocContent || d.GetContent) add((d.GetDocContent || d.GetContent).call(d), "");
      }
      return out;
    };
    /** All paragraphs of the presentation in order. */
    const allParas = () => {
      const pres = Api.GetPresentation(), out = [];
      for (let i = 0; i < pres.GetSlidesCount(); i++) slideParas(pres.GetSlideByIndex(i)).forEach((x, k) => out.push({ ...x, slide: i + 1, index: k }));
      return out;
    };
    /** The paragraph of a suggestion: at its old position, or the only one with its text in the presentation. */
    const findPara = (t, H) => {
      const pres = Api.GetPresentation();
      const same = (x) => H.plain(x.p) === t.text;
      const holds = (x) => (t.old ? H.countOf(H.norm(H.plain(x.p)), H.norm(t.old)) === 1 : same(x));
      // A new paragraph comes after its neighbor, also when the text of the neighbor is new.
      const known = t.id && allParas().find((x) => x.p.GetInternalId() === t.id);
      if (known && (t.kind === "paragraph" || t.kind === "format" || holds(known))) return { x: known, slide: known.slide };
      const slide = pres.GetSlideByIndex(t.slide - 1);
      const here = slide ? slideParas(slide) : [];
      if (here[t.index] && same(here[t.index])) return { x: here[t.index], slide: t.slide };
      const all = [];
      for (let i = 0; i < pres.GetSlidesCount(); i++) for (const x of slideParas(pres.GetSlideByIndex(i))) if (same(x)) all.push({ x, slide: i + 1 });
      if (all.length === 1) return all[0];
      // Another suggestion in the same paragraph was approved: the old words are still there once.
      return here[t.index] && holds(here[t.index]) ? { x: here[t.index], slide: t.slide } : null;
    };
    return { slideParas, allParas, findPara };
  }
  const slideCommand = (args, fn, recalculate) =>
    command(args, new Function("A", "H", `const S = (${onSlides})(); return (${fn})(A, H, S);`), recalculate);

  const slide = {
    read: async ({ from, formats }) => {
      const list = await slideCommand({ formats: !!formats }, function (A, H, S) {
        const pres = Api.GetPresentation();
        const out = [];
        for (let i = 0; i < pres.GetSlidesCount(); i++) out.push(S.slideParas(pres.GetSlideByIndex(i)).map((x) => [x.p.GetInternalId(), H.plain(x.p), x.name, A.formats ? [x.p.GetJc(), H.base(x.p, null).map((s) => [s.text, H.formatOf(s)])] : null]));
        return out;
      });
      const first = from === undefined ? 1 : Number.parseInt(String(from), 10);
      if (!(first >= 1 && first <= list.length)) return { content: "", slides: list.length, note: `there is no slide ${from}` };
      const lines = list.slice(first - 1).map((paras, k) => {
        const n = first + k;
        const texts = paras.map(([id, text, name, look], i) => ({ at: number(id, `${n}.${i + 1}`), text: text.trimEnd(), name: [name, look && lookText(...look)].filter(Boolean).join("; ") })).filter((p) => p.text.trim());
        return { at: n, text: [`Slide ${n}:`, ...texts.map((p) => `[${p.at}]${p.name ? ` (${p.name})` : ""} ${p.text}`)].join("\n") };
      });
      const { content, next } = cutLines(lines);
      return { kind: "PowerPoint presentation", format: "[paragraph] text", slides: list.length, content, next_from: next };
    },

    selection: async () => {
      const text = String((await method("GetSelectedText", [{ Numbering: false, Math: false, TableCellSeparator: "\n", ParaSeparator: "\n", TabSymbol: "\t" }])) || "").trim();
      const n = await command({}, function () { return Api.GetPresentation().GetCurSlideIndex() + 1; });
      return text ? { text, slide: n, label: `slide ${n}, ${quote(text)}` } : null;
    },

    suggest: async ({ changes, selection, open, made = [] }) => {
      const ask = changes.map((c) => ({ ...c, para: idOf.get(String(c.place).replace(/[[\]]/g, "").trim()) }));
      const results = await slideCommand({ session: SESSION, ask, selection }, function (A, H, S) {
        const pres = Api.GetPresentation();
        const all = new Map();
        for (let i = 0; i < pres.GetSlidesCount(); i++) S.slideParas(pres.GetSlideByIndex(i)).forEach((x, k) => all.set(x.p.GetInternalId(), { x, slide: i + 1, index: k }));
        const ids = [...all.keys()];
        return A.ask.map((c) => {
          const fail = (error) => ({ id: c.id, ok: false, error });
          const hit = c.para && all.get(c.para);
          if (!hit) return fail("there is no paragraph with this number; call office_read again");
          const text = H.plain(hit.x.p);
          const sel = A.selection;
          if (sel && sel.slide !== hit.slide) return fail("this slide is not in the selection of the owner");
          let kind = "text", old = "";
          const f = c.format;
          if (f && (c.new === undefined || c.new === c.old)) {
            const all = H.baseText(H.parts(hit.x.p, null));
            if (!all.trim()) return fail("this paragraph is empty");
            const error = c.old && H.findError(all, c.old);
            if (error) return fail(error);
            const from = c.old ? H.norm(all).indexOf(H.norm(c.old)) : 0;
            const words = c.old ? all.substr(from, c.old.length) : all;
            if (sel && !H.norm(sel.text).includes(H.norm(words.trim()))) return fail("the place is larger than the selection of the owner; give the selected words as old");
            let at = 0;
            const runs = H.base(hit.x.p, null).filter((s) => { const a = at; at += s.text.length; return a < from + words.length && at > from; });
            return {
              id: c.id, ok: true, words,
              was: runs.map((s) => ({ ...H.formatOf(s), align: hit.x.p.GetJc() === "both" ? "justify" : hit.x.p.GetJc() })),
              suggestion: { place: `Slide ${hit.slide}`, old: "", new: "", reason: c.reason, target: { kind: "format", format: f, slide: hit.slide, index: hit.index, text, id: A.session + ":" + c.para, all: !c.old, para: all, at: ids.indexOf(c.para), from, words } },
            };
          }
          if (!c.old) {
            if (!c.new) return fail("give the old text, the new text, or both");
            if (sel) return fail("a new paragraph changes more than the selection");
            kind = "paragraph";
          } else {
            const error = H.findError(text, c.old);
            if (error) return fail(error);
            if (sel && !H.norm(sel.text).includes(H.norm(c.old))) return fail("the old text is not in the selection of the owner");
            const start = H.norm(text).indexOf(H.norm(c.old));
            old = text.slice(start, start + c.old.length);
            if (H.norm(old) === H.norm(c.new || "")) return fail("the new text is the same as the old text");
            if (!c.new && H.norm(old.trim()) === H.norm(text.trim())) kind = "whole";
          }
          return {
            id: c.id, ok: true,
            suggestion: { place: `Slide ${hit.slide}`, old, new: c.new || "", reason: c.reason, target: { kind, format: c.new ? f : undefined, slide: hit.slide, index: hit.index, id: A.session + ":" + c.para, text, old, new: c.new || "" } },
          };
        });
      });
      // Several new paragraphs at one place: each one remembers the ones before it, so that Approve keeps the order.
      for (const r of results) {
        const t = r.ok && r.suggestion.target;
        if (!t || t.kind !== "paragraph") continue;
        t.before = [...open, ...made].map((s) => s.target).filter((o) => o.kind === "paragraph" && o.slide === t.slide && o.index === t.index && o.text === t.text).map((o) => o.new);
      }
      // An earlier open suggestion for the same words goes away.
      const span = (t) => { const i = t.text.indexOf(t.old); return [i, i + t.old.length]; };
      for (const r of results) {
        if (!r.ok || !r.suggestion.target.old) continue;
        const t = r.suggestion.target;
        r.withdraws = open.filter((s) => {
          const o = s.target;
          if (!o.old || o.slide !== t.slide || o.index !== t.index || o.text !== t.text) return false;
          const [a, b] = span(o), [c, d] = span(t);
          return a < d && c < b;
        }).map((s) => s.id);
      }
      return results.map((r) => withFormat(r, open));
    },

    show: ({ s }) =>
      slideCommand({ t: live(s.target) }, function (A, H, S) {
        const hit = S.findPara(A.t, H) || S.findPara({ ...A.t, text: A.t.after }, H);
        if (!hit) return 0;
        hit.x.p.Select();
        return hit.slide;
      }).then(async (n) => {
        if (!n) return false;
        await method("GoToSlide", [n]);
        return true;
      }),

    status: async ({ list }) => list.map((s) => ({ id: s.id, state: "open" })),
    clean: async () => true,

    /** `again`: the box has this decision from before, and the window closed before its answer. */
    decide: async ({ s, decision, again }) => {
      if (decision === "denied") return { id: s.id, state: "denied" };
      const result = await slideCommand({ t: live(s.target), again: !!again }, function (A, H, S) {
        const t = A.t;
        const places = S.allParas(), paras = places.map((x) => x.p);
        const orderOf = (p) => paras.findIndex((q) => q.GetInternalId() === p.GetInternalId());
        /** Gives words their format, and adds it to the steps that Undo needs. */
        const format = (p, at, from, to, steps) => {
          const undo = H.setFormat(p, null, from, to, t.format);
          const now = H.baseText(H.parts(p, null));
          steps.push({ ...undo, para: now, at, words: now.slice(from, to) });
          return steps;
        };
        if (t.kind === "format") {
          const i = t.all && t.id ? paras.findIndex((p) => p.GetInternalId() === t.id) : -1;
          const hit = i >= 0 ? { i, from: 0, to: H.baseText(H.parts(paras[i], null)).length } : H.locate(paras, null, t);
          if (!hit) return { state: "refused", note: "The text changed after the suggestion." };
          const p = paras[hit.i], to = hit.to === undefined ? hit.from + t.words.length : hit.to;
          if (A.again && H.hasFormat(p, null, { format: t.format, from: hit.from, to })) return { state: "approved", after: H.plain(p) };
          return { state: "approved", undo: format(p, hit.i, hit.from, to, []), after: H.plain(p) };
        }
        if (A.again) {
          // The change can be in the file already.
          const pres = Api.GetPresentation();
          const slide = pres.GetSlideByIndex(t.slide - 1);
          const paras = slide ? S.slideParas(slide) : [];
          const textAt = (i) => (paras[i] ? H.norm(H.plain(paras[i].p)) : null);
          const after = t.text.replace(t.old, () => t.new);
          if (t.kind === "paragraph" && [0, ...(t.before || [])].some((_, k) => textAt(t.index + 1 + k) === H.norm(t.new))) return { state: "approved", after };
          if (t.kind === "text" && textAt(t.index) === H.norm(after)) return { state: "approved", after };
          if (t.kind === "whole" && !S.findPara(t, H)) return { state: "approved" };
        }
        const hit = S.findPara(t, H);
        if (!hit) return { state: "refused", note: "The text changed after the suggestion." };
        const { p, content, i } = hit.x;
        if (t.kind === "paragraph") {
          // A copy keeps the bullet and the format. Its first run gets the new text.
          const fresh = p.Copy();
          let first = null;
          for (let k = fresh.GetElementsCount() - 1; k >= 0; k--) {
            const e = fresh.GetElement(k);
            if (e && e.GetClassType && e.GetClassType() === "run" && e.GetText()) { if (first) first.Delete ? first.ClearContent() : 0; first = e; }
            else if (e && e.GetClassType && e.GetClassType() !== "run") fresh.RemoveElement(k);
          }
          if (first) { first.ClearContent(); first.AddText(t.new); } else fresh.AddText(t.new);
          let to = i + 1;
          const before = (t.before || []).map((x) => H.norm(x));
          while (to < content.GetElementsCount() && before.includes(H.norm(H.plain(content.GetElement(to))))) to++;
          content.AddElement(to, fresh);
          const made = content.GetElement(to);
          if (made && t.format) H.setFormat(made, null, 0, t.new.length, t.format);
          return made && H.norm(H.plain(made)) === H.norm(t.new) ? { state: "approved", undo: [{ k: "paragraph", text: t.new, at: orderOf(p) + to - i }] } : { state: "open", note: "The new text is not on the slide. Try again." };
        }
        if (t.kind === "whole" && content.GetElementsCount() > 1) {
          const side = i > 0 ? "after" : "before", near = content.GetElement(i > 0 ? i - 1 : i + 1);
          const undo = [{ k: "whole", json: H.keepPara(p), at: orderOf(p), side, near: H.baseText(H.parts(near, null)) }];
          content.RemoveElement(i);
          return { state: "approved", undo };
        }
        // Write the new words into the run of the old words, so that they keep the format. The
        // functions SetText and Replace of ONLYOFFICE lose the format of the whole text box.
        const text = H.plain(p);
        const start = H.norm(text).indexOf(H.norm(t.old));
        const d = H.trim(text.slice(start, start + t.old.length), t.new);
        const from = start + d.before, to = from + d.cut.length;
        const want = text.slice(0, from) + d.add + text.slice(to);
        let at = 0, written = false;
        const list = H.parts(p, null).filter((x) => x.text);
        const runs = [];
        list.reduce((a, x) => {
          const t = x.text.slice(Math.max(0, from - a), Math.max(0, to - a));
          if (t) runs.push({ t, p: x.pr });
          return a + x.text.length;
        }, 0);
        for (let k = 0; k < list.length; k++) {
          const x = list[k];
          const a = at, b = at + x.text.length;
          at = b;
          const last = k === list.length - 1;
          const touches = d.cut ? a < to && b > from : !written && (from < b || last || (from === b && from > 0)) && from >= a;
          if (!touches) continue;
          const next = x.text.slice(0, Math.max(0, from - a)) + (written ? "" : d.add) + x.text.slice(Math.min(x.text.length, Math.max(0, to - a)));
          written = true;
          x.run.ClearContent();
          if (next) x.run.AddText(next);
        }
        const steps = [{ k: "text", para: want, at: orderOf(p), from, words: d.add, runs }];
        if (H.plain(p) === want && t.format) format(p, orderOf(p), start, start + t.new.length, steps);
        return H.plain(p) === want ? { state: "approved", after: want, undo: steps } : { state: "open", note: "The new text is not on the slide. Try again." };
      }, true);
      if (result.state === "approved" && s.target.kind !== "whole") {
        await slide.show({ s: { target: { ...s.target, id: undefined, old: "", text: s.target.kind === "paragraph" ? s.target.new : result.after } } });
      }
      return { id: s.id, state: result.state, note: result.note, undo: result.undo };
    },

    undo: ({ s }) =>
      slideCommand({ list: s.undo }, function (A, H, S) {
        for (const u of A.list.slice().reverse()) {
          const places = S.allParas();
          const note = H.undo(places.map((x) => x.p), null, u, {
            remove: (i) => places[i].content.RemoveElement(places[i].i),
            add: (i, side, w) => places[i].content.AddElement(places[i].i + (side === "after" ? 1 : 0), Api.FromJSON(JSON.stringify(w.json))),
          });
          if (note) return note;
        }
        return null;
      }, true),
  };

  // ---------- Messages of the Office panel ----------

  const editors = { word, cell, slide };
  const OPS = new Set(["save", "read", "selection", "suggest", "restore", "show", "status", "decide", "clean", "undo"]);

  /** Withdraws an open suggestion at the same place first: in a Word file, its tracked change must go before the new one comes. */
  async function suggest(args) {
    const editor = editors[window.Asc.plugin.info.editorType];
    const open = args.open || [];
    const selection = args.selection ? { ...args.selection, ids: (args.selection.places || []).map((n) => idOf.get(n)) } : null;
    const withdrawn = [];
    const all = [];
    for (const change of args.changes) {
      let c = { ...change };
      const wrong = c.format && formatError(c.format);
      if (wrong) { all.push({ id: c.id, ok: false, error: wrong }); continue; }
      const made = all.filter((r) => r.ok).map((r) => r.suggestion);
      const [result] = await editor.suggest({ changes: [c], selection, author: args.author, open: open.filter((s) => !withdrawn.includes(s.id)), made });
      let r = result;
      if (!r.ok && /another open suggestion|was not found/.test(r.error) && c.old) {
        // The companion can also mean the new words of an open suggestion: "make it October 15".
        const before = open.filter((s) => !withdrawn.includes(s.id) && s.state === "open");
        const same = before.filter((s) => s.new && s.new.includes(c.old) && s.old);
        if (/was not found/.test(r.error) && same.length === 1) c = { ...c, old: same[0].old, new: c.format && c.new === undefined ? same[0].new : same[0].new.replace(c.old, () => c.new || "") };
        const ids = window.Asc.plugin.info.editorType !== "word" ? [] : await wordOverlaps(before, c);
        for (const id of ids) {
          await word.decide({ s: before.find((s) => s.id === id), decision: "denied" });
          withdrawn.push(id);
        }
        if (ids.length || c.old !== change.old) {
          [r] = await editor.suggest({ changes: [c], selection, author: args.author, open: open.filter((s) => !withdrawn.includes(s.id)) });
        }
      }
      if (r.ok) for (const id of r.withdraws || []) if (!withdrawn.includes(id)) withdrawn.push(id);
      delete r.withdraws;
      all.push(r);
    }
    return { results: all, withdrawn };
  }

  /** The open suggestions of a Word paragraph whose old text overlaps the old text of the new change. */
  function wordOverlaps(open, c) {
    return command({ open: open.map((s) => ({ id: s.id, author: s.target.author })), c, para: idOf.get(String(c.place).replace(/[[\]]/g, "").trim()) }, function (A, H) {
      const doc = Api.GetDocument();
      const p = doc.GetAllParagraphs().find((x) => x.GetInternalId() === A.para);
      if (!p || !A.open.length) return [];
      const list = H.parts(p, A.open[0].author);
      const text = H.baseText(list);
      const start = H.norm(text).indexOf(H.norm(A.c.old));
      if (start < 0) return [];
      const end = start + A.c.old.length;
      const hits = [];
      for (const o of A.open) {
        const r = doc.GetBookmarkRange("JoshuChange_" + o.id);
        if (!r) continue;
        let at = 0;
        for (const s of list) {
          const base = s.ours !== "add" && !s.gone;
          const a = at, b = at + (base ? s.text.length : 0);
          if (s.ours && s.text && a <= end && b >= start && r.IntersectWith(s.run.GetRange(0, H.unit(s.text, s.text.length)))) { hits.push(o.id); break; }
          at = b;
        }
      }
      return hits;
    });
  }

  /** The same as a click on Save: the office editor hands the file to the box. */
  async function save() {
    const editor = window.parent.Asc && window.parent.Asc.editor;
    if (!editor || typeof editor.asc_Save !== "function") return true;
    if (typeof editor.asc_setIsForceSaveOnUserSave === "function") editor.asc_setIsForceSaveOnUserSave(true);
    // The editor drops a save while an earlier save runs, or while the owner types in a cell. The document
    // counts as modified then, and the answer false tells the panel to ask again.
    return editor.asc_Save(false) || !editor.isDocumentModified();
  }

  let queue = Promise.resolve();
  window.addEventListener("message", (e) => {
    if (e.origin !== origin || e.source !== page || !e.data || e.data.to !== "joshu-office-bridge") return;
    const { n, op, args } = e.data;
    // One operation at a time: two changes at once could meet in one paragraph.
    queue = queue.then(async () => {
      let result, error;
      try {
        const editor = editors[window.Asc.plugin.info.editorType];
        if (!editor || !OPS.has(op)) throw new Error("unknown operation");
        if (op === "suggest") result = await suggest(args || {});
        else if (op === "save") result = await save();
        else if (op === "undo") {
          const note = await editor.undo(args);
          result = { id: args.s.id, state: note ? "approved" : "undone", note: note || undefined };
        } else result = await editor[op](args || {});
      } catch (err) {
        error = String((err && err.message) || err);
      }
      page.postMessage({ to: "joshu-office-panel", n, result, error }, origin);
    });
  });

  window.Asc.plugin.init = () => page.postMessage({ to: "joshu-office-panel", ready: true, editor: window.Asc.plugin.info.editorType }, origin);
  window.Asc.plugin.button = () => {};
})();
