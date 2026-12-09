/**
 * The default apps of the phone dock (change mobile-view, design D2).
 *
 * A place of the phone dock that the owner has not set in System Settings,
 * Desktop, Mobile UX shows its default app. Nothing writes these names to the
 * settings of the owner. mobile.html (through aroz-phone.js) and the Mobile UX
 * settings page read this one list.
 */
(function () {
  // Place 1 to 4, by the module name that ArozOS lists.
  var DEFAULTS = ["jChat", "jMail", "Research", "File Manager"];
  window.JOSHU_PHONE_DOCK_DEFAULTS = DEFAULTS;

  // The Mobile UX settings page (a part of System Settings) shows the default
  // app in each picker that has no saved choice. The page reads the saved
  // choices itself; this code reads them again and fills only the empty ones,
  // after the page has built its pickers.
  function fillMobileUxPickers(triesLeft) {
    var $ = window.jQuery;
    if (!$ || !document.getElementById("mux-sc1")) return;
    if ($(".mux-applist .item").length === 0) {
      if (triesLeft > 0) setTimeout(function () { fillMobileUxPickers(triesLeft - 1); }, 200);
      return;
    }
    DEFAULTS.forEach(function (name, index) {
      var place = index + 1;
      $.ajax({
        url: "../../system/desktop/preference",
        method: "POST",
        data: { preference: "ao/mobile/shorcut/" + place },
        success: function (saved) {
          if (saved) return;
          var input = $("#mux-sc" + place);
          if (input.val()) return;
          if ($('.mux-applist .item[data-value="' + name + '"]').length === 0) return;
          input.parent().dropdown("set selected", name);
        },
      });
    });
  }

  window.joshuFillMobileUxPickers = function () {
    fillMobileUxPickers(25);
  };
})();
