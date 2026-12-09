/**
 * The Joshu changes of the phone home screen (mobile.html of ArozOS), change mobile-view.
 *
 * The theme script loads this file at the end of the body of mobile.html, after
 * aroz-phone-device.js and aroz-phone-defaults.js, so the inline script of the
 * page has already defined its functions and started to load the phone dock and
 * the app list. The file replaces a few page functions and then fills the phone
 * dock and the app list once more (design D1). When a function is missing (a
 * new ArozOS pin renamed it), the file leaves the page as it is and writes a
 * console warning.
 */
(function () {
  var TITLE = "Joshu";
  var APPS_URL = "script/joshu-apps.json";
  var NEEDED = ["initShortcut", "pref", "getOrderedModules", "renderGrid", "cpLogout", "fwBack", "openModule", "newFloatWindow", "fwFocus", "getFloatWindowByID"];

  // A tablet or a computer gets the computer desktop (design D3).
  if (typeof window.joshuIsPhone === "function" && !window.joshuIsPhone()) {
    location.replace("desktop.html");
    return;
  }

  var missing = NEEDED.filter(function (name) {
    return typeof window[name] !== "function";
  });
  if (missing.length || !window.jQuery) {
    console.warn("[joshu-phone] mobile.html changed; not applied. Missing: " + missing.join(", "));
    return;
  }
  var $ = window.jQuery;

  // ── Title ───────────────────────────────────────────────────────────────
  // The page sets the title to the host name after load; keep the Joshu name.
  function keepTitle() {
    if (document.title !== TITLE) document.title = TITLE;
  }
  keepTitle();
  var titleEl = document.querySelector("title");
  if (titleEl && window.MutationObserver) {
    new MutationObserver(keepTitle).observe(titleEl, { childList: true, characterData: true, subtree: true });
  }

  // ── Phone dock (design D2) ──────────────────────────────────────────────
  var defaults = window.JOSHU_PHONE_DOCK_DEFAULTS || [];
  // The phone dock shows a short name where the module name does not fit.
  var DOCK_LABELS = { "File Manager": "Files" };

  function clearPlace(id) {
    window.shortcuts[id] = null;
    $("#d" + id).css("visibility", "hidden");
    $("#dl" + id).text("");
  }

  window.initShortcut = function (id) {
    window.pref("ao/mobile/shorcut/" + id, function (saved) {
      var name = saved || defaults[id - 1];
      if (!name) {
        clearPlace(id);
        return;
      }
      $.get("system/modules/getLaunchPara?module=" + encodeURIComponent(name), function (p) {
        if (!p || p.error || !p.StartDir) {
          clearPlace(id);
          return;
        }
        window.shortcuts[id] = p;
        $("#d" + id).css("visibility", "").attr("src", p.IconPath || "img/system/service.png");
        $("#dl" + id).text(DOCK_LABELS[p.Name] || p.Name);
      });
    });
  };
  if (typeof window.initShortcuts === "function") window.initShortcuts();

  // ── App list: the Joshu apps first (design D4) ─────────────────────────
  var joshuApps = null;
  var upstreamOrder = window.getOrderedModules;

  function ownerSavedOrder() {
    try {
      return !!localStorage.getItem("mobile/appOrder");
    } catch (e) {
      return false;
    }
  }

  window.getOrderedModules = function () {
    var list = upstreamOrder();
    if (!joshuApps || ownerSavedOrder() || window.__joshuOrderApplied) return list;
    var ours = list.filter(function (m) { return joshuApps.indexOf(m.Name) !== -1; });
    var others = list.filter(function (m) { return joshuApps.indexOf(m.Name) === -1; });
    ours.sort(function (a, b) { return a.Name.localeCompare(b.Name); });
    return ours.concat(others);
  };

  function applyJoshuOrder() {
    if (!joshuApps || ownerSavedOrder() || window.__joshuOrderApplied) return;
    if (!window.moduleInstalled || !window.moduleInstalled.length) return;
    // The upstream order is in appOrder after the first render; start from the
    // module list again so the Joshu apps come first, then keep that order.
    window.appOrder = [];
    window.renderGrid("");
    window.__joshuOrderApplied = true;
  }

  $.getJSON(APPS_URL)
    .done(function (names) {
      joshuApps = Array.isArray(names) ? names : [];
      applyJoshuOrder();
    })
    .fail(function () {
      joshuApps = [];
    });
  // The module list may arrive after the Joshu app list.
  $(document).ajaxComplete(function (_e, _xhr, settings) {
    if (settings && /system\/modules\/list/.test(settings.url || "")) applyJoshuOrder();
  });

  // ── Sign out ────────────────────────────────────────────────────────────
  window.cpLogout = function () {
    if (typeof window.cpClose === "function") window.cpClose();
    if (confirm("Sign out of your desktop?")) {
      $.get("system/auth/logout", function () {
        window.location.href = "/";
      });
    }
  };

  // ── Back keeps the open apps (design D10) ───────────────────────────────
  var openByModule = {};
  var pendingModule = null;
  var upstreamOpen = window.openModule;
  var upstreamNewWindow = window.newFloatWindow;

  window.fwBack = function () {
    $("#fw-layer").removeClass("on");
  };

  window.newFloatWindow = function (opts) {
    var wid = upstreamNewWindow(opts);
    if (pendingModule && opts && opts.title === pendingModule) {
      openByModule[pendingModule] = wid;
      pendingModule = null;
    }
    return wid;
  };

  window.openModule = function (name) {
    var wid = openByModule[name];
    if (wid && window.getFloatWindowByID(wid)) {
      window.fwFocus(wid);
      $("#fw-layer").addClass("on");
      return;
    }
    delete openByModule[name];
    pendingModule = name;
    upstreamOpen(name);
  };
})();
