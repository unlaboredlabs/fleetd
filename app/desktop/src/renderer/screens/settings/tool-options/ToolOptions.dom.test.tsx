// @vitest-environment happy-dom
// Settings › AI & models › Flags and variables: what is refused while it is typed, what a save sends and says, what was
// left out, what stays typed, and what a member reads.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { ToolOptionsEntry, ToolOptionsSetOutput } from "../../../../shared/contracts";
import { createDataLayer } from "../../../src/data/queries";
import { DataProvider } from "../../../src/data/react";
import { UiProvider } from "../../../ui";
import { click, domRoot, fakeHub, settle } from "../../dom.test-util";
import { DetailHost } from "../ListDetail";
import { optionsFor, searchSettings } from "../search";
import { ToolOptions } from "./ToolOptions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const SECRET = "http://made-up:hunter2@proxy.example:8080";
let canEdit: boolean;
let serves: boolean;
let tools: ToolOptionsEntry[];
/** What the page handed main to seal and send, and what the hub answers. */
let handed: { tool: string; flags: string; variables: { name: string; value?: string }[] }[];
let answers: (entry: ToolOptionsEntry) => ToolOptionsSetOutput;
/** What a save waits for before it lands. */
let landing: Promise<void>;

const dom = domRoot({
  before: () => {
    canEdit = true;
    serves = true;
    tools = [
      { tool: "claude", name: "Claude Code", flags: "", variables: [] },
      { tool: "codex", name: "Codex", flags: "--no-alt-screen", variables: [{ name: "HTTPS_PROXY" }] },
    ];
    handed = [];
    landing = Promise.resolve();
    answers = (tool) => ({ tool, next: "Codex started with them. Each session uses them from its next start." });
    vi.stubGlobal("fleetd", {
      platform: "linux",
      fixture: null,
      secret: {
        toolOptions: async (_hub: string, request: (typeof handed)[number]) => {
          handed.push(request);
          await landing;
          const was = tools.find((t) => t.tool === request.tool);
          if (was === undefined) throw new Error("no such tool");
          const out = answers({ ...was, flags: request.flags, variables: request.variables.map((v) => ({ name: v.name })) });
          if (out.failure === undefined) tools = tools.map((t) => (t.tool === request.tool ? out.tool : t));
          return { ok: true, output: out };
        },
      },
    });
  },
  after: () => vi.unstubAllGlobals(),
});

const rest = async () => {
  for (let i = 0; i < 4; i++) await settle();
};
const render = async () => {
  const fake = fakeHub((tool) => (tool === "tool_options_get" ? Promise.resolve({ ok: true as const, output: { canEdit, tools } }) : Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } })));
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>
          <DetailHost>
            <ToolOptions />
          </DetailHost>
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1, features: serves ? ["tool_options"] : [] } });
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    await Promise.resolve();
  });
  await rest();
  return fake;
};

const shown = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].filter((x) => x.closest("[hidden]") === null);
const one = (selector: string): HTMLElement => {
  const [el] = shown(selector);
  if (el === undefined) throw new Error(`no ${selector}`);
  return el;
};
const row = async (name: string) => {
  await click(one(`[role='listitem'][aria-label='${name}'] button`));
  await rest();
};
const press = async (name: string) => {
  const b = shown("button").find((x) => x.textContent === name || x.getAttribute("aria-label") === name);
  if (b === undefined) throw new Error(`no ${name} button`);
  await click(b);
  await rest();
};
const has = (name: string) => shown("button").some((x) => x.textContent === name || x.getAttribute("aria-label") === name);
const type = async (el: HTMLElement, text: string) => {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
};
const flags = () => one("textarea") as HTMLTextAreaElement;
const names = () => shown("input[aria-label='Name']") as HTMLInputElement[];
const alerts = () => shown("[role='alert']").map((x) => x.textContent);
const codex = async () => {
  await row("Flags and variables");
  await row("Codex");
};

it("is one line that opens the tools, each with how much it has", async () => {
  await render();
  await row("Flags and variables");
  expect(one("[role='listitem'][aria-label='Codex']").textContent).toContain("1 flag, 1 variable");
  expect(one("[role='listitem'][aria-label='Claude Code']").textContent).toContain("None");
  await row("Codex");
  expect(one("[data-screen]").dataset["screen"]).toBe("settings.ai.options.tool");
  expect(has("Test and save")).toBe(false);
});

it("isn't there on a workspace that doesn't take them, nor in its search", async () => {
  serves = false;
  await render();
  expect(document.body.textContent).toBe("");
  const found = (on: boolean) => searchSettings("environment variables", optionsFor(false, true, false, false, false, false, true, false, true, on)).some((o) => o.key === "ai.options");
  expect([found(true), found(false)]).toEqual([true, false]);
});

it("refuses fleetd's own flag while it is typed, with the reason, and says nothing of a flag half typed", async () => {
  await render();
  await codex();
  for (const half of ["-", "--", "--color '"]) {
    await type(flags(), half);
    expect(alerts(), half).toEqual([]);
  }
  await type(flags(), "--color always --model gpt-6");
  expect(alerts()).toEqual(["--model can't be set here. fleetd starts it on the model picked in AI & models."]);
  await press("Test and save");
  expect(handed).toEqual([]);
  await type(flags(), "--color 'always");
  await press("Test and save");
  expect(alerts()).toEqual(["A quote isn't closed."]);
  expect(handed).toEqual([]);
});

it("refuses a variable of fleetd's own by name, and one with no value once it is saved", async () => {
  await render();
  await codex();
  await press("Add a variable");
  await type(names()[1] as HTMLElement, "OPENAI_API_KEY");
  expect(alerts()).toEqual(["OPENAI_API_KEY can't be set here. Keys, sign-ins and addresses are set in AI & models, so work is paid by the right account."]);
  await type(names()[1] as HTMLElement, "HTTPS_PROXY");
  expect(alerts()).toEqual(["HTTPS_PROXY is there twice."]);
  await type(names()[1] as HTMLElement, "MY_TOOL");
  expect(alerts()).toEqual([]);
  await press("Test and save");
  expect(alerts()).toEqual(["Type its value, or remove it."]);
  expect(handed).toEqual([]);
});

it("is not saved only while something differs from what is saved", async () => {
  await render();
  await codex();
  const was = flags().value;
  const back = () => press("Back to Flags and variables");
  const unsaved = () => document.body.textContent.includes("not saved");
  await type(flags(), `${was} --more`);
  expect(has("Discard")).toBe(true);
  await type(flags(), `${was} `);
  expect(flags().value).toBe(`${was} `);
  expect(has("Discard")).toBe(false);
  await type(flags(), was);
  const rows = names().length;
  await press("Add a variable");
  expect(names()).toHaveLength(rows + 1);
  expect(has("Discard")).toBe(false);
  await press("Remove the new variable");
  expect(names()).toHaveLength(rows);
  await press("Add a variable");
  await back();
  expect(unsaved()).toBe(false);
  await row("Codex");
  await type(flags(), `${was} --more`);
  await back();
  expect(unsaved()).toBe(true);
});

it("sends what was typed, keeps a saved value nobody typed over, and forgets the typed one", async () => {
  await render();
  await codex();
  await type(flags(), "--no-alt-screen -c tool_output_token_limit=20000");
  await press("Add a variable");
  // Pasted as NAME=value, it fills both, and the value's own "=" stays.
  await type(names()[1] as HTMLElement, `MY_PROXY=${SECRET}?a=b`);
  await press("Test and save");
  expect(handed).toMatchObject([{ tool: "codex", flags: "--no-alt-screen -c tool_output_token_limit=20000", variables: [{ name: "HTTPS_PROXY" }, { name: "MY_PROXY", value: `${SECRET}?a=b` }] }]);
  expect(handed[0]?.variables[0]).toEqual({ name: "HTTPS_PROXY" });
  expect(has("Test and save")).toBe(false);
  expect(names().map((n) => n.value)).toEqual(["HTTPS_PROXY", "MY_PROXY"]);
  expect(shown("input").some((i) => (i as HTMLInputElement).value.includes("hunter2"))).toBe(false);
});

it("says what the tool said when it didn't start, and keeps what was typed", async () => {
  answers = () => ({ tool: tools[1] as ToolOptionsEntry, failure: "error: unexpected argument '--no-colour' found", next: "Nothing was saved." });
  await render();
  await codex();
  await type(flags(), "--no-colour");
  await press("Test and save");
  expect(alerts()).toEqual(["Codex didn't start with these, so nothing was saved. It said: error: unexpected argument '--no-colour' found"]);
  expect(flags().value).toBe("--no-colour");
  expect(has("Test and save")).toBe(true);
});

it("keeps what was typed when its page is left, and says so on the way", async () => {
  await render();
  await codex();
  await type(flags(), "--color always");
  await press("Back to Flags and variables");
  expect(one("[role='listitem'][aria-label='Codex']").textContent).toContain("not saved");
  await press("Back to AI & models");
  expect(one("[role='listitem'][aria-label='Flags and variables']").textContent).toContain("not saved");
  await codex();
  expect(flags().value).toBe("--color always");
  await press("Discard");
  expect(flags().value).toBe("--no-alt-screen");
});

it("takes no typing in a tool's page opened again while its save runs, so none is lost when it lands", async () => {
  let land = () => {};
  landing = new Promise((r) => (land = r));
  await render();
  await codex();
  await type(flags(), "--one");
  await press("Test and save");
  await press("Back to Flags and variables");
  await row("Codex");
  expect(flags().readOnly).toBe(true);
  expect(has("Starting Codex…")).toBe(true);
  expect(has("Test and save")).toBe(false);
  land();
  await rest();
  expect(flags()).toMatchObject({ value: "--one", readOnly: false });
  await type(flags(), "--one --two");
  await press("Test and save");
  expect(handed.map((h) => h.flags)).toEqual(["--one", "--one --two"]);
});

it("says why a save failed that ended while its page was left", async () => {
  let land = () => {};
  landing = new Promise((r) => (land = r));
  answers = () => ({ tool: tools[1] as ToolOptionsEntry, failure: "unexpected argument '--one' found", next: "Nothing was saved." });
  await render();
  await codex();
  await type(flags(), "--one");
  await press("Test and save");
  await press("Back to Flags and variables");
  land();
  await rest();
  await row("Codex");
  expect(alerts()).toEqual(["Codex didn't start with these, so nothing was saved. It said: unexpected argument '--one' found"]);
  expect(flags()).toMatchObject({ value: "--one", readOnly: false });
  await press("Discard");
  expect(alerts()).toEqual([]);
});

it("never saves over what someone else saved meanwhile", async () => {
  const fake = await render();
  await codex();
  await type(flags(), "--color always");
  tools = tools.map((t) => (t.tool === "codex" ? { ...t, flags: "--theirs" } : t));
  await act(async () => {
    fake.push({ t: "event", event: { seq: 2, at: "2026-12-24T09:00:00.000Z", type: "tool_options.changed", summary: "Changed", data: { tool: "codex" } } } as never);
    await new Promise((r) => setTimeout(r, 300));
  });
  await rest();
  expect(document.body.textContent).toContain("Someone else changed Codex's flags or variables while you typed.");
  expect(has("Test and save")).toBe(false);
  await press("Discard mine");
  expect(flags().value).toBe("--theirs");
});

it("says what a newer tool no longer takes, on the way to it and on its page", async () => {
  tools = tools.map((t) => (t.tool === "codex" ? { ...t, dropped: [{ machineId: "devbox", names: ["--no-alt-screen"], at: "2026-12-24T09:00:00.000Z" }] } : t));
  await render();
  expect(one("[role='listitem'][aria-label='Flags and variables']").textContent).toContain("1 left out");
  await codex();
  expect(one("[role='status']").textContent).toContain("On devbox, Codex no longer takes --no-alt-screen, so it starts without it");
});

it("counts the same flags left out on its line as on the tools' own", async () => {
  const at = "2026-12-24T09:00:00.000Z";
  tools = tools.map((t) => (t.tool === "codex" ? { ...t, dropped: [{ machineId: "devbox", names: ["--a", "--b"], at }, { machineId: "lab-a", names: ["--a"], at }] } : { ...t, dropped: [{ machineId: "devbox", names: ["--c"], at }] }));
  await render();
  expect(one("[role='listitem'][aria-label='Flags and variables']").textContent).toContain("3 left out");
  await row("Flags and variables");
  expect(one("[role='listitem'][aria-label='Codex']").textContent).toContain("2 left out");
  expect(one("[role='listitem'][aria-label='Claude Code']").textContent).toContain("1 left out");
});

it("shows Save and Saving… when every flag and variable is cleared", async () => {
  let land = () => {};
  landing = new Promise((r) => (land = r));
  await render();
  await codex();
  await type(flags(), "");
  // One variable is still left, so saving still starts the tool.
  expect(has("Test and save")).toBe(true);
  expect(has("Save")).toBe(false);
  await press("Remove HTTPS_PROXY");
  // Nothing left to test: Save, even with an untouched blank row open.
  expect(has("Save")).toBe(true);
  expect(has("Test and save")).toBe(false);
  await press("Add a variable");
  expect(has("Save")).toBe(true);
  await type(names()[0] as HTMLElement, "MY_FLAG");
  expect(has("Test and save")).toBe(true);
  await press("Remove MY_FLAG");
  expect(has("Save")).toBe(true);
  await press("Save");
  expect(has("Saving…")).toBe(true);
  expect(has("Starting Codex…")).toBe(false);
  await press("Back to Flags and variables");
  await row("Codex");
  expect(has("Saving…")).toBe(true);
  land();
  await rest();
  expect(handed).toMatchObject([{ tool: "codex", flags: "", variables: [] }]);
  expect(has("Save")).toBe(false);
});

it("shows a member the flags and the variables' names, with nothing to change", async () => {
  canEdit = false;
  await render();
  await codex();
  expect(shown("pre").map((x) => x.textContent)).toEqual(["--no-alt-screen", "HTTPS_PROXY"]);
  expect(shown("input, textarea")).toEqual([]);
  expect(shown("[data-screen='settings.ai.options.tool'] button").map((b) => b.getAttribute("aria-label"))).toEqual(["Back to Flags and variables"]);
});
