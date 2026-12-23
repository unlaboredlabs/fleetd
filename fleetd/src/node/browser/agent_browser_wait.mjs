// Run only for a standalone wait. 0.45.1 labels a single 30s CDP timeout followed by a missed 3s renderer
// probe page_wedged, even when the wait has minutes left. Both limits are compiled into the release.
const { spawnSync } = require("node:child_process");
const [, binary, ...args] = process.argv;
let index = args.indexOf("--timeout");
const budget = Number(index < 0 ? process.env.AGENT_BROWSER_DEFAULT_TIMEOUT : args[index + 1]);
const deadline = performance.now() + budget;

// An arbitrary --fn can submit a form. Recognize only simple boolean combinations of DOM reads and
// comparisons with literals. Quotes inside a selector stay data. Leave every other script to the CLI.
function readOnly(expression) {
  const tokens = expression.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  const reads = /document\.querySelector\(""\)|document\.body|document\.readyState|\.textContent|\.innerText|\.includes\(""\)|""|true|false|\bnull\b|[()\s]|&&|\|\||[!=]==?|!/g;
  return tokens.replace(reads, "") === "";
}

function canResume() {
  if (!Number.isSafeInteger(budget) || budget <= 30000) return false;
  const wait = args.filter((arg, i) => arg !== "--json" && (index < 0 || (i !== index && i !== index + 1)));
  const [, kind, value, state] = wait;
  if (kind === "--fn" || kind === "-f") return wait.length === 3 && readOnly(value);
  if (["--text", "-t", "--url", "-u"].includes(kind)) return wait.length === 3;
  if (!kind || /^(-|\d+$)/.test(kind)) return false;
  return wait.length === 2 || (wait.length === 4 && value === "--state" && ["visible", "hidden", "attached", "detached"].includes(state));
}

function wedged(result) {
  if (result.status !== 1) return false;
  if (/^(?:\x1b\[31m)?✗(?:\x1b\[0m)? page_wedged:/m.test(result.stderr)) return true;
  try {
    return JSON.parse(result.stdout).code === "page_wedged";
  } catch {
    return false;
  }
}

const retry = canResume();
const run = () => spawnSync(binary, args, retry ? { maxBuffer: Infinity } : { stdio: "inherit" });
let result = run();
while (retry && wedged(result)) {
  // wait --url * evaluates location.href, even in a sealed session. A tab listing can answer for a frozen
  // renderer. Bound the probe itself so a real hang keeps its original error without a second 30s wait.
  const ms = Math.min(750, Math.floor(deadline - performance.now()));
  if (ms <= 0) break;
  const probe = spawnSync(binary, ["wait", "--url", "*", "--timeout", String(ms)], { timeout: ms, stdio: "ignore" });
  if (probe.status !== 0) break;
  const left = Math.floor(deadline - performance.now());
  if (left <= 0) break;
  if (index < 0) index = args.push("--timeout") - 1;
  args[index + 1] = String(left);
  result = run();
}
if (result.error) throw result.error;
if (retry) {
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
}
process.exitCode = result.status ?? 1;
