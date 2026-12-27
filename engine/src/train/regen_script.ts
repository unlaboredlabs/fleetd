// The hub's regeneration rules and script (its hub/train/regen.ts, which the package doesn't export: it imports the
// hub's Train), copied as they are there, with nothing of the hub's process in them: `.fleetd/regenerate.json`'s shape
// and limits, the migrations that sort too early, the script a node runs, and how its output is read. When the
// hub's changes, it is copied here again (./regen.ts uses it). Its config's 10 minutes are ./files.ts's
// TTL_MS, the same.

/** What a node command ended with (the hub's train/host.ts `NodeRun`): no exit code when it ran out of time. */
export type NodeRun = { exitCode?: number; outputTail: string };

/** Where a repo says how its generated files are made, on its base branch. */
export const CONFIG_PATH = ".fleetd/regenerate.json";
const MAX_MINUTES = 120;
const DEFAULT_MINUTES = 30;
export const GIT_TIMEOUT_SEC = 300;
/** The most paths and commands together, so the script's argv stays within a node command's 64 entries. */
const ENTRIES_MAX = 47;
const SAID = "fleetd-regenerate: ";
export const REFUSED = 3;

/** `.fleetd/regenerate.json`. */
export type Regenerate = { generated: string[]; run: string[]; migrations?: string; timeoutMinutes?: number };

/** The config in `text`, or why it can't be used (thrown). */
export function parseRegenerate(text: string): Regenerate {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new Error(`${CONFIG_PATH}: ${(e as Error).message}`);
  }
  const o = v as Record<string, unknown>;
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error(`${CONFIG_PATH}: expected an object`);
  for (const k of Object.keys(o)) {
    if (!["generated", "run", "migrations", "timeoutMinutes"].includes(k)) throw new Error(`${CONFIG_PATH}: unknown field \`${k}\``);
  }
  const strings = (k: string) => {
    const x = o[k];
    if (!Array.isArray(x) || !x.every((s) => typeof s === "string")) throw new Error(`${CONFIG_PATH}: \`${k}\` is a list of strings`);
    return x as string[];
  };
  const config: Regenerate = { generated: strings("generated"), run: strings("run") };
  if (o.migrations != null) {
    if (typeof o.migrations !== "string") throw new Error(`${CONFIG_PATH}: \`migrations\` is a path`);
    config.migrations = o.migrations;
  }
  if (o.timeoutMinutes != null) {
    if (typeof o.timeoutMinutes !== "number" || !Number.isInteger(o.timeoutMinutes) || o.timeoutMinutes < 0) {
      throw new Error(`${CONFIG_PATH}: timeoutMinutes is a number of minutes`);
    }
    config.timeoutMinutes = o.timeoutMinutes;
  }
  const pathOk = (p: string) => p !== "" && !p.startsWith("/") && !p.includes("\n") && !p.split("/").some((part) => part === ".." || part === ".");
  const bad = [...config.generated, ...(config.migrations !== undefined ? [config.migrations] : [])].find((p) => !pathOk(p));
  if (bad !== undefined) throw new Error(`${CONFIG_PATH}: \`${bad}\` is not a path inside the repo`);
  if (config.run.some((c) => c.trim() === "" || c.includes("\n"))) throw new Error(`${CONFIG_PATH}: each command is one line`);
  if (config.generated.length + config.run.length > ENTRIES_MAX) throw new Error(`${CONFIG_PATH}: at most ${ENTRIES_MAX} paths and commands together`);
  if (config.timeoutMinutes !== undefined && (config.timeoutMinutes < 1 || config.timeoutMinutes > MAX_MINUTES)) {
    throw new Error(`${CONFIG_PATH}: timeoutMinutes is 1-${MAX_MINUTES}`);
  }
  return config;
}

export const timeoutSec = (c: Regenerate) => (c.timeoutMinutes ?? DEFAULT_MINUTES) * 60;

/** The migrations `added` (paths) that sort at or before the newest of `onBase` (file names). */
export function earlyMigrations(c: Regenerate, added: string[], onBase: string[]): string[] {
  if (c.migrations === undefined) return [];
  const dir = `${c.migrations.replace(/\/+$/, "")}/`;
  const stamp = (name: string) => {
    const s = name.split("_")[0] ?? "";
    return /^\d+$/.test(s) ? Number(s) : undefined;
  };
  const stamps = onBase.map(stamp).filter((s): s is number => s !== undefined);
  if (stamps.length === 0) return [];
  const newest = Math.max(...stamps);
  return added
    .filter((p) => p.startsWith(dir))
    .map((p) => p.slice(dir.length))
    .filter((name) => !name.includes("/") && name.endsWith(".sql"))
    .filter((name) => {
      const s = stamp(name);
      return s !== undefined && s <= newest;
    });
}

/** The script a regeneration runs on the node (the hub's `SCRIPT`, word for word). */
const SCRIPT = `set -u
repo=$1 base=$2 head=$3 title=$4 migrations=$5 n=$6
shift 6
paths=
i=0
while [ "$i" -lt "$n" ]; do
  paths="$paths$1
"
  shift
  i=$((i + 1))
done
say() { printf 'fleetd-regenerate: %s\\n' "$*"; }
refuse() { say "$*"; exit 3; }
generated() {
  printf '%s' "$paths" | {
    while IFS= read -r p; do
      case "$p" in
        */) case "$1" in "$p"*) exit 0 ;; esac ;;
        *) [ "$1" = "$p" ] && exit 0 ;;
      esac
    done
    exit 1
  }
}
g() {
  git -c user.name="fleetd merge train" -c user.email=train@fleetd.invalid -c commit.gpgsign=false \\
    -c core.hooksPath=/dev/null "$@"
}
run_all() {
  for c in "$@"; do
    sh -c "$c" >"$tmp/run" 2>&1
    case $? in
      0) ;;
      127) refuse "\\\`$c\\\` needs a program that is not on this node's PATH ($PATH), which its agent sessions get too: $(tail -n 1 "$tmp/run")" ;;
      *) refuse "\\\`$c\\\` failed: $(tail -n 3 "$tmp/run" | tr '\\n' ' ')" ;;
    esac
  done
}
onto=refs/remotes/origin/$base
git cat-file -e "$head^{commit}" 2>/dev/null || refuse "the PR's head \${head} is not in the checkout"
git rev-parse -q --verify "$onto" >/dev/null || refuse "origin/$base is not in the checkout"
root=$(pwd)
FLEETD_REGENERATE_CACHE=\${FLEETD_NODE_HOME:-$HOME/.fleetd/node}/cache/regenerate/$(printf '%s' "$repo" | tr '/' '-')
export FLEETD_REGENERATE_CACHE
mkdir -p "$FLEETD_REGENERATE_CACHE" || refuse "no cache directory at $FLEETD_REGENERATE_CACHE"
tmp=$(mktemp -d) || refuse "no scratch directory"
work=$tmp/tree
export CARGO_HOME="\${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="\${RUSTUP_HOME:-$HOME/.rustup}"
export npm_config_cache="$FLEETD_REGENERATE_CACHE/npm"
mkdir -p "$tmp/home" && export HOME="$tmp/home"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=false SSH_ASKPASS=false
export GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0= \\
  GIT_CONFIG_KEY_1=core.hooksPath GIT_CONFIG_VALUE_1=/dev/null GIT_CONFIG_KEY_2=rerere.enabled GIT_CONFIG_VALUE_2=false
unset SSH_AUTH_SOCK GIT_SSH_COMMAND GIT_SSH
trap 'cd "$root"; git worktree remove --force "$work" >/dev/null 2>&1; git worktree prune; rm -rf "$tmp"' EXIT
git worktree add -q --detach "$work" "$head" >"$tmp/log" 2>&1 || refuse "no scratch worktree: $(tail -n 1 "$tmp/log")"
cd "$work" || refuse "no scratch worktree"

# Conflicts in generated files take the base's side (stage 2, the side being built on); any other is the author's.
take_base() {
  git diff --name-only --diff-filter=U >"$tmp/conflicted"
  [ -s "$tmp/conflicted" ] || refuse "$1: $(tail -n 1 "$tmp/log")"
  while IFS= read -r f; do
    generated "$f" || refuse "it conflicts with $base in $f, which is not a generated file"
    if git cat-file -e ":2:$f" 2>/dev/null; then
      git checkout -q --ours -- "$f" && git add -- "$f"
    else
      git rm -q -- "$f"
    fi || refuse "the conflict in $f could not be taken from $base"
  done <"$tmp/conflicted"
}
# A branch that merged others goes on as one commit: an old merged-in commit may no longer replay on its own though the
# branch as a whole merges, and its changes are what the train squashes onto the base anyway.
if [ -n "$(git rev-list --merges -n 1 "$onto..HEAD")" ]; then
  git checkout -q --detach "$onto" >"$tmp/log" 2>&1 || refuse "origin/$base could not be checked out: $(tail -n 1 "$tmp/log")"
  g merge -q --squash "$head" >"$tmp/log" 2>&1 || take_base "the merge with origin/$base stopped"
  if ! git diff --cached --quiet; then
    { printf '%s\\n\\n' "$title"; git log --reverse --no-merges --format='* %B' "$onto..$head"; } >"$tmp/message"
    g commit -q -F "$tmp/message" || refuse "the PR's changes could not be committed on $base"
  fi
elif ! g rebase -q "$onto" >"$tmp/log" 2>&1; then
  steps=0
  while :; do
    steps=$((steps + 1))
    [ "$steps" -le 1000 ] || refuse "the rebase onto origin/$base did not finish"
    take_base "the rebase onto origin/$base stopped"
    if git diff --cached --quiet; then
      g rebase --skip >"$tmp/log" 2>&1 && break
    else
      GIT_EDITOR=true g rebase --continue >"$tmp/log" 2>&1 && break
    fi
  done
fi

if [ -n "$migrations" ]; then
  dir=\${migrations%/}
  last=$(git ls-tree --name-only "$onto" -- "$dir/" | sed 's|.*/||' | cut -d_ -f1 | grep -E '^[0-9]+$' | sort -n | tail -n 1)
  added=$(git diff --name-only --no-renames --diff-filter=A "$onto" HEAD -- "$dir/" | grep -E '/[0-9]+_[^/]*\\.sql$' | sort)
  # A migration the base already has is never added a second time. A stacked PR's branch still carries the commits of
  # the PR below it, which the base took squashed, often under a name the train gave it to sort late, so the rebase
  # replays its migration as a new file: one with the same content as the base's goes, and one named as a migration the
  # base took since the branch forked, but different, is the author's to sort out. Only what is left is renamed.
  fork=$(git merge-base "$onto" "$head" 2>/dev/null) || fork=
  landed=
  [ -z "$fork" ] || landed=$(git diff --name-only --no-renames --diff-filter=A "$fork" "$onto" -- "$dir/" | sed 's|.*/||')
  kept= dropped=
  for f in $added; do
    name=\${f##*/}
    blob=$(git rev-parse "HEAD:$f") || refuse "$name could not be read"
    same=$(git ls-tree "$onto" -- "$dir/" | awk -v b="$blob" '$3 == b { sub(/.*\\//, "", $4); print $4; exit }')
    if [ -n "$same" ]; then
      g rm -q -- "$f" || refuse "$name could not be removed"
      say "dropped $name: $base already has it as $same"
      dropped=1
      continue
    fi
    for l in $landed; do
      [ "\${l#*_}" = "\${name#*_}" ] && refuse "it adds $name, named as $l, which $base took since the branch forked but with other content: drop the copy from the branch, or give a new migration a name of its own"
    done
    kept="$kept$f
"
  done
  if [ -n "$dropped" ]; then
    g commit -q -m "Drop the migrations $base already has (fleetd merge train)" || refuse "the drop could not be committed"
  fi
  added=$kept
  early=
  for f in $added; do
    s=\${f##*/}
    [ -n "$last" ] && [ "\${s%%_*}" -le "$last" ] && early=1
  done
  if [ -n "$early" ]; then
    stamp=$(date -u +%Y%m%d%H%M)
    [ "$stamp" -gt "$last" ] || stamp=$((last + 1))
    for f in $added; do
      name=\${f##*/}
      git mv -- "$f" "$dir/\${stamp}_\${name#*_}" || refuse "$name could not be renamed"
      say "renamed $name to \${stamp}_\${name#*_}"
      stamp=$((stamp + 1))
    done
    g commit -q -m "Rename the migrations to sort after $base's (fleetd merge train)" || refuse "the rename could not be committed"
  fi
fi

run_all "$@"
{ git diff --name-only --no-renames HEAD; git ls-files --others --exclude-standard; } >"$tmp/changed"
while IFS= read -r f; do
  generated "$f" || refuse "regenerating changed $f, which is not a generated file"
done <"$tmp/changed"
git add -A || refuse "the regenerated files could not be staged"
if ! git diff --cached --quiet; then
  g commit -q -m "Regenerate the generated files on $base (fleetd merge train)" || refuse "the regenerated files could not be committed"
fi
run_all "$@"
again=$(git status --porcelain --untracked-files=all | head -n 3 | tr '\\n' ' ')
[ -z "$again" ] || refuse "running the commands again changed \${again}so they are not deterministic"
say "done $(git rev-parse HEAD)"
`;

/** The command the node runs for a regeneration: the script under `sh`, with the head to rebase and the config. */
export function scriptArgv(repo: string, base: string, head: string, title: string, config: Regenerate): string[] {
  return ["sh", "-c", SCRIPT, "fleetd-regenerate", repo, base, head, title, config.migrations ?? "", String(config.generated.length), ...config.generated, ...config.run];
}

/** What a node command's output says: its last `fleetd-regenerate:` line, else its last line. */
export function said(run: NodeRun): string {
  const lines = run.outputTail.split("\n").map((l) => l.trim());
  const ours = [...lines].reverse().find((l) => l.startsWith(SAID));
  const text = ours !== undefined ? ours.slice(SAID.length) : ([...lines].reverse().find((l) => l !== "") ?? "no output");
  return [...text].slice(0, 500).join("");
}

