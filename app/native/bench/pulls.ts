/**
 * Made-up pull requests in every state, their changes and 90 days of merged ones, as a fixture both apps read: today's
 * app's reviews-council one with its `pr_*` and `changes_list` answers replaced. `bun bench/pulls.ts <file>`; the scenes
 * read it from `FLEETD_FIXTURE`, today's app from the folder in `FLEETD_FIXTURE_DIR`.
 */
type Any = Record<string, any>;

const PAGE = 200;
const HEAD = "a".repeat(40);
const REPO = "acme/storefront";

/** A file's lines as `pr_diff` has them, from `+`, `-`, ` ` and `@` lines. */
const lines = (text: readonly string[], old = 1, fresh = 1): Any[] => {
  let [o, n] = [old, fresh];
  return text.map((line) => {
    const words = line.slice(1);
    if (line.startsWith("@")) {
      const at = /-(\d+)[^+]*\+(\d+)[^@]*@@ ?(.*)/u.exec(line);
      [o, n] = [Number(at?.[1] ?? o), Number(at?.[2] ?? n)];
      return { kind: "hunk", old: o, new: n, text: at?.[3] ?? "" };
    }
    if (line.startsWith("+")) return { kind: "add", new: n++, text: words };
    if (line.startsWith("-")) return { kind: "del", old: o++, text: words };
    return { kind: "context", old: o++, new: n++, text: words };
  });
};

const TAX = `@@ -12,9 +12,22 @@ import { rateFor } from "./rates";
 export interface Order {
   readonly lines: readonly Line[];
   readonly country: string;
-  readonly giftCard?: number;
+  /** What is left on the card, in cents. */
+  readonly giftCard?: Cents;
 }
 
-export const taxOf = (order: Order): number => {
-  const total = order.lines.reduce((sum, line) => sum + line.price * line.count, 0);
-  return total * rateFor(order.country);
+/** Gift cards come off the order before its tax, as the tax office requires: a card is money, not a discount. */
+export const taxOf = (order: Order): Cents => {
+  const total = order.lines.reduce((sum, line) => sum + line.price * line.count, 0);
+  const card = Math.min(order.giftCard ?? 0, total);
+  if (card > 0) log.info("gift card taken off before tax", { country: order.country, card, total, left: total - card, rate: rateFor(order.country) });
+  return Math.round((total - card) * rateFor(order.country));
 };
@@ -57,6 +70,7 @@ export const receipt = (order: Order): Receipt => {
   const tax = taxOf(order);
   return {
     lines: order.lines.map(shown),
+    giftCard: order.giftCard === undefined ? undefined : -Math.min(order.giftCard, total(order)),
     tax,
     total: total(order) + tax,
   };`.split("\n");

const CSS = `@@ -4,7 +4,7 @@ .summary {
   display: grid;
   gap: 12px;
   padding: 16px;
-  color: #333;
+  color: var(--text);
 }
 
 .giftCard {`.split("\n");

const DOC = ["@@ -0,0 +1,9 @@", "+# Gift cards and tax", "+", "+A gift card is a way to pay, so it never lowers the price of what is bought. It lowers **what is taxed**:", "+", "+1. add up the lines", "+2. take the card off, never below zero", "+3. work out the tax of what is left", "+", "+See [the tax office's page](https://example.com/tax) for the rule."];

/** A long file as a real change leaves it: hunks of a few lines each, some of one kind only, some lines long. */
const long = (count: number, seed: number): string[] => {
  const out: string[] = [];
  let [n, x] = [1, seed];
  const next = (most: number) => (x = (x * 1103515245 + 12345) % 2147483648) % most;
  while (out.length < count) {
    out.push(`@@ -${n},24 +${n},26 @@ export const price${n} = (line: Line): Cents => {`);
    const size = 12 + next(40);
    for (let i = 0; i < size && out.length < count; i++, n++) {
      const pick = next(10);
      const indent = "  ".repeat(1 + (i % 3));
      if (pick < 5) out.push(` ${indent}const line${n} = lines.filter((l) => l.country === "NL" && l.count > ${next(9)});`);
      else if (pick < 8) {
        out.push(`-${indent}total += line${n}.price * ${next(100)} / 100;`, `+${indent}total += cents(line${n}.price, ${next(100)}); // whole cents, rounded once`);
      } else out.push(`+${indent}if (total${n} !== undefined) return format(total${n}, { currency: "EUR", locale: shopper.locale ?? "nl-NL", rounding: ${next(5)}, note: \`line \${String(${n})} of the order\` });`);
    }
  }
  return out.slice(0, count);
};

interface Changed {
  readonly path: string;
  readonly was?: string;
  readonly status: string;
  readonly text?: readonly string[];
}
const small: Changed[] = [
  { path: "src/tax/apply.ts", status: "modified", text: TAX },
  { path: "src/checkout/summary.module.css", status: "modified", text: CSS },
  { path: "docs/gift-cards.md", status: "added", text: DOC },
  { path: "src/tax/rounding.ts", was: "src/money/rounding.ts", status: "renamed", text: [] },
  { path: "src/tax/legacyGiftCards.ts", status: "removed", text: long(46, 3).map((l) => (l.startsWith("@") ? "@@ -1,45 +0,0 @@" : `-${l.slice(1)}`)) },
  { path: "public/gift-card.png", status: "added" },
];
const large: Changed[] = [
  { path: "src/prices/every.ts", status: "modified", text: long(20_000, 11) },
  ...Array.from({ length: 47 }, (_, i) => ({ path: `src/prices/by-country/${["nl", "de", "fr", "be"][i % 4]}/part${String(i)}.ts`, status: "modified", text: long(40 + ((i * 37) % 300), i + 1) })),
];
const count = (f: Changed, sign: string) => (f.text ?? []).filter((l) => l.startsWith(sign)).length;

export const pulls = async (to: string): Promise<void> => {
  const fixture = await Bun.file(`${import.meta.dir}/../../desktop/fixtures/reviews-council.json`).json();
  const now = Date.parse(fixture.now);
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const kept = fixture.calls.filter((c: Any) => !/^(pr_|changes_list|agents_list|review_)/u.test(c.tool));
  const given = (tool: string, number?: number) => fixture.calls.find((c: Any) => c.tool === tool && (number === undefined || c.input.number === number)).outcome.output;
  const list = given("pr_list");
  const projectRef = fixture.calls.find((c: Any) => c.tool === "pr_list").input.projectRef;

  const row = (number: number, title: string, minutes: number, more: Any = {}): Any => ({
    repo: REPO,
    number,
    url: `https://github.com/${REPO}/pull/${String(number)}`,
    title,
    branch: `fleetd/${title.toLowerCase().replaceAll(/[^a-z]+/gu, "-").slice(0, 30)}`,
    state: "open",
    author: { role: "implementer", profile: "high", title, login: "acme-fleet" },
    review: { state: "approved", done: 1, needed: 1 },
    checks: { state: "passing", passed: 6, failed: 0, pending: 0 },
    createdAt: ago(minutes + 95),
    updatedAt: ago(minutes),
    ...more,
  });
  const queue = (number: number, state: string, more: Any = {}) => ({ changeId: `X${String(number)}`, length: 3, state, ...more });
  const pending = { state: "pending", passed: 4, failed: 0, pending: 2 };
  const failing = { state: "failing", passed: 5, failed: 1, pending: 0 };
  const open = [
    row(240, "Every price in whole cents", 1, { queue: queue(240, "ready", { position: 2 }), urgent: true }),
    row(229, "Search filters by price range", 2, { checks: pending, queue: queue(229, "ci") }),
    row(233, "The iPhone app picks up the saved cart", 3, { checks: pending, queue: queue(233, "ci") }),
    ...list.prs.map((r: Any) => ({ ...r, council: given("pr_get", r.number).pr.council })),
    row(234, "Search suggests as you type, in every language the shop speaks, without a wait on a slow phone", 26, {
      checks: failing,
      review: { state: "pending", done: 0, needed: 1 },
      queue: queue(234, "ci_failed", { reason: "unit tests failed twice on the merged tree" }),
    }),
    row(235, "Rotate the payment keys", 44, { queue: queue(235, "ready", { heldFor: "person", reason: "A person merges changes to payments.", mergeRule: "Payments are merged by a person." }) }),
    row(236, "Bump the icon set", 130, { author: { login: "maria-k" }, state: "draft", checks: undefined, review: { state: "none", done: 0, needed: 1 } }),
    row(237, "Fewer pictures on the first page", 300, { author: { login: "jonas" }, review: { state: "changes_requested", done: 0, needed: 1, people: 1 } }),
  ];
  const TITLES = ["Product pages lazy-load their reviews", "Receipts show the shop's address", "The cart keeps its order", "Faster search on a slow phone", "Stock counts update by themselves", "Colours of the sale page", "Fix the back button in checkout", "Send the parcel's link by mail"];
  const done = Array.from({ length: 1188 }, (_, i) => {
    const minutes = 60 + i * 109;
    // What came before the shop had a repo of its own is in the old one's.
    const [n, closed, repo] = i < 228 ? [228 - i, i % 17 === 5, REPO] : [1189 - i, i % 17 === 5, "acme/shop"];
    const title = TITLES[i % TITLES.length] as string;
    const more = closed ? { repo, state: "closed", queue: queue(n, "abandoned") } : { repo, state: "merged", mergedAt: ago(minutes), queue: queue(n, "merged") };
    return row(n, title, minutes, more);
  });
  const rows = [...open, ...done];
  const pages = Array.from({ length: Math.ceil(rows.length / 50) }, (_, i) => rows.slice(i * 50, i * 50 + 50));

  const calls: Any[] = [];
  const answers = (tool: string, input: Any, output: Any) => calls.push({ tool, input, outcome: { ok: true, output } });
  // A call's input is matched by its named fields, the first that fits: a page's cursor stands before the bare list.
  for (const [i, prs] of [...pages.entries()].toReversed()) {
    const nextCursor = i + 1 < pages.length ? { nextCursor: `page-${String(i + 1)}` } : {};
    answers("pr_list", { projectRef, ...(i > 0 ? { cursor: `page-${String(i)}` } : {}) }, { at: fixture.now, prs, ...nextCursor });
  }
  for (const state of ["queued", "reviewing", "ready", "rebasing", "ci", "merging"]) {
    const moving = state === "ci" ? [229, 233] : [];
    const changes = moving.map((n) => ({
      changeId: `X${String(n)}`, projectRef, repo: REPO, prNumber: n, prUrl: `https://github.com/${REPO}/pull/${String(n)}`,
      branch: "fleetd/price-filter", headSha: HEAD, state, reviews: [], createdAt: ago(40), updatedAt: ago(4),
    }));
    answers("changes_list", { projectRef, state, limit: 100 }, { changes });
  }

  const models = [
    ["claude-opus-5-6", "Opus 5.6", "claude"], ["claude-sonnet-5-6", "Sonnet 5.6", "claude"], ["gpt-6.3-astra", "GPT-6.3 Astra", "openai"], ["gemini-4-neon", "Gemini 4 Neon", "antigravity"],
  ].map(([id, name, company]) => ({ id, name, company, defaultEffort: "high", efforts: ["low", "medium", "high"] }));
  const check = (name: string, state: string, from: number, took: number): Any => ({
    name, state, startedAt: ago(from), url: `https://github.com/${REPO}/actions`,
    ...(state === "pending" ? {} : { conclusion: state === "passing" ? "success" : "failure", completedAt: new Date(now - from * 60_000 + took * 1000).toISOString() }),
  });
  const steps = (states: string[]) => states.map((to, i) => ({ at: ago(4 + i * 9), from: states[i + 1] ?? "queued", to }));
  const body = "Gift cards come off the order **before** tax is worked out, as the tax office requires.\n\n- `taxOf` takes the card off first, never below zero\n- the receipt shows the card as a line of its own\n- see [the rule](https://example.com/tax)\n\n```ts\nconst card = Math.min(order.giftCard ?? 0, total);\nreturn Math.round((total - card) * rateFor(order.country));\n```\n\nUnsure: whether store credit counts as a gift card.";
  for (const r of open) {
    const files = r.number === 240 ? large : small;
    const was = list.prs.some((p: Any) => p.number === r.number) ? given("pr_get", r.number) : undefined;
    const state = r.checks?.state;
    const names = ["build", "lint", "typecheck", "licenses"].map((n, i) => check(n, "passing", 9, 48 + i * 7));
    const last = state === "failing" ? "failing" : "passing";
    const checks = r.checks === undefined ? [] : [...names, check("unit tests", state === "pending" ? "pending" : last, 9, 194), check("e2e (chromium)", state === "pending" ? "pending" : "passing", 8, 251)];
    const reviews = r.author.login === "jonas"
      ? [{ login: "maria-k", at: ago(200), verdict: "changes_requested", current: true, text: "The hero picture is the page: keep it, and load the *others* later." }]
      : [
          { agent: { role: "reviewer", profile: "high", title: "Reviews the price change" }, at: ago(22), verdict: "approved", current: true, blocking: 0, nonBlocking: 1, text: "Reads well, and the tests cover a card larger than the order.\n\nOne note: `rateFor` is read twice." },
          { agent: { role: "qa", profile: "high", title: "Tries the checkout" }, at: ago(61), verdict: "changes_requested", current: false, blocking: 1, nonBlocking: 0, text: "A gift card larger than the order makes the tax negative: order of €10, card of €50, tax −€8.40." },
        ];
    answers("pr_get", { repo: REPO, number: r.number }, {
      pr: was === undefined ? r : { ...r, council: was.pr.council }, body, baseBranch: "main", headSha: HEAD, checks, reviews: was === undefined ? reviews : [],
      history: r.queue === undefined ? [] : steps([r.queue.state, "ready", "reviewing"].filter((s, i, a) => a.indexOf(s) === i)),
      additions: files.reduce((n, f) => n + count(f, "+"), 0), deletions: files.reduce((n, f) => n + count(f, "-"), 0), changedFiles: files.length,
      reviewAssignment: { headSha: HEAD, revision: "r1", models, reviewers: [{ model: "claude-opus-5-6", effort: "high" }, { model: "gpt-6.3-astra", effort: "high" }] },
      links: { pr: r.url, checks: `${r.url as string}/checks`, files: `${r.url as string}/files` },
    });
    const all = files.map((f) => ({ path: f.path, ...(f.was === undefined ? {} : { previousPath: f.was }), status: f.status, additions: count(f, "+"), deletions: count(f, "-"), ...(f.text === undefined ? {} : { diffLines: f.text.length }) }));
    const most = 30;
    for (let from = Math.floor((all.length - 1) / most) * most; from >= 0; from -= most) {
      const more = from + most < all.length ? { nextOffset: from + most } : {};
      answers("pr_files", { repo: REPO, number: r.number, ...(from > 0 ? { offset: from } : {}) }, { headSha: HEAD, files: all.slice(from, from + most), total: all.length, ...more });
    }
    for (const f of files) {
      const text = lines(f.text ?? []);
      for (let from = 0; from === 0 || from < text.length; from += PAGE) {
        const page = { headSha: HEAD, lines: text.slice(from, from + PAGE), total: text.length, ...(f.text === undefined ? { noDiff: true } : {}) };
        answers("pr_diff", { repo: REPO, number: r.number, path: f.path, offset: from }, page);
      }
    }
  }
  const { agents } = given("agents_list");
  const model = agents.find((a: Any) => a.pr?.number === 232);
  const agent = (title: string, role: string) => ({ ...model, laneId: `task:${title}`, role, title, modelName: "Opus 5.6", projectRef, pr: { ...model.pr, changeId: "X232", repo: REPO, number: 232, url: `https://github.com/${REPO}/pull/232` } });
  answers("agents_list", {}, { agents: [...agents, agent("Gift cards apply before tax", "implementer"), agent("Checks the tax of a gift card", "reviewer")] });
  answers("pr_priority", {}, { urgent: true });
  answers("review_choose", {}, { choice: "round", council: given("pr_get", 232).pr.council });
  answers("review_amend", {}, { next: "" });
  fixture.calls = [...kept, ...calls];
  fixture.name = "pulls";
  await Bun.write(to, JSON.stringify(fixture));
};

if (import.meta.main) await pulls(process.argv[2] ?? "pulls.json");
