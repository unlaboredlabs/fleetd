// What fleetd.sh counts, and all of it: visits, where they came from, six clicks, and errors in the site's own code.
// Nothing is stored on the device (no cookie, no local storage, no id): PostHog tells visitors of one day apart from the
// address and browser each request carries anyway, by a hash whose key it throws away after the day. /privacy says the
// same in words; change the two together.
//
// Each event goes to this site's own /visit/count, which passes it to PostHog in the EU (cloudflare/worker.mjs), and
// only from fleetd.sh itself: a preview, a local copy and a policy page opened inside the phone app (?app=1) send
// nothing. What ALLOWED doesn't name is dropped here, before it leaves the device. If this file or PostHog is blocked,
// slow or down, the page works the same.
//
// The source stays with the visit without being stored: a click on a link within the site, or to sign up or in, takes
// the tags along (utm_*, and the site they came from as `from`), and the page it opens takes them off the address.
(function () {
  "use strict";
  /** PostHog's public project token: it can only add events. Empty counts nothing. */
  const KEY = "phc_zJmWXXfFjbTUVL2q3hW2j8u3kZ5DegUPAbCFN9AKuauc";
  /** The commit the site was built from (build.mjs writes it). */
  const RELEASE = "dev";
  const HOST = "fleetd.sh";
  const APP = "app.fleetd.dev";

  const root = document.documentElement;
  if (root.classList.contains("app") || /[?&]app=1(&|$)/.test(location.search)) return;

  // ---- What may be sent -----------------------------------------------------------------------------------------------

  const UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
  // A tag is up to six words or short numbers ("launch-1", "2026.12"): what a person writes, and no token, hash or id.
  const tag = (v) => typeof v === "string" && /^(?:[a-z]{1,16}\d{0,2}|\d{1,4})(?:[._-](?:[a-z]{1,16}\d{0,2}|\d{1,4})){0,5}$/.test(v);
  // A site goes by the name it is registered under: what stands before that can be a private preview's id, or name a
  // repo or a branch. An address in numbers or a name on someone's own network is none.
  const site = (host) => {
    if (!/^([a-z0-9-]{1,63}\.)+[a-z][a-z0-9-]{1,62}$/.test(host) || /\.(local|localhost|internal|lan|home|corp|test|arpa)$/.test(host)) return undefined;
    return host.split(".").slice(/\.(ac|co|com|edu|gov|ne|net|or|org)\.[a-z]{2}$/.test(host) ? -3 : -2).join(".");
  };
  const oneOf = (...words) => (v) => words.includes(v);
  const path = (v) => typeof v === "string" && /^\/[a-z0-9/._-]{0,120}$/.test(v);
  const EVERY = {
    surface: oneOf("site"),
    release: (v) => /^[A-Za-z0-9._-]{1,40}$/.test(v),
    test: oneOf(true),
    utm_source: tag,
    utm_medium: tag,
    utm_campaign: tag,
    utm_content: tag,
    utm_term: tag,
    $referring_domain: (v) => v === "$direct" || (typeof v === "string" && site(v) === v),
    $host: oneOf(HOST),
    $pathname: path,
    $current_url: (v) => typeof v === "string" && v.startsWith(`https://${HOST}/`) && path(v.slice(`https://${HOST}`.length)),
    $device_type: oneOf("Mobile", "Tablet", "Desktop"),
    $browser: oneOf("Chrome", "Safari", "Firefox", "Edge", "Opera", "Samsung Internet", "Other"),
    $os: oneOf("iOS", "Android", "Mac OS X", "Windows", "Linux", "Other"),
    // PostHog makes the day's hash from it and drops it.
    $raw_user_agent: (v) => typeof v === "string" && v.length <= 1000,
    $cookieless_mode: oneOf(true),
    $process_person_profile: oneOf(false),
    $geoip_disable: oneOf(true),
  };
  const ALLOWED = {
    $pageview: {},
    site_click: { target: oneOf("sign_up", "sign_in", "download", "copy_install", "pricing", "docs") },
    $exception: { $exception_list: Array.isArray },
  };

  /** `properties` with only what `event` may carry, or null for an event the list doesn't name. */
  function allowed(event, properties) {
    if (!Object.hasOwn(ALLOWED, event)) return null;
    const rules = { ...EVERY, ...ALLOWED[event] };
    return Object.fromEntries(Object.entries(properties).filter(([name, value]) => Object.hasOwn(rules, name) && rules[name](value)));
  }

  // ---- Where the visit came from ---------------------------------------------------------------------------------------

  const params = new URLSearchParams(location.search);
  const clean = (value) => {
    const word = (value ?? "").trim().toLowerCase().replace(/\s+/g, "-");
    return tag(word) ? word : undefined;
  };
  function referrer() {
    try {
      const host = new URL(document.referrer).hostname;
      return host === location.hostname ? undefined : site(host);
    } catch {
      return undefined;
    }
  }
  /** The tags as they travel on a link: utm_* and `from`, each only when there is one. */
  const source = {};
  for (const name of UTM) source[name] = clean(params.get(name));
  source.utm_source ??= clean(params.get("ref"));
  source.from = referrer() ?? site(params.get("from") ?? "");
  for (const name of Object.keys(source)) if (source[name] === undefined) delete source[name];

  // Off the address, so a copied link doesn't pass this visit's source on to the next reader.
  if (["ref", "from", ...UTM].some((name) => params.has(name))) {
    const rest = location.search.slice(1).split("&").filter((part) => !/^(ref|from|utm_(source|medium|campaign|content|term))(=|$)/.test(part)).join("&");
    history.replaceState(history.state, "", location.pathname + (rest && `?${rest}`) + location.hash);
  }

  /** `href` with the visit's source, for a page of the site or the app's sign-up and sign-in; undefined for others. */
  function carrying(url) {
    const page = url.host === location.host && !/^\/(phone|visit|updates|download)(\/|$)|\.[a-z0-9]+$/i.test(url.pathname);
    const here = url.host === location.host && url.pathname === location.pathname && url.search === location.search;
    if (here || !(page || url.host === APP) || url.searchParams.has("utm_source")) return undefined;
    const tags = new URLSearchParams(source).toString();
    // By hand: URL would write `?sign-up` as `?sign-up=`.
    return tags && url.origin + url.pathname + (url.search ? `${url.search}&` : "?") + tags + url.hash;
  }

  // ---- Sending ---------------------------------------------------------------------------------------------------------

  // The page as the site names it (its canonical address), so a mistyped or odd address is never sent. The page for a
  // missing address has none.
  const canonical = document.querySelector('link[rel="canonical"]')?.href;
  const page = canonical ? new URL(canonical).pathname.replace(/(.)\/$/, "$1") : "/404";
  const agent = navigator.userAgent;
  const counts = KEY !== "" && location.protocol === "https:" && location.hostname === HOST
    && !navigator.webdriver && !/bot\b|crawl|spider|headless|lighthouse|preview/i.test(agent);

  const first = (pairs) => pairs.find(([, pattern]) => pattern.test(agent))?.[0] ?? "Other";
  // An iPad says it is a Mac, with a touch screen.
  const pad = /iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1);
  const base = {
    surface: "site",
    release: RELEASE,
    test: source.utm_source === "test" ? true : undefined,
    ...source,
    $referring_domain: source.from ?? "$direct",
    $host: HOST,
    $pathname: page,
    $current_url: `https://${HOST}${page}`,
    $device_type: pad || (/Android/.test(agent) && !/Mobile/.test(agent)) ? "Tablet" : /Mobi|iPhone/.test(agent) ? "Mobile" : "Desktop",
    $browser: first([["Edge", /Edg/], ["Opera", /OPR/], ["Samsung Internet", /SamsungBrowser/], ["Firefox", /Firefox|FxiOS/], ["Chrome", /Chrome|CriOS/], ["Safari", /Safari/]]),
    $os: pad ? "iOS" : first([["iOS", /iPhone|iPod/], ["Android", /Android/], ["Mac OS X", /Macintosh/], ["Windows", /Windows/], ["Linux", /Linux|CrOS/]]),
    $raw_user_agent: agent,
    $cookieless_mode: true,
    $process_person_profile: false,
    $geoip_disable: true,
  };

  function send(event, properties) {
    const kept = counts && allowed(event, { ...base, ...properties });
    if (!kept) return;
    fetch("/visit/count", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: KEY, event, distinct_id: "$posthog_cookieless", properties: kept }),
      credentials: "omit",
      keepalive: true, // it outlives the page the click leaves
      priority: "low",
    }).catch(() => {});
  }

  // ---- Visits ----------------------------------------------------------------------------------------------------------

  const visit = () => send("$pageview", {});
  if (document.prerendering) document.addEventListener("prerenderingchange", visit, { once: true });
  else visit();
  // Back or Forward to a page the browser kept as it was.
  addEventListener("pageshow", (e) => e.persisted && visit());

  // ---- Clicks ----------------------------------------------------------------------------------------------------------

  /** Whether `text` has the command that installs fleetd: the one that uninstalls it starts the same. */
  const installs = (text) => text.split(/[\n\x7f]/).some((line) => /https:\/\/fleetd\.sh\s*\|(\s*\w+=\S*)*\s*sh\b/.test(line) && !line.includes("--uninstall"));
  let copied = false;
  function copiedInstall() {
    if (!copied) send("site_click", { target: "copy_install" });
    copied = true;
  }
  const inDocs = (pathname) => /^\/docs(\/|$)/.test(pathname);
  function target(url) {
    if (url.host === APP) return url.searchParams.has("sign-up") ? "sign_up" : url.searchParams.has("sign-in") ? "sign_in" : undefined;
    if (url.host !== location.host) return undefined;
    if (url.pathname === "/download/mac") return "download";
    if (url.pathname === "/pricing" && page !== "/pricing") return "pricing";
    if (inDocs(url.pathname) && !inDocs(page)) return "docs";
    return undefined;
  }
  function clicked(e) {
    // auxclick is every button but the first: only the middle one opens a link.
    if (e.type === "auxclick" && e.button !== 1) return;
    const at = e.target instanceof Element ? e.target : e.target?.parentElement;
    const copy = at?.closest('[data-copy="cmd"], button[data-code]');
    if (copy && (copy.dataset.copy || installs(copy.dataset.code))) copiedInstall();
    const link = at?.closest("a[href]");
    if (!link) return;
    const url = new URL(link.href, location.href);
    const what = target(url);
    if (what) send("site_click", { target: what });
    const tagged = carrying(url);
    if (!tagged) return;
    const written = link.getAttribute("href");
    link.setAttribute("href", tagged);
    setTimeout(() => link.setAttribute("href", written), 0);
  }
  addEventListener("click", clicked, true);
  addEventListener("auxclick", clicked, true);
  addEventListener("copy", () => installs(String(getSelection())) && copiedInstall());

  // ---- Errors ----------------------------------------------------------------------------------------------------------

  // Only what broke in the site's own code: an error with no frame of ours is an extension's.
  const scrubbed = (text) => String(text ?? "")
    .replace(/\s+/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "…")
    .replace(/\S+@\S+/g, "…")
    .replace(/(["'`“‘])[^"'`“”‘’]{25,}(["'`”’])/g, "$1…$2")
    .replace(/[A-Za-z0-9_-]{24,}/g, "…")
    .trim()
    .slice(0, 200);
  /** The stack's frames in the site's own files, the one that threw last, as PostHog reads them. */
  function frames(stack) {
    const found = [];
    for (const line of String(stack ?? "").split("\n").slice(0, 50)) {
      const [, name, , file, lineno, colno] = /^\s*(?:at )?(?:(.*?)\s?(\(|@))?(https?:\/\/\S+?):(\d+):(\d+)\)?$/.exec(line) ?? [];
      if (!file) continue;
      const url = new URL(file);
      if (url.host !== location.host) continue;
      found.push({
        platform: "custom",
        lang: "javascript",
        function: /^[\w$.<> ]{1,80}$/.test(name ?? "") ? name : "?",
        filename: /\.js$/.test(url.pathname) ? url.pathname : page,
        lineno: Number(lineno),
        colno: Number(colno),
        resolved: true,
        in_app: true,
      });
    }
    return found.slice(0, 20).reverse();
  }
  const seen = new Set();
  function failed(error, at) {
    if (navigator.globalPrivacyControl === true) return;
    // A thrown value that is no Error has no stack: then where the browser says it was.
    const where = frames(error?.stack || at);
    if (where.length === 0) return;
    const type = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error?.name) ? error.name : "Error";
    const value = scrubbed(error?.message);
    const last = where[where.length - 1];
    const same = `${type} ${value} ${last.filename}:${last.lineno}`;
    if (seen.has(same) || seen.size === 3) return;
    seen.add(same);
    send("$exception", {
      $exception_list: [{ type, value, mechanism: { handled: false, synthetic: false }, stacktrace: { type: "raw", frames: where } }],
    });
  }
  addEventListener("error", (e) => e instanceof ErrorEvent && e.error && failed(e.error, `${e.filename}:${e.lineno}:${e.colno}`));
  addEventListener("unhandledrejection", (e) => failed(e.reason));
})();
