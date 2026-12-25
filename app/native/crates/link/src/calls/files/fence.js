(() => {
  document.currentScript.remove();
  const post = parent.postMessage.bind(parent);
  const RTC = ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCIceTransport", "RTCSctpTransport", "RTCDtlsTransport", "RTCRtpSender", "RTCRtpReceiver", "RTCRtpTransceiver", "RTCIceCandidate", "RTCSessionDescription", "RTCCertificate"];
  const FRAME = /^(iframe|frame|frameset|object|embed)$/iu;
  const lock = (o, name, desc) => { try { Object.defineProperty(o, name, { ...desc, configurable: false }); } catch {} };
  const refuse = (w, what) => { throw new w.DOMException(what + " is off in a report", "SecurityError"); };
  const hardened = new WeakSet();
  const harden = (w) => {
    let doc;
    try { doc = w.document; } catch { return; }
    if (hardened.has(doc)) return;
    hardened.add(doc);
    for (const name of RTC) lock(w, name, { value: undefined, writable: false });
    const D = w.Document.prototype;
    for (const name of ["createElement", "createElementNS"]) {
      const real = D[name];
      lock(D, name, { writable: false, value: function (...a) {
        if (FRAME.test(String(a[name === "createElement" ? 0 : 1] ?? "").split(":").pop())) refuse(w, "A frame");
        return real.apply(this, a);
      } });
    }
    lock(D, "open", { writable: false, value: () => refuse(w, "document.open") });
    for (const name of ["write", "writeln"]) {
      const real = D[name];
      lock(D, name, { writable: false, value: function (...a) {
        if (this.readyState !== "loading") refuse(w, "document." + name + " once loaded");
        return real.apply(this, a);
      } });
    }
    const define = w.CustomElementRegistry.prototype.define;
    lock(w.CustomElementRegistry.prototype, "define", { writable: false, value: function (n, c, o) {
      if (o?.extends !== undefined && FRAME.test(String(o.extends))) refuse(w, "A frame");
      return define.call(this, n, c, o);
    } });
    lock(w, "XSLTProcessor", { value: undefined, writable: false });
    for (const Owner of [w.HTMLIFrameElement, w.HTMLFrameElement, w.HTMLObjectElement]) {
      if (Owner === undefined) continue;
      const win = Object.getOwnPropertyDescriptor(Owner.prototype, "contentWindow");
      const content = Object.getOwnPropertyDescriptor(Owner.prototype, "contentDocument");
      if (win === undefined) continue;
      lock(Owner.prototype, "contentWindow", { get() { const f = win.get.call(this); if (f) harden(f); return f; } });
      if (content !== undefined) lock(Owner.prototype, "contentDocument", { get() { const f = win.get.call(this); if (f) harden(f); return content.get.call(this); } });
    }
    doc.addEventListener("load", (e) => { const f = e.target?.contentWindow; if (f) harden(f); }, true);
    new w.MutationObserver((records) => {
      for (const r of records) for (const n of r.type === "attributes" ? [r.target] : r.addedNodes) {
        if (n.nodeType !== 1) continue;
        for (const f of [n, ...n.querySelectorAll("iframe, frame, frameset, object, embed")]) if (FRAME.test(f.localName)) f.remove();
      }
    }).observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "srcdoc", "data"] });
  };
  window.trustedTypes?.createPolicy("default", {
    createHTML: (s, _t, sink) => {
      if (/srcdoc/iu.test(sink) || /<(iframe|frame|object|embed)/iu.test(s)) throw new TypeError("a report has no frames");
      return s;
    },
    createScript: (s, _t, sink) => {
      if (sink !== "eval" && sink !== "Function" && !/^HTMLScriptElement /u.test(sink)) throw new TypeError("a report has no javascript: URLs");
      return s;
    },
    createScriptURL: (s) => s,
  });
  harden(window);
  const now = performance.now.bind(performance);
  const blobs = new Map();
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = (o) => { const url = createObjectURL.call(URL, o); if (o instanceof Blob) blobs.set(url, o); return url; };
  URL.revokeObjectURL = (url) => { blobs.delete(String(url)); revokeObjectURL.call(URL, url); };
  let files = 0;
  let until = 0;
  for (const type of ["click", "keydown"]) window.addEventListener(type, (e) => { if (e.isTrusted) { files = 10; until = now() + 30000; } }, true);
  const save = (a) => {
    const file = a.hasAttribute("download") ? blobs.get(a.href) ?? (/^data:/iu.test(a.href) ? a.href : undefined) : undefined;
    if (file === undefined) return false;
    if (files > 0 && now() < until) {
      files -= 1;
      post({ fleetdArtifactSave: { name: a.download, file }, key: "{key}" }, "*");
    }
    return true;
  };
  window.addEventListener("click", (e) => {
    const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (a === null || a.getAttribute("href").startsWith("#")) return;
    e.preventDefault();
    if (!save(a) && e.isTrusted) post({ fleetdArtifactLink: a.href, key: "{key}" }, "*");
  }, true);
  const loose = (a) => a instanceof HTMLAnchorElement && !a.isConnected && save(a);
  const { click } = HTMLElement.prototype;
  const { dispatchEvent } = EventTarget.prototype;
  HTMLElement.prototype.click = function () { if (!loose(this)) click.call(this); };
  EventTarget.prototype.dispatchEvent = function (e) { return (e?.type === "click" && loose(this)) || dispatchEvent.call(this, e); };
  let told = -Infinity;
  const used = (e) => {
    if (!e.isTrusted) return;
    if (e.type === "input") window.removeEventListener("input", used, true);
    else if (e.timeStamp - told < 30000) return;
    told = e.timeStamp;
    post({ fleetdArtifactUsed: e.type === "input" ? "entered" : "read", key: "{key}" }, "*");
  };
  for (const type of ["input", "keydown", "pointerdown", "pointermove", "wheel"]) window.addEventListener(type, used, { capture: true, passive: true });
})();