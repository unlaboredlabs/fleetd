// What the review measurement reads from GitHub (escapes_store.ts): merged PRs' titles, bodies and files, and files'
// text at given commits, many to one GraphQL call. Every value goes in as a variable, never into the query's text.
import { nameOf, ownerOf } from "../../shared/git_host.ts";
import type { GhRunner } from "./github.ts";

/** A merged PR's text and the files it changed (the first `MAX_FILES`). */
export type PrText = { title: string; body: string; files: string[] };

/** A file at a commit: its text, null when the commit has no such file, absent when it couldn't be read (binary). */
export type BlobKey = { sha: string; path: string };
export const blobKey = (b: BlobKey) => `${b.sha}:${b.path}`;

export interface ReviewsGitHub {
  /** The PRs of `repo` ("acme/web") by number; a number GitHub doesn't know maps to null. */
  pulls(repo: string, numbers: number[]): Promise<Map<number, PrText | null>>;
  /** Each file's text at its commit, by `blobKey`. */
  blobs(repo: string, wants: BlobKey[]): Promise<Map<string, string | null>>;
}

export const MAX_FILES = 100;
/** PRs and files per call: small enough that GitHub answers them whole. */
export const PULLS_PER_CALL = 25;
export const BLOBS_PER_CALL = 40;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export class GitHubReviews implements ReviewsGitHub {
  constructor(private readonly gh: GhRunner) {}

  private async graphql(query: string, vars: [string, string][], ints: [string, number][] = []): Promise<Record<string, unknown>> {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [k, v] of vars) args.push("-f", `${k}=${v}`);
    for (const [k, v] of ints) args.push("-F", `${k}=${v}`);
    const out = await this.gh.run(args);
    if (out.exitCode !== 0) throw new Error(`gh api graphql exited ${out.exitCode}: ${out.stderr.slice(0, 200)}`);
    const v = JSON.parse(out.stdout) as unknown;
    if (!isObject(v)) throw new Error("GitHub answered something that isn't JSON");
    if (Array.isArray(v.errors) && v.errors.length > 0 && !isObject(v.data)) {
      const first = v.errors[0] as unknown;
      throw new Error(`GitHub: ${isObject(first) && typeof first.message === "string" ? first.message.slice(0, 200) : "an error"}`);
    }
    const repo = isObject(v.data) ? v.data.repository : undefined;
    if (!isObject(repo)) throw new Error("GitHub doesn't know this repository, or the signed-in account can't see it.");
    return repo;
  }

  async pulls(repo: string, numbers: number[]): Promise<Map<number, PrText | null>> {
    const [owner, name] = [ownerOf(repo), nameOf(repo)];
    const out = new Map<number, PrText | null>();
    for (let i = 0; i < numbers.length; i += PULLS_PER_CALL) {
      const part = numbers.slice(i, i + PULLS_PER_CALL);
      const fields = part
        .map((_, j) => `p${j}: pullRequest(number: $n${j}) { title body files(first: ${MAX_FILES}) { nodes { path } } }`)
        .join(" ");
      const decl = part.map((_, j) => `$n${j}: Int!`).join(", ");
      const query = `query($owner: String!, $name: String!, ${decl}) { repository(owner: $owner, name: $name) { ${fields} } }`;
      const data = await this.graphql(query, [["owner", owner ?? ""], ["name", name ?? ""]], part.map((n, j) => [`n${j}`, n]));
      part.forEach((n, j) => {
        const p = data[`p${j}`];
        if (!isObject(p)) return out.set(n, null);
        const nodes = isObject(p.files) && Array.isArray(p.files.nodes) ? p.files.nodes : [];
        out.set(n, {
          title: typeof p.title === "string" ? p.title : "",
          body: typeof p.body === "string" ? p.body : "",
          files: nodes.flatMap((f) => (isObject(f) && typeof f.path === "string" ? [f.path] : [])),
        });
      });
    }
    return out;
  }

  async blobs(repo: string, wants: BlobKey[]): Promise<Map<string, string | null>> {
    const [owner, name] = [ownerOf(repo), nameOf(repo)];
    const out = new Map<string, string | null>();
    for (let i = 0; i < wants.length; i += BLOBS_PER_CALL) {
      const part = wants.slice(i, i + BLOBS_PER_CALL);
      const fields = part.map((_, j) => `b${j}: object(expression: $e${j}) { ... on Blob { text isBinary } }`).join(" ");
      const decl = part.map((_, j) => `$e${j}: String!`).join(", ");
      const query = `query($owner: String!, $name: String!, ${decl}) { repository(owner: $owner, name: $name) { ${fields} } }`;
      const vars: [string, string][] = [["owner", owner ?? ""], ["name", name ?? ""], ...part.map((b, j): [string, string] => [`e${j}`, blobKey(b)])];
      const data = await this.graphql(query, vars);
      part.forEach((b, j) => {
        const v = data[`b${j}`];
        if (v === null) out.set(blobKey(b), null);
        else if (isObject(v) && typeof v.text === "string" && v.isBinary !== true) out.set(blobKey(b), v.text);
      });
    }
    return out;
  }
}
