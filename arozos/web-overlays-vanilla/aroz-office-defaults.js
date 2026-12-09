/**
 * Office app as the default app (change office-editor). After the desktop loads, the owner's
 * session sets the Office app as the default opener of .docx, .xlsx, .pptx, .csv, and .md when
 * the file type has no default yet, or when its default is one of the office apps that ship
 * with ArozOS (Docs, Sheets, Slides). A default that the owner chose for another app stays.
 *
 * One-time switch for .md (Dan, 2026-11-30): the first time this script runs for the owner, it
 * also replaces jNotes as the default of .md. Then it writes the marker MD_SWITCH_KEY into the
 * ArozOS user preferences (/system/file_system/preference), which ArozOS keeps in its database
 * on the box, so the marker holds in every browser. With the marker, jNotes is a choice of the
 * owner like any other app, so an owner who sets jNotes back keeps it.
 */
(function () {
  var EXTENSIONS = [".docx", ".xlsx", ".pptx", ".csv", ".md"];
  var REPLACEABLE = { Docs: true, Sheets: true, Slides: true };
  var OFFICE_APP = "Office";
  var JNOTES_APP = "jNotes";
  var MD_SWITCH_KEY = "joshu/office/md-default-switched";

  function getJson(params) {
    return fetch("/system/modules/getDefault?" + new URLSearchParams(params).toString(), {
      credentials: "same-origin",
    }).then(function (res) {
      return res.json();
    });
  }

  function preferenceUrl(params) {
    return "/system/file_system/preference?" + new URLSearchParams(params).toString();
  }

  /**
   * Resolves true when the marker is set, false when ArozOS has no such key, and rejects when
   * ArozOS did not answer, so that the script tries again at the next desktop load.
   */
  function readMdSwitchMarker() {
    return fetch(preferenceUrl({ key: MD_SWITCH_KEY }), { credentials: "same-origin" })
      .then(function (res) {
        if (!res.ok) throw new Error("ArozOS answered " + res.status);
        return res.text();
      })
      .then(function (text) {
        var value = String(text || "").trim();
        if (!value) return false;
        try {
          var parsed = JSON.parse(value);
          if (parsed && typeof parsed === "object" && parsed.error) {
            if (/not found/i.test(String(parsed.error))) return false;
            throw new Error(String(parsed.error));
          }
        } catch (err) {
          if (err instanceof SyntaxError) return true;
          throw err;
        }
        return true;
      });
  }

  function writeMdSwitchMarker() {
    return fetch(preferenceUrl({ key: MD_SWITCH_KEY, value: new Date().toISOString() }), {
      credentials: "same-origin",
    });
  }

  function setDefault(ext) {
    return getJson({ opr: "set", ext: ext, module: OFFICE_APP }).then(function (answer) {
      if (answer !== "OK") throw new Error("ArozOS did not set the default of " + ext);
    });
  }

  function setDefaults() {
    if (typeof fetch !== "function" || typeof URLSearchParams !== "function") return;
    Promise.all([
      getJson({ opr: "list" }),
      readMdSwitchMarker().catch(function () {
        return null;
      }),
    ])
      .then(function (results) {
        var rows = results[0];
        var mdSwitched = results[1];
        var current = {};
        (Array.isArray(rows) ? rows : []).forEach(function (row) {
          if (Array.isArray(row) && row.length === 2) current[String(row[0]).toLowerCase()] = row[1];
        });
        EXTENSIONS.forEach(function (ext) {
          var app = current[ext];
          var oneTimeMd = ext === ".md" && mdSwitched === false;
          var replaceable = !app || REPLACEABLE[app] || (oneTimeMd && app === JNOTES_APP);
          var work = Promise.resolve();
          if (app !== OFFICE_APP && replaceable) work = setDefault(ext);
          if (oneTimeMd) {
            // Write the marker only after .md is settled, so a failed set is tried again.
            work = work.then(writeMdSwitchMarker);
          }
          work.catch(function () {});
        });
      })
      .catch(function () {
        /* ArozOS unavailable: try at the next desktop load */
      });
  }

  if (document.readyState === "complete") {
    setTimeout(setDefaults, 2000);
  } else {
    window.addEventListener("load", function () {
      setTimeout(setDefaults, 2000);
    });
  }
})();
