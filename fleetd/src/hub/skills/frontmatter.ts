// A SKILL.md's rules: its frontmatter, its description, its checks.

export const SKILL_FILE = "SKILL.md";
export const SKILL_TEXT_CAP = 64_000;
export const DESCRIPTION_CAP = 1_024;
export const SKILL_FILES_CAP = 64;
export const SKILL_BYTES_CAP = 512 * 1024;
export const SCOPE_CAP = 200;
export const SKILL_VERSIONS_KEPT = 100;
export const WHY_CAP = 300;

export const isSkillName = (s: string) => s.length <= 64 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s);

export type Frontmatter = { name?: string; description?: string };

/** Exact Unicode code-point count (`[...text].length`) without allocating an array. */
export function codePointLength(text: string): number {
  if (!/[\uD800-\uDFFF]/.test(text)) return text.length;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const n = text.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

/** Clips `text` to at most `cap` Unicode code points (`[...text].slice(0, cap).join("")`). */
export function clipCodePoints(text: string, cap: number): string {
  if (text.length <= cap) return text;
  if (!/[\uD800-\uDFFF]/.test(text)) return text.slice(0, cap);
  let count = 0;
  let i = 0;
  while (i < text.length && count < cap) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const n = text.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) i++;
    }
    i++;
    count++;
  }
  return text.slice(0, i);
}

function unquote(value: string): string {
  const first = value.charCodeAt(0);
  if (value.length >= 2 && (first === 34 || first === 39) && value.charCodeAt(value.length - 1) === first) {
    const inner = value.slice(1, -1);
    return first === 39 ? inner.replaceAll("''", "'") : inner.replaceAll('\\"', '"').replaceAll("\\\\", "\\");
  }
  // A plain scalar ends at a comment.
  const comment = value.indexOf(" #");
  return (comment >= 0 ? value.slice(0, comment) : value).trim();
}

/** The `name` and `description` of a SKILL.md's YAML frontmatter: plain, quoted and block (`>`, `|`) scalars. */
export function frontmatter(raw: string): Frontmatter {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const len = text.length;
  let nl = text.indexOf("\n");
  const firstEnd = nl < 0 ? len : nl > 0 && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
  if (text.slice(0, firstEnd).trimEnd() !== "---") return {};
  if (nl < 0) return {};

  const block: string[] = [];
  let pos = nl + 1;
  while (pos < len) {
    nl = text.indexOf("\n", pos);
    const end = nl < 0 ? len : nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    const line = text.slice(pos, end);
    if (line.trimEnd() === "---") break;
    block.push(line);
    if (nl < 0) break;
    pos = nl + 1;
  }

  const out: Frontmatter = {};
  let i = 0;
  while (i < block.length) {
    const line = block[i] as string;
    i++;
    if (line.startsWith(" ") || line.startsWith("\t")) continue;
    const at = line.indexOf(":");
    if (at < 0) continue;
    const key = line.slice(0, at).trim();
    let value = line.slice(at + 1).trim();
    if (value.startsWith(">") || value.startsWith("|")) {
      const folded = value.startsWith(">");
      const parts: string[] = [];
      while (i < block.length && ((block[i] as string).startsWith(" ") || (block[i] as string).startsWith("\t") || !(block[i] as string).trim())) {
        const trimmed = (block[i] as string).trim();
        if (trimmed) parts.push(trimmed);
        i++;
      }
      value = parts.join(folded ? " " : "\n");
    } else value = unquote(value);
    if (key === "name") out.name = value;
    else if (key === "description") out.description = value;
  }
  return out;
}

/** The description a listing shows: the frontmatter's, at most DESCRIPTION_CAP characters, on one line. */
export function descriptionOf(text: string): string {
  const desc = frontmatter(text).description;
  if (!desc) return "";
  const collapsed = desc.trim().replace(/\s+/gu, " ");
  return clipCodePoints(collapsed, DESCRIPTION_CAP);
}

/** What is wrong with `text` as the SKILL.md of a skill called `name`, or undefined. */
export function checkSkillMd(name: string, text: string): string | undefined {
  if (codePointLength(text) > SKILL_TEXT_CAP) return `SKILL.md is past its cap of ${SKILL_TEXT_CAP} characters.`;
  const front = frontmatter(text);
  if (front.name === undefined && front.description === undefined && !text.trimStart().startsWith("---")) {
    return "SKILL.md starts with frontmatter: ---, name and description, ---.";
  }
  if (front.name !== undefined && front.name !== name) return `The frontmatter names it ${front.name}, and its folder is ${name}: they must match.`;
  const d = front.description?.trim();
  if (!d) return "The frontmatter needs a description: what the skill does and when to use it.";
  if (codePointLength(d) > DESCRIPTION_CAP) return `The description is past its cap of ${DESCRIPTION_CAP} characters.`;
  return undefined;
}

/** A new skill's SKILL.md, which the app's New starts from. */
export const template = (name: string) =>
  `---\nname: ${name}\ndescription: What this skill does, and when an agent should use it.\n---\n\n# ${name}\n\nSteps the agent follows, in order.\n`;
