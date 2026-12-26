import { expect, test } from "bun:test";
import { TOOLS } from "../../src/hub/api/tool_roles.ts";
import type { Registry } from "../../src/hub/api/registry.ts";
import { toolsList } from "../../src/hub/mcp/endpoint.ts";
import { SCHEMAS, TOOL_LIST } from "../../src/pkg/tools.ts";
import { allowed, exported, findings, line, peers, readRepo, ROOT, type scan } from "./purity.ts";

// The package's promise (docs/CONTRIBUTING.md "The package"): what the root package.json exports runs in a server
// that has no hub around it.
test("every module the package exports is pure, through all it imports", () => {
  const impure: string[] = [];
  const scans = new Map<string, ReturnType<typeof scan>>();
  for (const { name, path } of exported()) {
    // The engine is a service with a database, checked by its own job (engine/README.md).
    if (path.startsWith("engine/")) continue;
    // A pattern exports data: the contracts' JSON Schemas.
    if (path.includes("*")) {
      expect(path).toEndWith(".json");
      continue;
    }
    for (const f of findings(path, readRepo, { allow: allowed(name), peers: peers(name), scans })) impure.push(`fleetd${name.slice(1)}: ${line(f)}`);
  }
  // A module named here either stays pure (its new import goes elsewhere) or loses its line in package.json's
  // `exports`, which whoever imports the package then sees at their next bump.
  expect(impure).toEqual([]);
});

test("the cloud can import the GitCafe and Origin app, token and login modules", async () => {
  const entries = {
    "fleetd/hub/host_apps/rules": "APP_HOSTS",
    "fleetd/hub/host_apps/gitcafe": "GITCAFE",
    "fleetd/hub/host_apps/origin": "ORIGIN",
    "fleetd/hub/host_apps/sign": "jwt",
    "fleetd/hub/host_tokens/rules": "marginMs",
    "fleetd/shared/git_login": "LOGINS",
  };
  for (const [name, member] of Object.entries(entries)) {
    expect(await import(Bun.resolveSync(name, ROOT))).toHaveProperty(member);
  }
});

test("the cloud can import the check of a release's signed files, with the certificates the programs hold", async () => {
  const signed = await import(Bun.resolveSync("fleetd/update/signed", ROOT));
  expect(signed.RELEASE_CERTS).toEqual(signed.certificates(readRepo("fleetd/src/update/release-certs.pem")!));
  expect(signed.RELEASE_CERTS.length).toBeGreaterThan(0);
  expect(() => signed.verifySigned("rollout", new TextEncoder().encode("fleetd rollout v1\nAAAA\n{}"))).toThrow("isn't signed by fleetd's release key");
});

test("fleetd/tools lists the tools as the hub's tools/list does: each one, in its order, with its description and schemas", () => {
  // The registry holds a handler for every tool of TOOLS: this stands in for it.
  const names = Object.keys(TOOLS);
  const registry = { has: (name: string) => name in TOOLS, names: () => names } as unknown as Registry;
  const listed = toolsList(registry).tools as { name: string; description: string; annotations: { readOnlyHint: boolean } }[];
  expect(TOOL_LIST.map((t) => [t.name, t.description])).toEqual(listed.map((t) => [t.name, t.description]));
  expect(TOOL_LIST.map((t) => t.scope === "read")).toEqual(listed.map((t) => t.annotations.readOnlyHint));
  for (const tool of TOOL_LIST) {
    for (const schema of [tool.input, tool.output]) {
      const ref = schema.$ref;
      if (typeof ref === "string") expect([tool.name, ref.replace("#/$defs/", "") in SCHEMAS.$defs]).toEqual([tool.name, true]);
      else expect([tool.name, Object.keys(schema).length > 0]).toEqual([tool.name, true]);
    }
  }
});
