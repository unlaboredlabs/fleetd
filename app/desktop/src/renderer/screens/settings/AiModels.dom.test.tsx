// @vitest-environment happy-dom
// Models to pick from: a row per connected company that opens its models as their own page, each a switch; Add a model
// ID says the provider's refusal and saves nothing, and an added one can be removed; a flipped switch stays where it was
// flipped; a member reads the switches, never flips them.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { AiModelsGetOutput } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { button, click, domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { AiModels } from "./AiModels";
import { DetailHost } from "./ListDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

let canEdit: boolean;
const dom = domRoot({ before: () => (canEdit = true) });

const view = (): AiModelsGetOutput => ({
  canEdit,
  companies: [
    {
      company: "claude",
      connected: true,
      source: "live",
      models: [
        { id: "claude-opus-5-5", name: "Opus 5.5", hint: "best for UI and taste", efforts: ["high"], defaultEffort: "high", enabled: true },
        { id: "claude-opus-5", name: "Opus 5", efforts: ["high"], defaultEffort: "high", enabled: false, pinned: true },
        { id: "cyber/claude-mythos-5-2", name: "cyber/Mythos 5.2", efforts: ["high"], defaultEffort: "high", enabled: true, custom: true },
      ],
    },
    { company: "google", connected: false, source: "fallback", models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["high"], defaultEffort: "high", enabled: true }] },
    { company: "openai", connected: true, source: "fallback", models: [{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", efforts: ["high"], defaultEffort: "high", enabled: true }] },
  ],
});

const answer = (tool: string, input: unknown) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  switch (tool) {
    case "hub_info":
      return ok({ version: "0.9.0", protocol: 1, busy: [], admin: canEdit });
    case "ai_models_get":
      return ok(view());
    case "ai_model_set": {
      // The hub answers with the whole new list; a read of it now would still be the old one.
      const i = input as { model: string; enabled: boolean };
      const v = view();
      return ok({ ...v, companies: v.companies.map((c) => ({ ...c, models: c.models.map((m) => (m.id === i.model ? { ...m, enabled: i.enabled } : m)) })) });
    }
    case "ai_model_remove": {
      const v = view();
      return ok({ ...v, companies: v.companies.map((c) => ({ ...c, models: c.models.filter((m) => m.id !== (input as { model: string }).model) })) });
    }
    case "ai_model_add":
      return (input as { model: string }).model === "claude-opus-9"
        ? Promise.resolve({ ok: false as const, error: { code: "invalid", message: "Not added: Claude refused it (HTTP 404): model: claude-opus-9." } })
        : ok({ ...view(), next: "ok" });
    default:
      return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
  }
};

const render = async (calls: Call[] = []) => {
  const fake = fakeHub(answer, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>
          <DetailHost>
            <AiModels />
          </DetailHost>
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push(LIVE);
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    await Promise.resolve();
  });
  for (let i = 0; i < 4; i++) await settle();
};

const openCompany = async (name: string) => {
  const row = document.querySelector<HTMLElement>(`[role='listitem'][aria-label="${name} models"] button`);
  if (row === null) throw new Error(`no ${name} row`);
  await click(row);
  for (let i = 0; i < 2; i++) await settle();
};
const toggle = (key: string) => document.querySelector<HTMLButtonElement>(`[data-model='${key}'] [role='switch']`);
const words = (key: string) => {
  const r = document.querySelector<HTMLElement>(`[data-model='${key}']`)?.cloneNode(true) as HTMLElement | undefined;
  r?.querySelectorAll("[data-hint], button").forEach((h) => h.remove());
  return r?.textContent ?? "";
};

it("lists the connected companies with how many models are on, and opens one as its own page of switches", async () => {
  const calls: Call[] = [];
  await render(calls);
  expect([...document.querySelectorAll("[role='listitem']")].map((r) => r.getAttribute("aria-label"))).toEqual(["Claude models", "OpenAI models"]);
  expect(document.querySelector("[aria-label='Claude models']")?.textContent).toContain("2 of 3 enabled");
  await openCompany("Claude");
  expect(document.querySelector("[data-screen='settings.ai.models']")).not.toBeNull();
  expect(words("claude-opus-5")).toBe("Opus 5Off · a pick still runs on it");
  expect(words("cyber/claude-mythos-5-2")).toBe("cyber/Mythos 5.2");
  const off = toggle("claude-opus-5");
  if (off === null) throw new Error("no Opus 5 switch");
  await click(off);
  for (let i = 0; i < 2; i++) await settle();
  expect(calls.find((c) => c.tool === "ai_model_set")?.input).toEqual({ model: "claude-opus-5", enabled: true });
  expect(toggle("claude-opus-5")?.getAttribute("aria-checked")).toBe("true");
  expect(document.body.textContent).not.toContain("Off · a pick still runs on it");
});

it("removes an added model ID once asked, and only an added one", async () => {
  const calls: Call[] = [];
  await render(calls);
  await openCompany("Claude");
  const removes = () => [...document.querySelectorAll<HTMLButtonElement>("[data-model] button")].filter((b) => b.textContent === "Remove");
  expect(removes().map((b) => b.closest("[data-model]")?.getAttribute("data-model"))).toEqual(["cyber/claude-mythos-5-2"]);
  const remove = removes()[0];
  if (remove === undefined) throw new Error("no Remove");
  await click(remove);
  await settle();
  const confirm = [...document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")].find((b) => b.textContent === "Remove");
  if (confirm === undefined) throw new Error("no Remove in the dialog");
  await click(confirm);
  for (let i = 0; i < 2; i++) await settle();
  expect(calls.filter((c) => c.tool === "ai_model_remove").map((c) => c.input)).toEqual([{ model: "cyber/claude-mythos-5-2" }]);
  expect(document.querySelector("[data-model='cyber/claude-mythos-5-2']")).toBeNull();
  expect(document.querySelector("[role='dialog']")).toBeNull();
});

it("adds a model ID only once its test passed, and says the provider's refusal otherwise", async () => {
  const calls: Call[] = [];
  await render(calls);
  await openCompany("Claude");
  const input = document.querySelector<HTMLInputElement>("input[aria-label='Claude model ID']");
  if (input === null) throw new Error("no model ID field");
  const typeId = async (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
  await typeId("claude-opus-9");
  await click(button("Test and add"));
  for (let i = 0; i < 2; i++) await settle();
  expect(document.querySelector("[data-add-model='claude']")?.textContent).toContain("Not added: Claude refused it (HTTP 404): model: claude-opus-9.");
  expect(input.value).toBe("claude-opus-9");
  await typeId("cyber/claude-mythos-5");
  await click(button("Test and add"));
  for (let i = 0; i < 2; i++) await settle();
  expect(calls.filter((c) => c.tool === "ai_model_add").map((c) => c.input)).toEqual([
    { company: "claude", model: "claude-opus-9" },
    { company: "claude", model: "cyber/claude-mythos-5" },
  ]);
  expect(input.value).toBe("");
});

it("shows a member the switches, off-limits, and no Add a model ID", async () => {
  canEdit = false;
  await render();
  await openCompany("Claude");
  expect(document.querySelector("input[aria-label='Claude model ID']")).toBeNull();
  expect(document.body.textContent).toContain("Only the workspace's owners and admins switch models on or off.");
  expect(toggle("claude-opus-5-5")?.disabled).toBe(true);
});
