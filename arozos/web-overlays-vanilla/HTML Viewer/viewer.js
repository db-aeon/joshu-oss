/**
 * HTML Viewer: shows an HTML file of the owner as a page (spec arozos-desktop).
 *
 * The file can come from an email or from the web, so its scripts must not act as the owner. This
 * page reads the file with the session of the owner and gives the text to a sandboxed frame. The
 * frame has an opaque origin, so the browser keeps the desktop, the cookies, and the answers of the
 * box away from the scripts of the file.
 */
(function () {
  var LINK_MESSAGE = "joshu-html-viewer-link";
  var NOTICE_MS = 5000;

  /**
   * Runs inside the sandboxed frame, before the page. The sandbox blocks new tabs, so this function
   * sends the address of a clicked link to HTML Viewer, which decides whether to open it. It is
   * copied into the page as text, so it cannot use anything from the code around it.
   */
  function forwardLinks(messageType) {
    window.addEventListener("click", function (event) {
      if (event.defaultPrevented || !event.target || !event.target.closest) return;
      var link = event.target.closest("a, area");
      // A link in an SVG image can use the older attribute xlink:href.
      var href = link && (link.getAttribute("href") || link.getAttribute("xlink:href"));
      if (!href || /^\s*javascript:/i.test(href)) return;
      href = href.trim();
      event.preventDefault();
      if (href.charAt(0) !== "#") {
        // A link without a host, such as "page2.html", gets the address of the box here.
        var url = href;
        try {
          url = new URL(href, document.baseURI).href;
        } catch (err) {
          /* HTML Viewer refuses an address that is not valid */
        }
        window.parent.postMessage({ type: messageType, url: url }, "*");
        return;
      }
      // The browser adds "#name" to the address of HTML Viewer and would load HTML Viewer again
      // inside the frame, so this function scrolls the page itself.
      var name = href.slice(1);
      try {
        name = decodeURIComponent(name);
      } catch (err) {
        /* keep the name as written */
      }
      var target = name && (document.getElementById(name) || document.getElementsByName(name)[0]);
      if (target) target.scrollIntoView();
      else if (!name || name.toLowerCase() === "top") window.scrollTo(0, 0);
    });
  }

  function pageDocument(html) {
    return "<script>(" + forwardLinks + ")(" + JSON.stringify(LINK_MESSAGE) + ")</" + "script>" + html;
  }

  /** The text of the file, in the character set that the file names, else in UTF-8. */
  function decodeHtml(buffer) {
    var bytes = new Uint8Array(buffer);
    var charset = "utf-8";
    if (bytes[0] === 0xff && bytes[1] === 0xfe) charset = "utf-16le";
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) charset = "utf-16be";
    else if (!(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) {
      var head = new TextDecoder("windows-1252").decode(bytes.subarray(0, 1024));
      var named = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head);
      // A file that can name its character set in these bytes is not in UTF-16.
      if (named && !/^utf-?16/i.test(named[1])) charset = named[1];
    }
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch (err) {
      return new TextDecoder("utf-8").decode(bytes);
    }
  }

  /**
   * The address to open for a link, or null. A page can send any address, also without a click on a
   * link. An address of the box would run with the session of the owner, so it never opens.
   */
  function websiteAddress(url, boxHostname) {
    var parsed;
    try {
      parsed = new URL(String(url));
    } catch (err) {
      return null;
    }
    if (parsed.protocol === "mailto:") return parsed.href;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    // "box.example." with a dot at the end is the same host as "box.example".
    if (parsed.hostname.replace(/\.$/, "") === boxHostname.replace(/\.$/, "")) return null;
    return parsed.href;
  }

  /**
   * Reads the file. ArozOS answers an error with status 200 and JSON, and it redirects to the
   * sign-in page, which is also HTML, when the session ended.
   */
  function readHtml(filepath) {
    return fetch("../media/?file=" + encodeURIComponent(filepath), { credentials: "same-origin", cache: "no-store" }).then(function (res) {
      var type = res.headers.get("Content-Type") || "";
      var isFile = /^\/media\/?$/.test(new URL(res.url).pathname) && /^text\/html\b/i.test(type);
      if (!res.ok || !isFile) throw new Error("ArozOS did not send the file");
      return res.arrayBuffer().then(decodeHtml);
    });
  }

  function start() {
    var frame = document.getElementById("page");
    var message = document.getElementById("message");
    var notice = document.getElementById("notice");
    var noticeTimer;

    function showNotice(text) {
      notice.textContent = text;
      notice.hidden = false;
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(function () {
        notice.hidden = true;
      }, NOTICE_MS);
    }

    window.addEventListener("message", function (event) {
      if (event.source !== frame.contentWindow || !event.data || event.data.type !== LINK_MESSAGE) return;
      var address = websiteAddress(event.data.url, window.location.hostname);
      if (address) window.open(address, "_blank", "noopener,noreferrer");
      else showNotice("This link did not open. HTML Viewer opens only links to websites.");
    });

    var files = ao_module_loadInputFiles();
    var file = files && files[0];
    if (!file || !file.filepath) {
      message.textContent = "To see an HTML file here, double-click it on your desktop or in Files.";
      return;
    }
    var filename = file.filename || file.filepath.split("/").pop();
    ao_module_setWindowTitle("HTML Viewer - " + filename);
    readHtml(file.filepath).then(
      function (html) {
        frame.srcdoc = pageDocument(html);
        frame.hidden = false;
        message.hidden = true;
      },
      function () {
        message.textContent = filename + " did not open. Check that the file still exists, and then open it again.";
      },
    );
  }

  start();
})();
