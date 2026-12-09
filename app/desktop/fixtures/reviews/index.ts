// The storefront's PRs, each reviewed as one verdict (PrRow.council): #230 small, approved by one model; #231 risky,
// approved by all three after two must-fixes were fixed, with a follow-up and notes; #232 a small fix whose review
// stopped for a person, the same finding back after two fixes while it grew from 41 to 612 lines. qa/designShots.ts
// shoots it for the PR's description.
import { asText, type JsonObject } from "../kit/json.ts";
import { Fixture } from "../kit/fixture.ts";
import { writeChat } from "../kit/chat.ts";
import { defineGroup } from "../kit/group.ts";
import showcase from "../showcase/index.ts";

const REPO = "acme/storefront";
const url = (n: number) => `https://github.com/${REPO}/pull/${String(n)}`;

export default defineGroup({
  fixtures: (base) => {
    const simple = (showcase.fixtures?.(base) ?? []).find((f) => f.name === "showcase-simple");
    if (simple === undefined) throw new Error("showcase-simple is gone");
    const f = Fixture.from(
      simple,
      "reviews-council",
      "The storefront's PRs reviewed as one verdict: one approved by one model, one by all three, one stopped for you.",
    );
    const listed = f.answers("pr_list")[0];
    if (listed === undefined) throw new Error("no pr_list");
    const projectRef = listed.input?.["projectRef"] as JsonObject;
    const ago = (ms: number) => new Date(Date.parse(f.now) - ms).toISOString();
    const min = 60_000;
    const PASSING = { state: "passing", passed: 6, failed: 0, pending: 0 };
    const row = (n: number, title: string, branch: string, queue: JsonObject, review: JsonObject, openedMin: number, council: JsonObject): JsonObject => ({
      repo: REPO,
      number: n,
      url: url(n),
      title,
      branch,
      state: "open",
      author: {
        role: "implementer",
        profile: "high",
        title,
        login: "acme-fleet",
      },
      review,
      checks: PASSING,
      createdAt: ago(openedMin * min),
      updatedAt: ago(2 * min),
      queue: { changeId: `X${String(n)}`, length: 2, ...queue },
      council,
    });
    const OPUS = { company: "Claude", model: "Opus 5.5", verdict: "approved" };
    const NEON = {
      company: "Google Antigravity",
      model: "Gemini 4 Neon",
      verdict: "approved",
    };
    const SOL = {
      company: "OpenAI",
      model: "GPT-6.2 Sol",
      verdict: "approved",
    };
    const at = (path: string, line: number) => ({
      path,
      line,
      at: `${path}:${String(line)}`,
    });
    const c230 = {
      verdict: "approved",
      line: "Approved by Opus 5.5.",
      short: "Approved",
      round: 1,
      rounds: 3,
      lanes: [OPUS],
      findings: [
        {
          bucket: "note",
          claim: "Two words for the pay step in the Dutch copy.",
          ...at("src/i18n/nl/checkout.json", 14),
          by: "Opus 5.5",
        },
      ],
      size: { first: 76, now: 76, budget: 196 },
    };
    const c231 = {
      verdict: "approved",
      line: "Approved by all three.",
      short: "Approved by 3 · 1 follow-up",
      round: 2,
      rounds: 3,
      lanes: [OPUS, NEON, SOL],
      findings: [
        {
          bucket: "must",
          claim: "A stale sign-in showed another shopper’s cart.",
          ...at("src/cart/api.ts", 64),
          by: "Opus 5.5, GPT-6.2 Sol",
          state: "fixed",
          after: "Fixed",
        },
        {
          bucket: "must",
          claim: "Deleting an account mid-checkout left a cart nobody owns.",
          ...at("src/cart/store.ts", 102),
          by: "Proven by a failing test",
          state: "fixed",
          after: "Fixed",
          proof: {
            kind: "test",
            test: "test/cart/store.test.ts › a cart saved while its shopper is deleted",
            url: `https://github.com/${REPO}/blob/fleetd/T61-saved-carts/test/cart/store.test.ts#L60`,
          },
        },
        {
          bucket: "followup",
          claim: "Two tabs saving at once lose a line.",
          ...at("src/cart/store.ts", 88),
          by: "Gemini 4 Neon",
          after: "Cart saves check a version",
        },
        {
          bucket: "note",
          claim: "A guest cart keeps the guest’s prices when merged.",
          ...at("src/cart/merge.ts", 41),
          by: "Opus 5.5, GPT-6.2 Sol",
        },
        {
          bucket: "note",
          claim: "The 404 path logs the cart id.",
          ...at("src/cart/api.ts", 120),
          by: "Opus 5.5",
        },
        {
          bucket: "note",
          claim: "Carts are kept 30 days.",
          ...at("src/cart/store.ts", 15),
          by: "Opus 5.5",
        },
        {
          bucket: "note",
          claim: "A quantity of 0 keeps the line.",
          ...at("src/cart/api.ts", 77),
          by: "GPT-6.2 Sol",
        },
      ],
      size: { first: 352, now: 434, budget: 528 },
    };
    const c232 = {
      verdict: "needs-you",
      line: "Needs you: the same finding is back after two fixes.",
      short: "Needs you · same finding twice",
      round: 3,
      rounds: 3,
      lanes: [{ ...OPUS, verdict: "blocked" }, { ...NEON, verdict: "blocked" }, SOL],
      findings: [
        {
          bucket: "must",
          claim: "A gift card larger than the order makes the tax negative.",
          ...at("src/tax/apply.ts", 57),
          by: "Opus 5.5, Gemini 4 Neon",
          state: "open",
          after: "Back after 2 fixes",
        },
        {
          bucket: "followup",
          claim: "Store credit isn’t taken off before tax.",
          ...at("src/tax/apply.ts", 51),
          by: "Outside the brief",
          after: "Store credit before tax",
        },
        {
          bucket: "note",
          claim: "The rate table is read on every call.",
          ...at("src/tax/rates.ts", 12),
          by: "Opus 5.5",
        },
        {
          bucket: "note",
          claim: "The gift card row isn’t announced to screen readers.",
          ...at("src/checkout/Summary.tsx", 140),
          by: "GPT-6.2 Sol",
        },
      ],
      size: { first: 41, now: 612, budget: 161 },
      ask: {
        why: "It grew from 41 to 612 lines; fixes may add 120.",
        limit: "repeat",
        choices: [
          { id: "split", label: "Split off the extra" },
          { id: "round", label: "One more round" },
          { id: "merge", label: "Merge as is", personOnly: true },
        ],
      },
    };
    const r230 = row(
      230,
      "Checkout buttons in German and Dutch",
      "fleetd/T54-checkout-de-nl",
      { state: "ready", position: 0 },
      { state: "approved", done: 1, needed: 1 },
      40,
      c230,
    );
    const r231 = row(
      231,
      "Carts are saved per shopper",
      "fleetd/T61-saved-carts",
      { state: "ready", position: 1 },
      { state: "approved", done: 1, needed: 1 },
      95,
      c231,
    );
    const r232 = row(
      232,
      "Gift cards apply before tax",
      "fleetd/T62-gift-card-tax",
      { state: "reviewing", heldFor: "review", reason: "needs you: It grew from 41 to 612 lines; fixes may add 120." },
      { state: "changes_requested", done: 0, needed: 1, blocking: 1 },
      180,
      c232,
    );
    f.drop("pr_list");
    f.answer("pr_list", { projectRef }, { at: f.now, prs: [r232, r231, r230] });
    const check = (name: string): JsonObject => ({
      name,
      state: "passing",
      conclusion: "success",
      startedAt: ago(9 * min),
      completedAt: ago(8 * min),
    });
    const checks = ["build", "lint", "typecheck", "unit tests", "e2e (chromium)", "licenses"].map(check);
    // With one verdict on the record, pr_get's reviews are only people's on GitHub: none here.
    const get = (r: JsonObject, body: string, adds: number, dels: number) => {
      const prUrl = asText(r["url"]);
      return f.answer(
        "pr_get",
        { repo: REPO, number: r["number"] as number },
        {
          pr: r,
          body,
          checks,
          reviews: [],
          history: [],
          additions: adds,
          deletions: dels,
          links: {
            pr: prUrl,
            checks: `${prUrl}/checks`,
            files: `${prUrl}/files`,
          },
        },
      );
    };
    f.drop("pr_get");
    get(r230, "The checkout’s pay and back buttons read naturally in German, and checkout gets its Dutch copy.", 64, 12);
    get(r231, "Each shopper’s cart is saved on the server, so it survives a closed tab and a second device.", 388, 46);
    get(r232, "Gift cards come off the order before tax is worked out, as the tax office requires.", 498, 114);

    // The bot page's Safety and Payments rows, so its shots show them as a real bot has them.
    f.answer(
      "project_approvals",
      { ...projectRef, limit: 25 },
      {
        approvals: {
          mode: "checker",
          model: "claude-sonnet-5-5",
          effort: "medium",
          defaults: true,
        },
        log: [],
      },
    );
    f.answer("project_purchases", { ...projectRef }, { purchases: [] });
    const ref = {
      machineId: projectRef["machineId"] as string,
      projectId: projectRef["projectId"] as string,
    };
    const card = (n: number) => ({ v: 1, kind: "pr", repo: REPO, number: n });
    const withCard = (intro: string, n: number) => {
      const b = card(n);
      const text = `${intro}\n\n\`\`\`fleetd-block\n${JSON.stringify(b)}\n\`\`\``;
      return {
        author: "lead" as const,
        text,
        parts: [
          { start: 0, end: intro.length },
          { start: intro.length + 2, end: text.length, block: b },
        ],
      };
    };
    writeChat(f, ref, [
      {
        author: "human",
        text: "Save carts per shopper, and gift cards should apply before tax.",
        minutesAgo: 190,
      },
      {
        author: "lead",
        text: "On it: one writer on the saved carts, one on gift cards and tax.",
        minutesAgo: 189,
      },
      { author: "human", text: "Where are they?", minutesAgo: 3 },
      {
        ...withCard("Saved carts passed review and is next in line.", 231),
        minutesAgo: 2,
      },
      {
        ...withCard("Gift cards and tax needs you: the same finding came back after two fixes, and it grew past its budget.", 232),
        minutesAgo: 2,
      },
      {
        author: "human",
        text: "Have every model review anything that touches tax.",
        minutesAgo: 1,
      },
      {
        author: "lead",
        text: "Done: PRs that touch tax get every model’s review from now on. Saved in storefront’s instructions.",
        minutesAgo: 1,
      },
    ]);
    return [f];
  },
});
