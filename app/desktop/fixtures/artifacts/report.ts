// A Markdown report with every report block (```chart, ```stats, ```heatmap, ```diagram, ```checks) and one bad block
// that shows as a table under its note: what artifacts-report shows in the Artifacts tab.

const weeks = (n: number, last: string): string[] => {
  const end = Date.parse(`${last}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => new Date(end - (n - 1 - i) * 7 * 86_400_000).toISOString().slice(0, 10));
};

const block = (kind: string, spec: unknown): string => `\`\`\`${kind}\n${JSON.stringify(spec, null, 1)}\n\`\`\``;

const X12 = weeks(12, "2026-12-07");
const X8 = X12.slice(4);

const STATS = block("stats", {
  tiles: [
    { label: "Checkouts", value: "48.2K", delta: "+6.1%", note: "vs last week", spark: [38.1, 39.4, 40.2, 39.8, 41.6, 42.9, 42.1, 44.0, 45.3, 45.4, 47.0, 48.2] },
    { label: "p95 latency", value: "182 ms", delta: "−21%", good: "down", note: "since the cache", spark: [262, 258, 249, 251, 247, 240, 236, 231, 214, 197, 189, 182] },
    { label: "Error rate", value: "0.12%", delta: "+0.02 pts", good: "down", note: "budget 0.25%", spark: [0.09, 0.11, 0.1, 0.12, 0.1, 0.09, 0.11, 0.1, 0.1, 0.11, 0.1, 0.12] },
    { label: "Deploys", value: 14, note: "2 rolled back" },
  ],
});

const LATENCY = block("chart", {
  title: "p95 latency by region",
  subtitle: "Weekly, after the price cache landed in week 9",
  chart: "line",
  unit: "ms",
  x: X12,
  series: [
    { name: "us-east", values: [231, 228, 224, 226, 221, 216, 212, 209, 188, 171, 166, 160] },
    { name: "eu-west", values: [262, 258, 249, 251, 247, 240, 236, 231, 214, 197, 189, 182] },
    { name: "ap-south", values: [318, 322, 309, 301, 305, 296, 290, 284, 262, 248, 239, 231] },
  ],
});

const ROUTES = block("chart", {
  title: "Checkouts by payment route",
  chart: "bar",
  stacked: true,
  x: X8,
  series: [
    { name: "Card", values: [24100, 25300, 24800, 26200, 27000, 27100, 28400, 29300] },
    { name: "Wallet", values: [11800, 12300, 12500, 12900, 13400, 13600, 13900, 14100] },
    { name: "Bank transfer", values: [3900, 4000, 4100, 4300, 4600, 4700, 4700, 4800] },
  ],
});

const STEPS = block("chart", {
  title: "Where a checkout's time goes",
  subtitle: "Median milliseconds per step",
  chart: "bar",
  horizontal: true,
  unit: "ms",
  x: ["Payment", "Pricing", "Cart lookup", "Tax", "Auth", "Render"],
  series: [{ name: "Median", values: [96, 41, 22, 14, 6, 3] }],
});

const HIT = block("chart", {
  title: "Price cache hit rate",
  chart: "area",
  unit: "%",
  x: X12.slice(8),
  series: [{ name: "Hit rate", values: [71.4, 88.2, 93.6, 95.1] }],
});

const HOURS = ["00", "02", "04", "06", "08", "10", "12", "14", "16", "18", "20", "22"];
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const ERRORS = block("heatmap", {
  title: "Failed checkouts by hour",
  subtitle: "Count per two hours, UTC, last week",
  rows: DAYS,
  columns: HOURS,
  values: DAYS.map((_, d) => HOURS.map((_, h) => Math.round((d >= 5 ? 6 : 10) + 30 * Math.exp(-((h - 7.5) ** 2) / 6) + (d === 2 && h === 9 ? 38 : 0) + ((d * 7 + h * 3) % 5)))),
  low: "Few",
  high: "Many",
});

const FLOW = block("diagram", {
  title: "How a checkout flows",
  subtitle: "The price cache sits in front of the pricing service since week 9",
  nodes: [
    { id: "web", label: "Storefront", sub: "Next.js on the edge", group: "Edge" },
    { id: "api", label: "Checkout API", sub: "Go · 6 pods", group: "Core", highlight: true },
    { id: "cache", label: "Price cache", sub: "Redis · 95% hits", group: "Core", highlight: true },
    { id: "pricing", label: "Pricing", sub: "rules engine", group: "Core" },
    { id: "pay", label: "Payments", sub: "card, wallet, bank", group: "Partners" },
    { id: "db", label: "Orders DB", sub: "Postgres 17", group: "Core" },
  ],
  edges: [
    { from: "web", to: "api", label: "POST /checkout" },
    { from: "api", to: "cache", label: "price" },
    { from: "cache", to: "pricing", label: "miss" },
    { from: "api", to: "pay", label: "charge" },
    { from: "api", to: "db" },
  ],
});

const CHECKS = block("checks", {
  title: "Release checks",
  items: [
    { label: "Unit and integration tests", status: "pass" },
    { label: "Price cache invalidates on a rule change", status: "pass" },
    { label: "p95 under 250 ms in every region", status: "pass" },
    { label: "Error rate under budget", status: "pass" },
    { label: "Load test at 3× peak", status: "warn", note: "ap-south p99 reached 610 ms" },
    { label: "Rollback drill", status: "pass" },
    { label: "Bank transfer retries are idempotent", status: "fail", note: "a retry after a timeout charged twice in staging" },
    { label: "Dashboards and alerts updated", status: "pass" },
  ],
});

// A chart whose series is one value short: it shows as a table under its note.
const BAD = block("chart", {
  title: "Refunds by reason",
  chart: "bar",
  x: ["Damaged", "Late", "Wrong size", "Changed mind"],
  series: [{ name: "Refunds", values: [182, 141, 96] }],
});

export const REPORT_MD = `# Checkout: week 49

The price cache cut p95 latency by a fifth in every region, and errors stayed under budget all week. One release check
failed: bank transfer retries aren't idempotent yet.

${STATS}

## Latency

${LATENCY}

${HIT}

## Volume

${ROUTES}

${STEPS}

## Errors

Failures follow the morning peak; Wednesday's spike at 18:00 was the pricing deploy that was rolled back.

${ERRORS}

## Architecture

${FLOW}

## Release

${CHECKS}

## Refunds

${BAD}
`;
