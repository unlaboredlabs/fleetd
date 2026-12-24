// What fleetd.sh counts, and all of it: visits, where they came from, six clicks, and errors in the site's own code.
// Nothing is stored on the device for that (no cookie, no local storage, no id): PostHog tells visitors of one day apart
// from the address and browser each request carries anyway, by a hash whose key it throws away after the day. /privacy
// says the same in words; change the two together.
//
// Replays, and knowing the browser again, come only after a yes to the one small choice below (home and pricing, and on
// /privacy to change it). Everyone sees the same choice, wherever they are: a replay needs a yes in the EU and the UK,
// and asking everybody spares guessing a visitor's country. A no is kept as "no", and after it, or with Global Privacy
// Control, only the plain count is left: no errors either. After a yes the events go under a random id kept in this
// browser, and replay.js is loaded. A yes lasts a year.
//
// Each event goes to this site's own address (/visit/count, or /visit/event after a yes; cloudflare/worker.mjs), and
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

  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const oneOf = (...words) => (v) => words.includes(v);
  // Anyone can write a link to us, so nothing its author typed is sent as it stands: of its tags only words on these
  // lists count, as a free one can be an id, or name a repo or a branch.
  const isSource = oneOf(
    "bluesky", "chatgpt", "chatgpt.com", "devto", "discord", "email", "facebook", "github", "google", "hackernews", "hn",
    "indiehackers", "instagram", "launch", "linkedin", "lobsters", "mastodon", "medium", "newsletter", "perplexity", "producthunt",
    "reddit", "showhn", "slack", "substack", "telegram", "test", "threads", "tiktok", "twitter", "x", "youtube", "other",
  );
  const isMedium = oneOf("ad", "article", "comment", "email", "newsletter", "post", "profile", "referral", "reply", "search", "social", "video");
  /** Which one: a word, with its number when there are several ("launch-1"). */
  const isWhich = (v) => typeof v === "string" && /^(bio|comment|image|launch|link|post|release|reply|update|video)(-[1-9]\d{0,2})?$/.test(v);
  const TAGS = { utm_source: isSource, utm_medium: isMedium, utm_campaign: isWhich, utm_content: isWhich, utm_term: isWhich };
  const UTM = Object.keys(TAGS);
  // The endings of public addresses: every country's, and the usual others.
  const ENDINGS = new Set((
    "ac ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bm bn bo br bs bt bw by bz ca cc cd cf cg ch " +
    "ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee eg er es et eu fi fj fk fm fo fr ga gd ge gf gg gh gi gl gm " +
    "gn gp gq gr gs gt gu gw gy hk hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp ke kg kh ki km kn kp kr kw ky kz la " +
    "lb lc li lk lr ls lt lu lv ly ma mc md me mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my mz na nc ne nf ng ni nl no np " +
    "nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro rs ru rw sa sb sc sd se sg sh si sk sl sm sn so sr ss st su " +
    "sv sx sy sz tc td tf tg th tj tk tl tm tn to tr tt tv tw tz ua ug uk us uy uz va vc ve vg vi vn vu wf ws ye yt za zm zw " +
    "academy agency app art biz blog business chat cloud club codes com community company computer design dev digital directory edu " +
    "email engineering expert fun fyi games global gov group guide guru host info ink int jobs land life link live ltd media mil " +
    "mobi money name net network news ninja one online org page partners photography plus press pro pub reviews rocks run school " +
    "science services show site social software solutions space store studio systems team tech technology tips today tools top " +
    "training university ventures video website wiki work works world wtf xyz zone"
  ).split(" "));
  /**
   * The public site `host` is part of, by the name it is registered under ("example.com"); never what stands before that,
   * which can be a private preview's id, a person, a repo or a branch: of github.io or substack.com only that is left.
   * "fleetd" for our own sites and their previews, "other" for a name that looks like an id or has an ending not listed,
   * undefined for no public address: a computer's own name, a number, a name on someone's own network.
   */
  function site(host) {
    if (host === "fleetd" || host === "other") return host;
    if (/(^|\.)fleetd\.(sh|dev)$|(^|-)fleetd-site\.[a-z0-9-]+\.workers\.dev$/.test(host)) return "fleetd";
    if (!/^([a-z0-9-]{1,63}\.)+[a-z][a-z0-9-]*$/.test(host) || /\.(arpa|corp|home|internal|intranet|invalid|lan|local|localdomain|localhost|private|test)$/.test(host)) return undefined;
    const parts = host.split(".");
    const own = /(^|\.)(ac|co|com|edu|gov|ne|net|or|org)\.[a-z]{2}$/.test(host) ? 3 : 2;
    if (parts.length < own) return undefined;
    const [name] = parts.slice(-own);
    const id = name.length > 40 || /^[0-9a-f-]{16,}$/.test(name) || (name.length >= 12 && name.replace(/\D/g, "").length > 3);
    return id || !ENDINGS.has(parts.at(-1)) ? "other" : parts.slice(-own).join(".");
  }
  const path = (v) => typeof v === "string" && /^\/[a-z0-9/._-]{0,120}$/.test(v);
  const EVERY = {
    surface: oneOf("site"),
    release: (v) => /^[A-Za-z0-9._-]{1,40}$/.test(v),
    test: oneOf(true),
    ...TAGS,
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
    // After a yes.
    consented: oneOf(true),
    $session_id: (v) => UUID.test(v),
    $process_person_profile: oneOf(false),
    $geoip_disable: oneOf(true),
  };
  const ALLOWED = {
    $pageview: {},
    // A yes to replays: the visit goes on under an id from here. The page was counted when it opened.
    replays_accepted: {},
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
  const written = (name) => (params.get(name) ?? "").trim().toLowerCase().replace(/\s+/g, "-");
  /** The site they came from: the browser says which. `from` is believed only on the way from a page of this site, whose
   * links alone write it (carrying): in any other link it is something its author typed. */
  function cameFrom() {
    try {
      const { origin, hostname } = new URL(document.referrer);
      return site(origin === location.origin ? written("from") : hostname);
    } catch {
      return undefined; // no referrer
    }
  }
  /** The tags as they travel on a link: utm_* and `from`, each only when there is one. */
  const source = {};
  for (const name of UTM) if (TAGS[name](written(name))) source[name] = written(name);
  const named = written("utm_source") || written("ref");
  if (named) source.utm_source = isSource(named) ? named : "other";
  source.from = cameFrom();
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
    // After a yes, sign-up gets the visitor's id too: the cloud takes it off the address, uses it once and forgets it.
    const tags = new URLSearchParams(url.host === APP && answer() === "yes" ? { ...source, vid: visitor().id } : source).toString();
    // By hand: URL would write `?sign-up` as `?sign-up=`.
    return tags && url.origin + url.pathname + (url.search ? `${url.search}&` : "?") + tags + url.hash;
  }

  // ---- The answer about replays ----------------------------------------------------------------------------------------

  const ANSWER = "fleetd-replays"; // "no", or "yes:" and its day
  const VISITOR = "fleetd-visitor"; // after a yes: { id, session, at }
  const DAY = 86_400_000;
  const kept = (name) => {
    try {
      return localStorage.getItem(name);
    } catch {
      return null;
    }
  };
  const never = navigator.globalPrivacyControl === true;
  /** "yes", "no", or undefined when they haven't said, or said yes over a year ago. */
  function answer() {
    if (never) return "no";
    const said = kept(ANSWER);
    if (said === "no") return "no";
    return said?.startsWith("yes:") && Date.now() - Date.parse(said.slice(4)) < 365 * DAY ? "yes" : undefined;
  }
  /** A session's id, as PostHog wants it: a UUID that starts with the time. */
  function timed() {
    const time = Date.now().toString(16).padStart(12, "0");
    return `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}`;
  }
  /** After a yes: this browser's id, and its session, new after half an hour without a sign of it or after a day. */
  function visitor() {
    let v = {};
    try {
      v = JSON.parse(kept(VISITOR)) ?? {};
    } catch {}
    const now = Date.now();
    if (!UUID.test(v.id)) v = { id: crypto.randomUUID() };
    v.session = replays?.session() ?? v.session;
    const began = UUID.test(v.session) ? parseInt(v.session.replace("-", "").slice(0, 12), 16) : 0;
    if (!replays && !(now - v.at < DAY / 48 && now - began < DAY)) v.session = timed();
    v.at = now;
    localStorage.setItem(VISITOR, JSON.stringify(v));
    return v;
  }
  /** What replay.js started, once it has. */
  let replays;
  if (answer() !== "yes" && kept(VISITOR)) localStorage.removeItem(VISITOR);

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
    if (!counts) return;
    const known = answer() === "yes" && visitor();
    const own = known ? { consented: true, $session_id: known.session, $raw_user_agent: undefined, $cookieless_mode: undefined } : {};
    const body = { api_key: KEY, event, distinct_id: known ? known.id : "$posthog_cookieless", properties: allowed(event, { ...base, ...own, ...properties }) };
    if (!body.properties) return;
    fetch(known ? "/visit/event" : "/visit/count", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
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
  addEventListener("pageshow", (e) => e.persisted && (settle(), visit()));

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
    .replace(/(["'`“‘])[^"'`“”‘’]+(["'`”’])/g, "$1…$2")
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
        // The page itself goes by its canonical address: a missing one can be called anything, "….js" too.
        filename: /\.js$/.test(url.pathname) && url.pathname !== location.pathname ? url.pathname : page,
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
    if (answer() === "no") return;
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

  // ---- Replays, after a yes --------------------------------------------------------------------------------------------

  const idle = (then) => ("requestIdleCallback" in window ? requestIdleCallback(then, { timeout: 2000 }) : setTimeout(then, 200));
  let loading = false;
  // It starts once per page: after a no and another yes, from the next page on, as someone new.
  let started = false;
  /** Loads the recorder once the page is done with everything else. */
  function record() {
    if (!counts || loading || started || answer() !== "yes") return;
    loading = true;
    idle(async () => {
      try {
        const { start } = await import("/replay.js");
        if (answer() !== "yes") return;
        const properties = { surface: "site", release: RELEASE, consented: true, ...(base.test && { test: true }), $process_person_profile: false, $geoip_disable: true };
        replays = start({ key: KEY, visitor: visitor(), address: base.$current_url, properties });
        started = true;
      } catch {
        // Blocked, or offline: the visit goes on without.
      } finally {
        loading = false;
      }
    });
  }
  function stop() {
    replays?.stop();
    replays = undefined;
    if (kept(VISITOR)) localStorage.removeItem(VISITOR);
  }
  /** Shows the answer on this page's choice, when it has one. */
  let show = () => {};
  /** Brings this page in line with an answer given elsewhere: in another tab, or while the browser kept this page aside. */
  function settle() {
    if (answer() === "yes") record();
    else stop();
    show();
  }
  // Without a key: everything was cleared.
  addEventListener("storage", (e) => (e.key === ANSWER || e.key === null) && settle());

  function say(yes) {
    const before = answer();
    localStorage.setItem(ANSWER, yes ? `yes:${new Date().toISOString().slice(0, 10)}` : "no");
    if (!yes) stop();
    else if (before !== "yes") {
      send("replays_accepted", {}); // now, so that the visit is there under its id even if they leave right away
      record();
    }
  }

  // ---- The choice ------------------------------------------------------------------------------------------------------

  const STYLE = `
.replays{display:flex;align-items:center;justify-content:space-between;gap:14px 32px;overflow:hidden;color:var(--grey);font:400 14px/1.5 var(--sans)}
.replays p{margin:0;max-width:62ch;font-size:inherit;line-height:inherit;letter-spacing:0;color:inherit;text-wrap:pretty}
.replays b{font-weight:500;color:var(--ink)}
.replays a{color:inherit;text-decoration-thickness:1px;text-underline-offset:.22em;text-decoration-color:var(--rule)}
.replays a:hover{text-decoration-color:currentColor}
.replays div{display:flex;gap:8px;flex:none}
.replays button{appearance:none;min-width:72px;margin:0;padding:6px 16px;border:1px solid var(--rule);border-radius:6px;background:none;color:var(--ink);font:500 14px/20px var(--sans);cursor:pointer}
.replays button:hover{background:var(--tone)}
.replays button:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
.replays button[aria-pressed="true"]{background:var(--ink);border-color:var(--ink);color:var(--paper)}
.hero+.offer,.fac+.offer{--gap:clamp(64px,8vw,120px);margin-top:calc(24px - var(--gap));margin-bottom:var(--gap)}
@media (max-width:680px){.replays{flex-direction:column;align-items:stretch}.replays button{flex:1;padding-block:9px}}`;

  function ask(row) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    document.head.append(style);
    row.classList.add("replays");
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "Replays of your visit");
    row.innerHTML = `<p><b>May we replay your visit?</b> We’d see your clicks and scrolling, with all text and pictures blanked out, and recognize this browser next time.${page === "/privacy" ? "" : ' <a href="/privacy#analytics">What we count</a>'}</p><div><button type="button">No</button><button type="button">Yes</button></div>`;
    return [...row.querySelectorAll("button")];
  }
  /** On /privacy: always there, showing the answer so far. */
  function change(row) {
    const buttons = ask(row);
    show = () => buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(answer() === (i ? "yes" : "no"))));
    buttons.forEach((b, i) => b.addEventListener("click", () => (say(i === 1), show())));
    if (never) {
      row.querySelector("p").innerHTML = "<b>Your browser says no for you.</b> It sends Global Privacy Control, so we don’t replay your visit or recognize this browser.";
      row.querySelector("div").remove();
    }
    show();
    row.hidden = false;
  }
  /** On home and pricing: before one of `spots`, in the page's flow and never over it, gone once answered. On home it
   * sits in the gap that home.html's .hero or .fac leaves below itself. */
  function offer(spots) {
    const row = document.createElement("aside");
    const buttons = ask(row);
    row.classList.add("w", "offer");
    show = () => answer() !== undefined && row.remove();
    buttons.forEach((b, i) =>
      b.addEventListener("click", () => {
        say(i === 1);
        const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
        const { height, marginTop, marginBottom } = getComputedStyle(row);
        row.inert = true;
        const shut = row.animate([{ height, marginBottom, opacity: 1 }, { height: 0, marginBottom: `${-parseFloat(marginTop)}px`, opacity: 0 }], { duration: calm ? 0 : 220, easing: "cubic-bezier(.2,0,0,1)" });
        shut.onfinish = () => row.remove();
      }),
    );
    // The first spot that isn't on screen yet: above it, it would push down what they are reading.
    for (const spot of spots) {
      spot.before(row);
      if (row.getBoundingClientRect().top >= innerHeight) return;
    }
    row.remove();
  }

  record();
  let works = false;
  try {
    localStorage.getItem(ANSWER);
    works = !/bot\b|crawl|spider/i.test(agent);
  } catch {}
  const row = document.querySelector("[data-replays]");
  const spots = { "/": ".fac, .fac + section, .foot", "/pricing": ".foot" }[page];
  if (works && row) change(row);
  else if (works && spots && answer() === undefined) idle(() => answer() === undefined && offer(document.querySelectorAll(spots)));
})();
