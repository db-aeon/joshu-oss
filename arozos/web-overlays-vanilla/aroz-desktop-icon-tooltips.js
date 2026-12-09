/**
 * Desktop icons: show the full file name in the label. When the label is cut,
 * the icon gets a browser `title` tooltip with the full name. The theme CSS hides
 * the ArozOS info card (#fileDescriptor), so the tooltip is the only hover name.
 * Also rewrites cached stock folder glyphs to versioned Joshu Tango PNGs (one write per icon).
 * Re-runs when ArozOS adds or updates .launchIcon nodes (upload, refresh, rename).
 */
(function () {
  var FOLDER_EMPTY = "img/joshu/folder.png?v=2";
  var FOLDER_OPEN = "img/joshu/folder-open.png?v=2";
  var STOCK_FOLDER_RE =
    /img\/desktop\/(?:system_icon\/folder(?:-with-content)?|files_icon\/[^/]+\/folder(?: outline|-with-content)?)\.png/;

  function jpFolderImagePath(iconEl, currentSrc) {
    if (STOCK_FOLDER_RE.test(currentSrc || "")) {
      return /folder-with-content|folder outline/.test(currentSrc)
        ? FOLDER_OPEN
        : FOLDER_EMPTY;
    }
    if ((currentSrc || "").indexOf("folder-open") >= 0) {
      return FOLDER_OPEN;
    }
    if ((currentSrc || "").indexOf("img/joshu/folder.png") >= 0) {
      return FOLDER_EMPTY;
    }
    return FOLDER_OPEN;
  }

  function jpSyncFolderIconGlyph(iconEl) {
    if (iconEl.getAttribute("type") !== "folder") return;
    var img = iconEl.querySelector(".launchIconImage");
    if (!img) return;
    var src = img.getAttribute("src") || "";
    var target = jpFolderImagePath(iconEl, src);
    // Thumbnail loader replaces folder icons with cached stock previews; restore Tango glyph.
    if (src.indexOf("data:image") === 0 || src !== target) {
      img.setAttribute("src", target);
      img.style.padding = "";
    }
  }

  function jpLabelText(iconEl) {
    var label = iconEl.querySelector(".launchIconText");
    if (!label) return "";
    return (label.textContent || "").replace(/\s+/g, " ").trim();
  }

  // ArozOS cuts long file names to "name..." before it renders the label, so the
  // label text can be shorter than the file name. The full name of a file or a
  // folder is in the icon's `filename` attribute. A shortcut keeps its label,
  // because its display name is not its file name.
  function jpFullName(iconEl) {
    if (iconEl.getAttribute("type") === "shortcut") return jpLabelText(iconEl);
    var filename = (iconEl.getAttribute("filename") || "").trim();
    return filename || jpLabelText(iconEl);
  }

  // Puts the full name in the label, with break points after "-", "_" and "/"
  // and before each ".", so a long name wraps at a word edge and not inside a word.
  // The CSS clamps the label to two lines and ends it with "...".
  // A shortcut keeps its text; `lang` lets the CSS hyphenate a long app name.
  function jpSetFullLabel(iconEl, name) {
    var label = iconEl.querySelector(".launchIconText");
    if (!label) return;
    if (!label.hasAttribute("lang")) label.setAttribute("lang", "en");
    if (iconEl.getAttribute("type") === "shortcut") return;
    if (label.getAttribute("data-jp-name") === name && label.textContent === name) {
      return;
    }
    label.setAttribute("data-jp-name", name);
    label.textContent = "";
    var parts = name.split(/(?<=[-_/])|(?=\.)/);
    for (var i = 0; i < parts.length; i++) {
      if (i > 0) label.appendChild(document.createElement("wbr"));
      label.appendChild(document.createTextNode(parts[i]));
    }
  }

  // A label is cut when the two-line clamp hides part of it. Only a cut label
  // gets a browser `title` tooltip with the full name, like Finder, so a name
  // that fits shows nothing extra on hover. Reads come first, then writes.
  function jpMeasureCutLabels() {
    var icons = document.querySelectorAll(".launchIcon");
    var cut = [];
    for (var i = 0; i < icons.length; i++) {
      var label = icons[i].querySelector(".launchIconText");
      if (!label || !label.offsetParent) {
        cut.push(null);
        continue;
      }
      cut.push(
        label.scrollHeight > label.clientHeight + 1 ||
          label.scrollWidth > label.clientWidth + 1
      );
    }
    for (var j = 0; j < icons.length; j++) {
      if (cut[j] === null) continue;
      var name = jpFullName(icons[j]);
      if (cut[j] && name) icons[j].setAttribute("title", name);
      else icons[j].removeAttribute("title");
    }
  }

  var jpMeasureQueued = false;
  function jpQueueMeasure() {
    if (jpMeasureQueued) return;
    jpMeasureQueued = true;
    window.requestAnimationFrame(function () {
      jpMeasureQueued = false;
      jpMeasureCutLabels();
    });
  }

  function jpSyncDesktopIconTooltips(root) {
    var scope = root && root.querySelectorAll ? root : document;
    var icons = scope.querySelectorAll
      ? scope.querySelectorAll(".launchIcon")
      : [];
    for (var i = 0; i < icons.length; i++) {
      var icon = icons[i];
      jpSyncFolderIconGlyph(icon);
      var name = jpFullName(icon);
      if (!name) continue;
      jpSetFullLabel(icon, name);
      // Only the icon itself carries the tooltip (set by jpMeasureCutLabels).
      var titled = icon.querySelectorAll("[title]");
      for (var t = 0; t < titled.length; t++) titled[t].removeAttribute("title");
    }
    if (icons.length) jpQueueMeasure();
  }

  function jpInstallObserver() {
    var desktop = document.getElementById("desktop") || document.body;
    if (!desktop || desktop.__jpIconTooltipObserver) return;
    desktop.__jpIconTooltipObserver = true;
    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        if (m.type === "attributes" && m.attributeName === "src") {
          var icon = m.target.closest && m.target.closest(".launchIcon");
          if (icon) {
            jpSyncFolderIconGlyph(icon);
          }
        }
        jpSyncDesktopIconTooltips(m.target);
      }
    });
    observer.observe(desktop, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["src"],
    });
  }

  function jpInit() {
    jpSyncDesktopIconTooltips(document);
    jpInstallObserver();
    // Work Sans can load after the first measure and change the label widths.
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(jpQueueMeasure);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", jpInit);
  } else {
    jpInit();
  }

  window.jpSyncDesktopIconTooltips = jpSyncDesktopIconTooltips;
})();
