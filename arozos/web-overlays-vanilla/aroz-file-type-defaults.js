/**
 * The default apps that Joshu chooses for file types (changes office-editor, image-default-app,
 * jnotes-markdown-default, and html-viewer). ArozOS keeps the default app of each file type per
 * user, and only the session of the owner can set it. So this script runs after the desktop loads.
 * It gives a file type the app of its row in DEFAULT_APPS when the type has no default yet, or when its default
 * is an app in `replaceable`. Each other default is a choice of the owner and stays.
 *
 * One-time switch (`switchOnce` of a row): the first time this script runs for the owner, it also
 * replaces one named app as the default of one type. Then it writes the marker `key` into the
 * ArozOS user preferences (/system/file_system/preference), which ArozOS keeps in its database on
 * the box, so the marker holds in every browser. With the marker, the replaced app is a choice of
 * the owner like any other app, so an owner who sets it back keeps it.
 */
(function () {
  var DEFAULT_APPS = [
    {
      app: "Office",
      extensions: [".docx", ".xlsx", ".pptx", ".csv"],
      // The office apps that ship with ArozOS.
      replaceable: ["Docs", "Sheets", "Slides"],
    },
    {
      app: "jNotes",
      extensions: [".md"],
      // ArozOS Docs, and the hidden stock text editors.
      replaceable: ["Docs", "MDEditor", "NotepadA"],
      // Releases 0.1.69 to 0.1.75 made Office the default of .md, so a saved Office was mostly not a
      // choice of the owner. Office loses the image links of a .md file when it saves.
      switchOnce: { ext: ".md", from: "Office", key: "joshu/jnotes/md-default-switched" },
    },
    {
      app: "Photo",
      extensions: [".png", ".jpg", ".jpeg", ".gif", ".webp"],
      // Hidden stock apps (HiddenModules in patches/arozos/joshu-core.patch). ArozOS cannot open
      // them, so a saved default that names one of them does not work.
      replaceable: ["Image Paste", "Paint", "Pixel Studio", "Raw Editor"],
    },
    {
      app: "HTML Viewer",
      extensions: [".html", ".htm"],
      // Hidden stock apps, as for Photo.
      replaceable: ["MDEditor", "NotepadA", "Web Builder"],
      // Before HTML Viewer, Code Studio was the only app that ArozOS offered for .html, so a saved
      // Code Studio was not a choice between apps.
      switchOnce: { ext: ".html", from: "Code Studio", key: "joshu/html-viewer/html-default-switched" },
    },
  ];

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
  function readSwitchMarker(key) {
    return fetch(preferenceUrl({ key: key }), { credentials: "same-origin" })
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

  function writeSwitchMarker(key) {
    return fetch(preferenceUrl({ key: key, value: new Date().toISOString() }), {
      credentials: "same-origin",
    });
  }

  function setDefault(ext, app) {
    return getJson({ opr: "set", ext: ext, module: app }).then(function (answer) {
      if (answer !== "OK") throw new Error("ArozOS did not set the default of " + ext);
    });
  }

  function setDefaults() {
    if (typeof fetch !== "function" || typeof URLSearchParams !== "function") return;
    // For each row: true or false when ArozOS answered whether the marker is set, else null.
    var markers = DEFAULT_APPS.map(function (row) {
      if (!row.switchOnce) return null;
      return readSwitchMarker(row.switchOnce.key).catch(function () {
        return null;
      });
    });
    Promise.all([getJson({ opr: "list" }), Promise.all(markers)])
      .then(function (results) {
        var rows = results[0];
        var switched = results[1];
        var current = {};
        (Array.isArray(rows) ? rows : []).forEach(function (row) {
          if (Array.isArray(row) && row.length === 2) current[String(row[0]).toLowerCase()] = row[1];
        });
        DEFAULT_APPS.forEach(function (row, index) {
          row.extensions.forEach(function (ext) {
            var app = current[ext];
            var switchNow = row.switchOnce && row.switchOnce.ext === ext && switched[index] === false;
            var replaceable = !app || row.replaceable.indexOf(app) >= 0 || (switchNow && app === row.switchOnce.from);
            var work = Promise.resolve();
            if (app !== row.app && replaceable) work = setDefault(ext, row.app);
            if (switchNow) {
              // Write the marker only after the type is settled, so a failed set is tried again.
              work = work.then(function () {
                return writeSwitchMarker(row.switchOnce.key);
              });
            }
            work.catch(function () {});
          });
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
