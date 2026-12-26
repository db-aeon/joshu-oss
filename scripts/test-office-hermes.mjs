#!/usr/bin/env node
/**
 * Hermes side of change office-companion-edits: config sync turns plugin joshu-office on only on a
 * box with the office editor, and the two tools of the plugin call the Joshu API.
 *
 * Usage: tsx scripts/test-office-hermes.mjs
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { buildAppAgentSystemMessages } from "../src/agUiAppContext.ts";
import { OFFICE_PLUGIN, syncOfficePlugin } from "../src/hermesApi.ts";

const root = path.resolve(import.meta.dirname, "..");
const run = promisify(execFile);

// Config: on with the office editor, gone without it.
{
  const config = { plugins: { enabled: ["joshu-desktop"] } };
  assert.equal(syncOfficePlugin(config, true), true);
  assert.equal(syncOfficePlugin(config, true), false, "a second sync changes nothing");
  assert.deepEqual(config.plugins.enabled, ["joshu-desktop", OFFICE_PLUGIN]);
  assert.equal(syncOfficePlugin(config, false), true);
  assert.ok(!config.plugins.enabled.includes(OFFICE_PLUGIN));
  console.log("ok Hermes config: joshu-office only with the office editor");
}

// The turn of the Office panel names the tools and the panel.
{
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "arozos/subservice/office-app/joshu.app.json"), "utf8"));
  const [message] = buildAppAgentSystemMessages(manifest, { mode: "embedded", gui: { panel: "abcd1234", file: "brief.docx" } });
  assert.match(message.content, /skill_view\('office-gui'\)/);
  assert.match(message.content, /office_suggest/);
  assert.match(message.content, /abcd1234/);
  assert.ok(fs.existsSync(path.join(root, "arozos/subservice/office-app/skills/office-gui/SKILL.md")));
}

// The plugin.
const seen = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const parsed = JSON.parse(body);
    seen.push({ url: req.url, body: parsed });
    res.writeHead(parsed.panel === "brokenpanel" ? 500 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, echo: parsed.tool }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
try {
  const { stdout } = await run("python3", ["-c", `
import importlib, json, sys
sys.path.insert(0, ${JSON.stringify(path.join(root, ".hermes/plugins"))})
sys.dont_write_bytecode = True
plugin = importlib.import_module("joshu-office")
tools = {}
class Ctx:
    def register_tool(self, name, toolset, schema, handler, emoji):
        assert toolset == "joshu-office" and schema["name"] == name
        assert schema["parameters"]["required"][0] == "panel"
        tools[name] = handler
plugin.register(Ctx())
print(json.dumps(sorted(tools)))
read, suggest = tools["office_read"], tools["office_suggest"]
print(read({"panel": "abcd1234", "range": "A1:B2", "sheet": "", "from": None}))
print(read({}))
print(read({"panel": "brokenpanel"}))
print(suggest({"panel": "abcd1234", "about_selection": True, "changes": [{"place": "2", "new": "a", "format": {"style": "Heading 2", "color": "c00000", "size": 14, "font": ""}, "reason": "r"}, {"place": "Budget!A1:A2", "new_rows": [["1"], ["2"]], "reason": "r"}]}))
print(suggest({"panel": "abcd1234", "changes": []}))
print(suggest({"panel": "abcd1234", "changes": [{"new": "x"}]}))
print(suggest({"panel": "abcd1234", "changes": [{"place": "2", "format": {"color": "red"}}]}))
print(suggest({"panel": "abcd1234", "changes": [{"place": "2", "format": {"shadow": True}}]}))
`], { env: { ...process.env, JOSHU_API_BASE_URL: `http://127.0.0.1:${server.address().port}/joshu` } });
  const [names, read, noPanel, broken, suggested, empty, noPlace, badColor, badField] = stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(names, ["office_read", "office_suggest"], "there is no tool that decides");
  assert.equal(read.echo, "read");
  assert.equal(suggested.echo, "suggest");
  assert.match(noPanel.error, /gui\.panel/);
  assert.match(broken.error, /500/);
  for (const bad of [empty, noPlace]) assert.equal(bad.ok, false);
  assert.match(badColor.error, /hex color/);
  assert.match(badField.error, /no field shadow/);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[0], { url: "/joshu/api/office/tool", body: { tool: "read", panel: "abcd1234", args: { range: "A1:B2" } } });
  assert.deepEqual(seen[2].body.args, {
    changes: [{ place: "2", reason: "r", format: { style: "Heading 2", color: "#C00000", size: 14 }, new: "a" }, { place: "Budget!A1:A2", reason: "r", new: [["1"], ["2"]] }],
    about_selection: true,
  });
  console.log("ok plugin joshu-office: two tools, and both call the Joshu API");
} finally {
  server.close();
}
