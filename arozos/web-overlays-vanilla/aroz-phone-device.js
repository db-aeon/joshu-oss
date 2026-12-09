/**
 * The phone test of the box desktop (change mobile-view, design D3).
 *
 * desktop.html loads this file in its head and sends a phone to mobile.html, and
 * aroz-phone.js sends a browser that is not a phone from mobile.html back to
 * desktop.html. A phone is an iPhone, an iPod, an Android device that says
 * "Mobile", or one of the older phone systems of the upstream test. An iPad and
 * an Android tablet get the computer desktop.
 */
(function () {
  var PHONE = /iPhone|iPod|Android.+Mobile|webOS|BlackBerry|IEMobile|Opera Mini|Windows Phone/i;

  window.joshuIsPhone = function (userAgent) {
    var ua = typeof userAgent === "string" ? userAgent : navigator.userAgent || "";
    return PHONE.test(ua);
  };
})();
