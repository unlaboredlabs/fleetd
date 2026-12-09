// @vitest-environment happy-dom
// Settings › Hub › Providers: the hub's profiles listed under their provider with the default marked, one added under
// Anthropic with fast mode and one under Google, unusable while Google isn't connected, one renamed and deleted, fast
// mode off where the model has none, the default never deleted; Every project › Agents' Default profile and Lead runs
// on, picked with profile_update's default and lead, leads back on the default when their profile is deleted; and a
// project's Agents page, where the default is checked for good and another is allowed with project_set, and its Lead
// model: the hub's lead profile until the bot picks its own (project_set leadProfile), with Restart lead always beside
// it, which starts a lead on a Gemini model no profile runs on yet.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AntigravityStatusOutput, Profile, ProfileModel } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { ProvidersPage } from "./AgentProviders";
import { AllowedProfiles, ProfilePicks } from "./Profiles";
import { click, domRoot } from "../dom.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-10-28T10:00:00.000Z";
const storefront = { machineId: "devbox", projectId: "storefront" };
const MODELS: ProfileModel[] = [
  { id: "claude-opus-5-5", displayName: "Claude Opus 5.5", fast: true },
  { id: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", fast: false },
  { id: "gemini-4-neon", displayName: "Gemini 4 Neon (Antigravity)", fast: false },
];
const profile = (id: number, name: string, extra: Partial<Profile> = {}): Profile => ({
  id,
  name,
  model: "claude-opus-5-5",
  effort: "high",
  fast: false,
  default: false,
  updatedAt: AT,
  ...extra,
});

let profiles: Profile[];
/** profiles_list's models. */
let models: ProfileModel[];
let allowed: string[];
/** The bot's own lead profile, and whether its lead runs on another, as profiles_list says them. */
let leadPick: string | undefined;
let leadRestart: boolean;
/** Its lead is mid-turn and its machine can't stop the turn: a restart waits for the turn to end. */
let midTurn: boolean;
let leadRestarting: boolean;
/** hub_info's person: undefined for a hub from before it (the app lets them try). */
let me: { name: string; role: string } | undefined;
/** antigravity_status's answer; undefined: a hub that doesn't serve it (machine_roles says who can sign in). */
let google: AntigravityStatusOutput | undefined;
/** The writes, in turn; the page's reads aside. */
let calls: { tool: string; input: Record<string, unknown> }[];

beforeEach(() => {
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null });
  profiles = [
    profile(1, "high", { default: true }),
    profile(2, "medium", { effort: "medium" }),
    profile(3, "wide", { model: "claude-sonnet-5-5", effort: "xhigh" }),
  ];
  allowed = ["high", "medium"];
  models = MODELS;
  leadPick = undefined;
  leadRestart = false;
  midTurn = false;
  leadRestarting = false;
  me = undefined;
  google = { machines: [{ machineId: "devbox", checked: true }], keyIn: [] };
  calls = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
});
const dom = domRoot();

const render = async (page: "editor" | "project") => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, raw) => {
      const input = raw as Record<string, unknown>;
      if (tool === "profiles_list") {
        const list = { profiles, models, modelsFrom: "builtin", efforts: ["low", "medium", "high", "xhigh", "max"] };
        const bot = { ...list, allowed, ...(leadPick === undefined ? {} : { leadProfile: leadPick }), ...(leadRestart ? { leadRestart } : {}), ...(leadRestarting ? { leadRestarting } : {}) };
        return Promise.resolve({ ok: true, output: input["projectRef"] === undefined ? list : bot });
      }
      if (tool === "hub_info" && me !== undefined) return Promise.resolve({ ok: true, output: { me, admin: false } });
      if (tool === "people_list") {
        const people = [
          { name: "Ada", role: "owner" },
          { name: "Sam", role: "member" },
        ];
        return Promise.resolve({ ok: true, output: { people } });
      }
      if (tool === "antigravity_status" && google !== undefined) return Promise.resolve({ ok: true, output: google });
      if (tool === "machine_roles") return Promise.resolve({ ok: true, output: { machines: [{ machineId: "devbox", antigravityLogin: true }] } });
      if (tool.startsWith("profile_") || tool === "project_set" || tool === "machine_antigravity_login") calls.push({ tool, input });
      if (tool === "machine_antigravity_login") {
        if (input["code"] === undefined) return Promise.resolve({ ok: true, output: { machineId: "devbox", message: "sign in", loginUrl: "https://accounts.google.com/o/oauth2/auth?state=g1" } });
        google = { machines: [{ machineId: "devbox", checked: true, signedIn: "Google AI Pro" }], keyIn: [] };
        return Promise.resolve({ ok: true, output: { machineId: "devbox", message: "signed in", signedIn: "Google AI Pro" } });
      }
      if (tool === "profile_create") {
        const made = profile(9, String(input["name"]), input);
        profiles = [...profiles, made];
        return Promise.resolve({ ok: true, output: { profile: made, next: `Bots allow ${made.name} once they pick it.` } });
      }
      if (tool === "profile_update") {
        const moves = input["default"] === true;
        // As the hub keeps it: the lead's mark moves to the one picked, and never sits on the default.
        const leads = input["lead"] === true;
        profiles = profiles.map((p) =>
          p.id === input["id"] ? { ...p, ...input, lead: leads && !p.default } : { ...p, ...(moves ? { default: false } : {}), ...(leads ? { lead: false } : {}) },
        );
        return Promise.resolve({ ok: true, output: { profile: profiles.find((p) => p.id === input["id"]), next: "Saved." } });
      }
      if (tool === "profile_delete") {
        profiles = profiles.filter((p) => p.id !== input["id"]);
        return Promise.resolve({ ok: true, output: { ok: true, next: "medium is gone." } });
      }
      if (tool === "project_set") {
        if (input["profiles"] !== undefined) allowed = ["high", ...(input["profiles"] as string[])];
        // As the hub keeps it: a pick (or the hub's again) is the lead's at its next idle moment, a restart moves it now.
        if (input["leadProfile"] !== undefined || input["leadDefault"] === true) {
          leadPick = input["leadProfile"] as string | undefined;
          leadRestart = true;
        }
        if (input["leadRestart"] === true) {
          leadRestart = false;
          leadRestarting = midTurn;
        }
        return Promise.resolve({ ok: true, output: { profiles: allowed, ...(leadPick === undefined ? {} : { leadProfile: leadPick }) } });
      }
      return Promise.resolve({ ok: false, error: { code: "not_found", message: `${tool} isn't faked` } });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>{page === "editor" ? (
            <>
              <ProvidersPage me={undefined} />
              <ProfilePicks />
            </>
          ) : (
            <AllowedProfiles projectRef={storefront} />
          )}</DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } });
    await Promise.resolve();
  });
  await settle();
};

const settle = async () => {
  for (let i = 0; i < 4; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
};
const button = (text: string, within: ParentNode = dom.host) => {
  const b = [...within.querySelectorAll("button")].find((x) => x.textContent.trim() === text || x.getAttribute("aria-label") === text);
  if (b === undefined) throw new Error(`no button ${text}`);
  return b;
};
/** Each profile row's words as shown: its hint (a tooltip, words only for assistive tech) left out. */
const rows = () =>
  [...dom.host.querySelectorAll("[data-profile]")].map((r) => {
    const shown = r.cloneNode(true) as HTMLElement;
    shown.querySelectorAll("[data-hint]").forEach((h) => h.remove());
    return shown.textContent;
  });
/** A profile's editor opens from its name. */
const edit = (name: string) => {
  const b = dom.host.querySelector<HTMLButtonElement>(`[data-profile='${name}'] button`);
  if (b === null) throw new Error(`no row ${name}`);
  return b;
};

/** The Lead runs on picker's trigger, and the option for `name` once it is open. */
const leadPicker = (label = "Lead runs on") => {
  const trigger = dom.host.querySelector<HTMLButtonElement>(`[aria-label='${label}'][role='combobox']`);
  if (trigger === null) throw new Error(`no ${label} picker`);
  return trigger;
};
const openPicker = async (label = "Lead runs on") => {
  await act(async () => {
    leadPicker(label).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    leadPicker(label).click();
    await Promise.resolve();
  });
  await settle();
  return [...document.querySelectorAll<HTMLElement>("[role='option']")];
};
const pickLead = async (name: string, label = "Lead runs on") => {
  const option = (await openPicker(label)).find((o) => o.textContent.startsWith(name));
  if (option === undefined) throw new Error(`no option ${name}`);
  await click(option);
};

it("runs leads on the profile picked, back on the default when it is deleted", async () => {
  await render("editor");
  // Nothing picked: leads run on the default.
  expect(leadPicker().textContent).toContain("high");
  await pickLead("wide");
  expect(calls).toEqual([{ tool: "profile_update", input: { id: 3, lead: true } }]);
  expect(leadPicker().textContent).toContain("wide");
  expect(rows().map((r) => r.split("Claude")[0])).toEqual(["highdefault", "medium", "widelead"]);
  // Deleting it says leads go back to the default, and they do.
  await click(edit("wide"));
  await click(button("Delete…"));
  await click(button("Delete"));
  expect(calls.at(-1)).toEqual({ tool: "profile_delete", input: { id: 3 } });
  expect(leadPicker().textContent).toContain("high");
  expect(rows()[0]).toMatch(/^highdefault · lead/u);
});

it("offers each model only the reasoning levels it takes, and shows a level it lacks as the one it runs at", async () => {
  // Saved before the picker knew: Gemini 4 Neon has no Max, so it runs at Extra high.
  profiles = [...profiles, profile(4, "gem", { model: "gemini-4-neon", effort: "max" })];
  await render("editor");
  expect(rows().find((r) => r.startsWith("gem"))).toContain("extra high effort");
  await click(edit("gem"));
  expect(leadPicker("Reasoning").textContent).toContain("Extra high");
  expect((await openPicker("Reasoning")).map((o) => o.textContent.trim())).toEqual(["Low", "Medium", "High", "Extra high"]);
  await click(button("Cancel"));
  // A Claude model takes all five.
  await click(edit("wide"));
  expect((await openPicker("Reasoning")).map((o) => o.textContent.trim())).toEqual(["Low", "Medium", "High", "Extra high", "Max"]);
});

it("offers no reasoning level on a model without effort, as a workspace's API key lists Haiku 4.5", async () => {
  models = [...MODELS, { id: "claude-haiku-4-5-20251001", displayName: "Claude Haiku 4.5", fast: false, efforts: [] }];
  profiles = [...profiles, profile(5, "tiny", { model: "claude-haiku-4-5-20251001" })];
  await render("editor");
  expect(rows().find((r) => r.startsWith("tiny"))).not.toContain("effort");
  await click(edit("tiny"));
  expect(dom.host.querySelector("[aria-label='Reasoning']")).toBeNull();
  await click(button("Cancel"));
  await click(edit("wide"));
  expect(dom.host.querySelector("[aria-label='Reasoning']")).not.toBeNull();
});
