// "hub" became "workspace" in the CLI: the old `--hub`/`--hub-url` flags are still taken as `--workspace` and
// `--workspace-url`, so scripts and join lines written before keep working.
import { expect, test } from "bun:test";
import { parse } from "../../src/cli/args.ts";

test("--hub and --hub-url are --workspace and --workspace-url", () => {
  const spec = { options: { workspace: "str", "workspace-url": "str" } as const, positionals: false };
  const p = parse(["--hub", "http://a", "--hub-url=http://b"], spec);
  if (p instanceof Error) throw p;
  expect(p.str("workspace")).toBe("http://a");
  expect(p.str("workspace-url")).toBe("http://b");
  expect(p.keys()).toEqual(["workspace", "workspace-url"]);
  // Where a command takes no --workspace, --hub is as unknown as ever.
  const none = parse(["--hub", "x"], { options: {}, positionals: false });
  expect(none instanceof Error && none.message).toBe("Unknown option '--hub'");
});
