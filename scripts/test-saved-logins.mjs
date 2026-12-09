#!/usr/bin/env npx tsx
/**
 * Tests of the saved logins (change saved-logins, spec saved-logins).
 *
 * Part 1: the address rule and the reader of the Chrome passwords file.
 * Part 2: the vault helper scripts/hermes-vault-bridge.py against the vault of Hermes. It needs a
 *         Hermes checkout with the credential vault (HERMES_PYTHON or HERMES_AGENT_ROOT, as CI
 *         sets them). Without one, part 2 is skipped. With HERMES_PYTHON set, a Hermes without the
 *         vault functions fails the test, so a Hermes upgrade that changes them is seen in CI.
 * Part 3: the routes of the logins screen, with a vault in memory.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";

import express from "express";

const TEST_PASSWORD = "Test-pw-7f3k!one";
const TEST_PASSWORD_2 = "Test-pw-9q2m!two";

// ---------------------------------------------------------------------------------------------
// Find Hermes before the modules load: src/hermesVoiceRuntime.ts reads HERMES_BIN at import.
// ---------------------------------------------------------------------------------------------
const hermesRoot = process.env.HERMES_AGENT_ROOT || path.join(os.homedir(), ".hermes", "hermes-agent");
const realPython =
  process.env.HERMES_PYTHON ||
  [path.join(hermesRoot, "venv", "bin", "python"), path.join(hermesRoot, ".venv", "bin", "python")].find((candidate) =>
    existsSync(candidate),
  );
const scratch = mkdtempSync(path.join(os.tmpdir(), "joshu-saved-logins-"));
const hermesHome = path.join(scratch, "hermes-home");
const argvLog = path.join(scratch, "helper-argv.log");
let vaultInHermes = false;
if (realPython && existsSync(realPython)) {
  const probe = spawnSync(realPython, ["-c", "import agent.vault_store as v; v.VaultStore.add_item; v.VaultStore.list_items; v.VaultStore.remove_item; v.normalize_origin"], {
    cwd: hermesRoot,
    encoding: "utf8",
  });
  vaultInHermes = probe.status === 0;
  if (!vaultInHermes && process.env.HERMES_PYTHON) {
    console.error(probe.stderr);
    throw new Error("The pinned Hermes has no vault store with add_item, list_items, remove_item, and normalize_origin.");
  }
}
if (vaultInHermes) {
  // A stand-in for the Python of Hermes that writes its arguments to a file and then runs the
  // real Python. The test reads the file to check that no argument holds a password.
  const binDir = path.join(scratch, "hermes", "venv", "bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(hermesHome, { recursive: true });
  const wrapper = `#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(argvLog)}\ncd ${JSON.stringify(hermesRoot)} || exit 1\nexec ${JSON.stringify(realPython)} "$@"\n`;
  writeFileSync(path.join(binDir, "python3"), wrapper);
  chmodSync(path.join(binDir, "python3"), 0o755);
  process.env.HERMES_BIN = path.join(binDir, "hermes");
  process.env.HERMES_HOME = hermesHome;
}

const { listSavedLogins, saveLogins, removeSavedLogin, loginOriginFromAddress, websiteName } = await import(
  "../src/savedLogins.ts"
);
const { parseChromePasswordsFile, parseCsv, createImportStore, IMPORT_MAX_BYTES, IMPORT_TTL_MS, PasswordsFileError } =
  await import("../src/savedLoginsImport.ts");
const { registerSavedLoginsRoutes, ownerDesktopRequest } = await import("../src/savedLoginsRoutes.ts");

try {
  // -------------------------------------------------------------------------------------------
  // Part 1: the address rule and the passwords file.
  // -------------------------------------------------------------------------------------------
  // Scenario "Address typed without https".
  assert.equal(loginOriginFromAddress("www.example-shop.com"), "https://www.example-shop.com");
  assert.equal(loginOriginFromAddress("http://www.example-shop.com/login?next=1"), "https://www.example-shop.com");
  assert.equal(loginOriginFromAddress("HTTPS://Shop.Example.com:8443/a"), "https://shop.example.com:8443");
  assert.equal(loginOriginFromAddress("https://www.example-shop.com:443"), "https://www.example-shop.com");
  assert.equal(loginOriginFromAddress("http://example.com:8080/"), "https://example.com");
  // Not the address of a website.
  for (const bad of ["", "   ", "amazon", "android://abc@com.example.app/", "ftp://example.com", "two words.com", "user:pw@example.com"]) {
    assert.equal(loginOriginFromAddress(bad), "", `address ${JSON.stringify(bad)}`);
  }
  assert.equal(websiteName("https://www.example-shop.com:8443"), "www.example-shop.com:8443");

  assert.deepEqual(parseCsv('a,b\r\n"x, y","he said ""hi"""\n"line\nbreak",z\n'), [
    ["a", "b"],
    ["x, y", 'he said "hi"'],
    ["line\nbreak", "z"],
  ]);
  const smallFile = [
    "name,url,username,password,note",
    `Shop,https://www.example-shop.com/login,sam@example.com,"${TEST_PASSWORD}",my note`,
    `App,android://hash@com.example.app/,sam,${TEST_PASSWORD}`,
    "NoPassword,https://nopw.example.com/,sam,",
    `NoUser,https://nouser.example.com/,,${TEST_PASSWORD}`,
    `Plain,http://plain.example.com/a,sam,"pw,with ""quotes"""`,
  ].join("\n");
  const small = parseChromePasswordsFile(`﻿${smallFile}`);
  assert.deepEqual(small.rows, [
    { origin: "https://www.example-shop.com", username: "sam@example.com", password: TEST_PASSWORD },
    { origin: "https://plain.example.com", username: "sam", password: 'pw,with "quotes"' },
  ]);
  // Scenario "Row of a phone app": not listed, and in the count of skipped rows.
  assert.equal(small.skipped, 3);
  // Each other column is dropped, also the note.
  assert.ok(!JSON.stringify(small.rows).includes("my note"));
  assert.throws(() => parseChromePasswordsFile("title,link\nA,https://a.example.com\n"), PasswordsFileError);

  // The import store keeps one file for 10 minutes and gives its rows one time.
  {
    let clock = 1_000;
    const timers = [];
    const store = createImportStore({ now: () => clock, setTimer: (fn, ms) => timers.push({ fn, at: clock + ms }) });
    const token = store.put(small.rows);
    assert.equal(store.heldRows(), 2);
    assert.equal(store.take("wrong-token"), null);
    assert.equal(store.take(token).length, 2);
    assert.equal(store.take(token), null, "a token works one time");
    const second = store.put(small.rows);
    const third = store.put(small.rows);
    assert.equal(store.take(second), null, "a second file replaces the first");
    assert.equal(store.heldRows(), 2);
    clock += IMPORT_TTL_MS;
    assert.equal(store.heldRows(), 0, "no row after 10 minutes");
    assert.equal(store.take(third), null);
    // The timer also drops the rows when nothing asks.
    const fourth = store.put(small.rows);
    clock += IMPORT_TTL_MS;
    for (const timer of timers) if (timer.at <= clock) timer.fn();
    assert.equal(store.take(fourth), null);
    assert.equal(IMPORT_TTL_MS, 10 * 60 * 1000);
    assert.equal(IMPORT_MAX_BYTES, 5 * 1024 * 1024);
  }
  console.log("ok saved logins: address rule, passwords file, import store");

  // -------------------------------------------------------------------------------------------
  // Part 2: the helper against the vault of Hermes.
  // -------------------------------------------------------------------------------------------
  if (!vaultInHermes) {
    console.log("SKIP saved logins helper: no Hermes checkout with the credential vault");
  } else {
    assert.deepEqual(await listSavedLogins(), []);

    // Add, with an address that gets the scheme https.
    const origin = loginOriginFromAddress("www.example-shop.com");
    const [added] = await saveLogins([{ origin, username: "sam@example.com", password: TEST_PASSWORD }]);
    assert.equal(added.ok, true);
    assert.equal(added.replaced, false);
    assert.equal(added.login.website, "https://www.example-shop.com");
    assert.equal(added.login.username, "sam@example.com");
    assert.ok(!JSON.stringify(added).includes(TEST_PASSWORD));

    // List: the website and the username, and no password.
    let logins = await listSavedLogins();
    assert.deepEqual(logins, [{ id: added.login.id, website: "https://www.example-shop.com", username: "sam@example.com" }]);
    assert.deepEqual(Object.keys(logins[0]).sort(), ["id", "username", "website"]);

    // Replace for the same website and username: one login, with the new password.
    const [replaced] = await saveLogins([
      { origin: "https://www.example-shop.com:443/", username: "sam@example.com", password: TEST_PASSWORD_2 },
    ]);
    assert.equal(replaced.ok, true);
    assert.equal(replaced.replaced, true);
    logins = await listSavedLogins();
    assert.equal(logins.length, 1);
    assert.equal(logins[0].id, replaced.login.id);

    // What Hermes holds for the login: the new password, and no authenticator key.
    const inspect = spawnSync(
      realPython,
      [
        "-c",
        [
          "import hashlib, json, sys",
          "from agent.vault_store import get_vault_store",
          "store = get_vault_store()",
          "meta = store.get_meta(sys.argv[1])",
          "secret = store.resolve_secret(sys.argv[1])",
          "print(json.dumps({'keys': sorted(secret), 'sha': hashlib.sha256(secret['password'].encode()).hexdigest(), 'kind': meta.kind, 'type': meta.identifier_type, 'otp': meta.has_otp}))",
        ].join("\n"),
        replaced.login.id,
      ],
      { cwd: hermesRoot, env: { ...process.env, HERMES_HOME: hermesHome }, encoding: "utf8" },
    );
    assert.equal(inspect.status, 0, inspect.stderr);
    const held = JSON.parse(inspect.stdout.trim().split("\n").pop());
    const { createHash } = await import("node:crypto");
    assert.deepEqual(held.keys, ["password"]);
    assert.equal(held.sha, createHash("sha256").update(TEST_PASSWORD_2).digest("hex"));
    assert.equal(held.kind, "login");
    assert.equal(held.type, "email");
    assert.equal(held.otp, false);

    // A second username of the same website is a second login. A row without a password is refused alone.
    const results = await saveLogins([
      { origin, username: "second-user", password: TEST_PASSWORD },
      { origin, username: "no-password", password: "" },
    ]);
    assert.equal(results[0].ok, true);
    assert.equal(results[0].replaced, false);
    assert.equal(results[1].ok, false);
    assert.equal((await listSavedLogins()).length, 2);

    // Remove.
    assert.equal(await removeSavedLogin(results[0].login.id), true);
    assert.equal(await removeSavedLogin(results[0].login.id), false);
    assert.equal(await removeSavedLogin("vault_does_not_exist"), false);
    assert.equal((await listSavedLogins()).length, 1);

    // No argument of the helper process holds a password, and the vault file has no plain password.
    const argv = readFileSync(argvLog, "utf8");
    assert.ok(argv.includes("hermes-vault-bridge.py"), "the helper ran through the stand-in Python");
    assert.ok(!argv.includes(TEST_PASSWORD) && !argv.includes(TEST_PASSWORD_2), "a helper argument holds a password");
    assert.ok(!argv.includes("sam@example.com"), "a helper argument holds the login");
    for (const name of readdirSync(path.join(hermesHome, "vault"))) {
      const bytes = readFileSync(path.join(hermesHome, "vault", name), "latin1");
      assert.ok(!bytes.includes(TEST_PASSWORD) && !bytes.includes(TEST_PASSWORD_2), `${name} holds a plain password`);
    }
    console.log("ok saved logins: helper against the vault of Hermes (add, list, replace, remove)");
  }

  // -------------------------------------------------------------------------------------------
  // Part 3: the routes of the logins screen.
  // -------------------------------------------------------------------------------------------
  /** A vault in memory with the rules of the helper. It keeps passwords so the test can check a replace. */
  function memoryVault() {
    const items = [];
    let next = 1;
    return {
      items,
      list: async () => items.map(({ id, website, username }) => ({ id, website, username })),
      save: async (logins) =>
        logins.map((login) => {
          if (!login.origin || !login.username || !login.password) return { ok: false, error: "invalid" };
          const at = items.findIndex((item) => item.website === login.origin && item.username === login.username);
          const item = { id: `vault_${next++}`, website: login.origin, username: login.username, password: login.password };
          if (at >= 0) items.splice(at, 1);
          items.push(item);
          return { ok: true, login: { id: item.id, website: item.website, username: item.username }, replaced: at >= 0 };
        }),
      remove: async (id) => {
        const at = items.findIndex((item) => item.id === id);
        if (at < 0) return false;
        items.splice(at, 1);
        return true;
      },
    };
  }

  async function withServer(deps, run) {
    const app = express();
    const router = express.Router();
    router.use(express.json({ limit: "12mb" }));
    registerSavedLoginsRoutes(router, deps);
    app.use(router);
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, route, body, headers = {}) => {
      const isText = typeof body === "string";
      const response = await fetch(`${base}${route}`, {
        method,
        headers: { ...(body === undefined ? {} : { "Content-Type": isText ? "text/csv" : "application/json" }), ...headers },
        body: body === undefined ? undefined : isText ? body : JSON.stringify(body),
      });
      const text = await response.text();
      let json = {};
      try {
        json = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      return { status: response.status, json, text };
    };
    try {
      await run(call);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  // Requirement "Only the owner changes the saved logins", scenario "Request without an owner
  // session". The routes run with their own owner check here: a call from the box itself, on
  // localhost, is refused, and nothing changes.
  {
    assert.equal(
      await ownerDesktopRequest({ headers: { host: "127.0.0.1:8788" }, socket: { remoteAddress: "127.0.0.1" }, ip: "127.0.0.1" }),
      false,
      "a direct call on localhost is not the owner",
    );
    assert.equal(
      await ownerDesktopRequest({
        headers: { host: "box.example.com", "x-forwarded-for": "203.0.113.5", "sec-fetch-site": "same-origin" },
        socket: { remoteAddress: "127.0.0.1" },
        ip: "127.0.0.1",
      }),
      false,
      "a request without a desktop session is not the owner",
    );
    const vault = memoryVault();
    await vault.save([{ origin: "https://www.example-shop.com", username: "sam", password: TEST_PASSWORD }]);
    const imports = createImportStore();
    await withServer({ list: vault.list, save: vault.save, remove: vault.remove, imports }, async (call) => {
      for (const [method, route, body] of [
        ["GET", "/api/logins"],
        ["POST", "/api/logins", { address: "evil.example.com", username: "x", password: "y" }],
        ["DELETE", `/api/logins/${vault.items[0].id}`],
        ["POST", "/api/logins/import/upload", `url,username,password\nhttps://a.example.com,sam,${TEST_PASSWORD}\n`],
        ["POST", "/api/logins/import", { token: "x", indexes: [0] }],
        ["POST", "/api/logins/import/cancel", { token: "x" }],
      ]) {
        // Scenario "Request without an owner session": refused, and nothing changes.
        const answer = await call(method, route, body);
        assert.equal(answer.status, 401, `${method} ${route}`);
        assert.equal(answer.json.error, "owner_session_required");
      }
    });
    assert.equal(vault.items.length, 1, "a refused request changes nothing");
    assert.equal(imports.heldRows(), 0, "a refused upload is not kept");
  }

  // The routes with the desktop session of the owner.
  {
    const vault = memoryVault();
    let clock = 5_000;
    const imports = createImportStore({ now: () => clock, setTimer: () => undefined });
    const deps = { ownerRequest: async () => true, list: vault.list, save: vault.save, remove: vault.remove, imports };
    const answers = [];
    await withServer(deps, async (rawCall) => {
      const call = async (...args) => {
        const answer = await rawCall(...args);
        answers.push(answer.text);
        return answer;
      };

      // Requirement "The owner adds a login in the logins screen".
      let answer = await call("POST", "/api/logins", { address: "www.example-shop.com", username: "sam@example.com", password: TEST_PASSWORD });
      assert.equal(answer.status, 200);
      assert.equal(answer.json.login.website, "https://www.example-shop.com");
      assert.equal(answer.json.replaced, false);
      answer = await call("POST", "/api/logins", { address: "http://www.example-shop.com/account", username: "sam@example.com", password: TEST_PASSWORD_2 });
      assert.equal(answer.json.replaced, true, "the same website and username replaces the saved login");
      assert.equal(vault.items.length, 1);
      assert.equal(vault.items[0].password, TEST_PASSWORD_2);
      assert.equal((await call("POST", "/api/logins", { address: "amazon", username: "sam", password: "x" })).json.error, "invalid_address");
      assert.equal((await call("POST", "/api/logins", { address: "a.example.com", username: "", password: "x" })).status, 400);
      assert.equal((await call("POST", "/api/logins", { address: "a.example.com", username: "sam" })).status, 400);

      // Requirement "The logins screen lists and removes saved logins".
      answer = await call("GET", "/api/logins");
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.json.logins, [{ id: vault.items[0].id, website: "https://www.example-shop.com", username: "sam@example.com" }]);
      answer = await call("DELETE", `/api/logins/${vault.items[0].id}`);
      assert.equal(answer.status, 200);
      assert.equal((await call("GET", "/api/logins")).json.logins.length, 0);
      assert.equal((await call("DELETE", "/api/logins/vault_gone")).status, 404);

      // Requirement "The owner imports logins from the Chrome passwords file".
      await vault.save([{ origin: "https://site07.example.com", username: "sam07", password: "old-password-of-site07" }]);
      const lines = ["name,url,username,password,note"];
      for (let i = 0; i < 40; i += 1) {
        const n = String(i).padStart(2, "0");
        lines.push(`Site ${n},https://site${n}.example.com/login,sam${n},file-pw-${n}-${TEST_PASSWORD},`);
      }
      lines.push(`App,android://hash@com.example.app/,sam,${TEST_PASSWORD},`);
      lines.push("NoPassword,https://nopw.example.com/,sam,,");
      const file = lines.join("\r\n");

      // No file goes to disk: record each write of the server process during the import.
      const writes = [];
      const real = {};
      for (const name of ["writeFileSync", "writeFile", "appendFileSync", "appendFile", "createWriteStream", "openSync", "open"]) {
        real[name] = fs[name];
        fs[name] = (...args) => {
          writes.push(`${name} ${String(args[0])}`);
          return real[name](...args);
        };
      }
      const realPromises = { writeFile: fs.promises.writeFile, appendFile: fs.promises.appendFile, open: fs.promises.open };
      for (const name of Object.keys(realPromises)) {
        fs.promises[name] = (...args) => {
          writes.push(`promises.${name} ${String(args[0])}`);
          return realPromises[name](...args);
        };
      }
      syncBuiltinESMExports();
      let upload;
      try {
        upload = await call("POST", "/api/logins/import/upload", file);
        assert.equal(upload.status, 200);
        // Scenario "Owner picks three of forty websites".
        assert.equal(upload.json.rows.length, 40);
        assert.equal(upload.json.skipped, 2, "the row of a phone app and the row without a password");
        assert.deepEqual(Object.keys(upload.json.rows[0]).sort(), ["index", "saved", "username", "website"]);
        assert.deepEqual(upload.json.rows[3], { index: 3, website: "https://site03.example.com", username: "sam03", saved: false });
        // Scenario "Website that is already saved".
        assert.equal(upload.json.rows[7].saved, true);
        assert.equal(upload.json.rows.filter((row) => row.saved).length, 1);
        assert.equal(imports.heldRows(), 40);

        answer = await call("POST", "/api/logins/import", { token: upload.json.token, indexes: [3, 7, 21, 21, 99, -1, "5"] });
        assert.equal(answer.status, 200);
        assert.deepEqual(answer.json, { ok: true, saved: 3, failed: 0 });
      } finally {
        for (const name of Object.keys(real)) fs[name] = real[name];
        for (const name of Object.keys(realPromises)) fs.promises[name] = realPromises[name];
        syncBuiltinESMExports();
      }
      assert.deepEqual(writes, [], "the import wrote a file");
      assert.deepEqual(
        vault.items.map((item) => item.website).sort(),
        ["https://site03.example.com", "https://site07.example.com", "https://site21.example.com"],
        "the box saves the ticked rows and no other row",
      );
      assert.equal(vault.items.find((item) => item.website === "https://site07.example.com").password, `file-pw-07-${TEST_PASSWORD}`, "the saved login gets the password of the row");
      assert.equal(imports.heldRows(), 0, "the box holds no row after the import");
      assert.equal((await call("POST", "/api/logins/import", { token: upload.json.token, indexes: [1] })).status, 410, "the token works one time");
      assert.equal(vault.items.length, 3);

      // Scenario "Owner closes the list without an import".
      upload = await call("POST", "/api/logins/import/upload", file);
      assert.equal(imports.heldRows(), 40);
      assert.equal((await call("POST", "/api/logins/import/cancel", { token: upload.json.token })).status, 200);
      assert.equal(imports.heldRows(), 0, "closing the list drops the rows at once");
      upload = await call("POST", "/api/logins/import/upload", file);
      clock += IMPORT_TTL_MS;
      assert.equal(imports.heldRows(), 0, "the server holds no row after 10 minutes");
      answer = await call("POST", "/api/logins/import", { token: upload.json.token, indexes: [1] });
      assert.equal(answer.status, 410);
      assert.equal(answer.json.error, "import_expired");
      assert.equal(vault.items.length, 3, "no login is saved without an import");

      // A file over 5 megabytes, and a file that is not a passwords file.
      const big = `url,username,password\n${"https://big.example.com,sam,x\n".repeat(Math.ceil(IMPORT_MAX_BYTES / 29) + 10)}`;
      assert.ok(Buffer.byteLength(big) > IMPORT_MAX_BYTES);
      answer = await call("POST", "/api/logins/import/upload", big);
      assert.equal(answer.status, 413);
      assert.equal(answer.json.error, "file_too_large");
      assert.equal(imports.heldRows(), 0);
      assert.equal((await call("POST", "/api/logins/import/upload", "title,link\nA,https://a.example.com\n")).json.error, "not_a_passwords_file");
      assert.equal((await call("POST", "/api/logins/import/upload", "   ")).json.error, "empty_file");
    });

    // No route returns a password.
    const all = answers.join("\n");
    for (const secret of [TEST_PASSWORD, TEST_PASSWORD_2, "file-pw-", "old-password-of-site07"]) {
      assert.ok(!all.includes(secret), `an answer of a route holds ${secret}`);
    }
    assert.ok(!/"password"/.test(all), "an answer of a route has a password field");
  }

  // The modules of the import do not use the file system at all.
  for (const file of ["src/savedLoginsImport.ts", "src/savedLoginsRoutes.ts"]) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.ok(!/from "node:fs|from "fs|multer|diskStorage/.test(source), `${file} uses the file system`);
  }
  console.log("ok saved logins: routes of the logins screen (owner check, add, list, remove, import)");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
