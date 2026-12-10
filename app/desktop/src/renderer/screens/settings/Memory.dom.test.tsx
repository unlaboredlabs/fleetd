// @vitest-environment happy-dom
// You › Your memory against a hub that keeps the person's memory: a person edits an entry, deletes one and undoes the
// delete from its toast, and edits the whole file as text, past the cap too; topics open as their own page in the list's place, and the last tidy's
// line sits on top with its Undo. The same cards serve a
// project's files and the hub's Shared memory (Memory.tsx).
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { MemoryFile, MemoryGetOutput, MemorySetInput } from "../../../shared/contracts";
import type { HubError } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, project, snapshot } from "../../src/data/fixtures.test-util";
import { UiProvider } from "../../ui";
import { DetailHost } from "./ListDetail";
import { YourMemory } from "./Memory";
import { domRoot } from "../dom.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));

const dom = domRoot();

const AT = "2026-10-19T10:21:00.000Z";

/** A hub with user.md as `text`, a note for the line the lead wrote, and every memory_set kept. */
async function mount(text: string, refuse?: HubError, extra: Partial<MemoryGetOutput> = {}) {
  const hub = { text, sets: [] as MemorySetInput[], calls: [] as { tool: string; input: unknown }[] };
  const user = (): MemoryFile => ({
    scope: "user",
    text: hub.text,
    chars: Array.from(hub.text).length,
    cap: 4000,
    notes: [{ text: "Concise. State first.", at: AT, projectRef: project, messageId: "m12" }],
  });
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const api: HubApi = {
    call: (tool, input) => {
      hub.calls.push({ tool, input });
      if (tool === "memory_set") {
        if (refuse) return Promise.resolve({ ok: false, error: refuse });
        const set = input as MemorySetInput;
        // Written a moment later, as over the link: a second click lands while the first write is out.
        return new Promise((done) =>
          setTimeout(() => {
            hub.sets.push(set);
            hub.text = set.text;
            done({ ok: true, output: { file: user() } });
          }, 0),
        );
      }
      if (tool === "memory_get") return Promise.resolve({ ok: true, output: { user: user(), ...extra } });
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(api)}>
          <DetailHost>
            <YourMemory />
          </DetailHost>
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await settle();
  return hub;
}

/** Lets the queries, calls and refetches finish. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  });

const cards = () => Array.from(document.querySelectorAll('ul[aria-label="Entries of your memory"] > li')).map((li) => li.textContent);

const button = (name: string): HTMLButtonElement => {
  const found = Array.from(document.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === name || b.textContent.trim() === name);
  if (!found) throw new Error(`no button ${name}`);
  return found;
};

const click = async (name: string) => {
  act(() => {
    button(name).click();
  });
  await settle();
};

const type = (field: HTMLTextAreaElement | HTMLInputElement, value: string) => {
  act(() => {
    const proto = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const textarea = (label: string): HTMLTextAreaElement => {
  const found = Array.from(document.querySelectorAll("textarea")).find(
    (t) => t.getAttribute("aria-label") === label || (t.id !== "" && document.querySelector(`label[for="${t.id}"]`)?.textContent === label),
  );
  if (!found) throw new Error(`no textarea ${label}`);
  return found;
};

const FILE = "# Style\n- Concise. State first.\n- No npm.\n- Never estimate time.\n";

it("deletes an entry without a confirm, and Undo in the toast puts it back where it was", async () => {
  const hub = await mount(FILE);
  await click("Delete “No npm.”");
  expect(hub.text).toBe("# Style\n- Concise. State first.\n- Never estimate time.\n");
  expect(cards().join("|")).not.toContain("No npm.");
  expect(document.body.textContent).toContain("Deleted from your memory");
  // The lead remembers something meanwhile; undo keeps it.
  hub.text += "- Plain words.\n";
  await click("Undo");
  expect(hub.text).toBe(`${FILE}- Plain words.\n`);
  expect(document.body.textContent).toContain("Put back in your memory");
});

it("applies two quick deletes one after the other, so the second never puts the first back", async () => {
  const hub = await mount(FILE);
  act(() => {
    button("Delete “No npm.”").click();
    button("Delete “Never estimate time.”").click();
  });
  await settle();
  expect(hub.sets.map((x) => x.text)).toEqual(["# Style\n- Concise. State first.\n- Never estimate time.\n", "# Style\n- Concise. State first.\n"]);
  expect(hub.text).toBe("# Style\n- Concise. State first.\n");
});

it("builds an edit from the file as the hub has it now, keeping what the lead wrote since the page read it", async () => {
  const hub = await mount(FILE);
  hub.text = `- Plain words.\n${FILE}`;
  await click("Edit “No npm.”");
  type(textarea("Edit the entry in your memory"), "No npm: use pnpm.");
  await click("Save");
  expect(hub.text).toBe("- Plain words.\n# Style\n- Concise. State first.\n- No npm: use pnpm.\n- Never estimate time.\n");
});

it("opens a topic as its own page in the list's place, never unfolded in the list, and Back finds the list again", async () => {
  const topic: MemoryFile = { scope: "user", topic: "deploys", text: "# Deploys\n- Never on a Friday.\n", chars: 30, cap: 4000, notes: [] };
  await mount(FILE, undefined, { userFiles: [topic] });
  const row = document.querySelector<HTMLElement>("[data-memory-topic='deploys']");
  expect(row?.textContent).not.toContain("Never on a Friday.");
  act(() => {
    row?.querySelector("button")?.click();
  });
  await settle();
  const page = document.querySelector<HTMLElement>("[data-screen='settings.your-memory.topic']");
  expect(page?.textContent).toContain("Never on a Friday.");
  expect(row?.closest("[hidden]")).not.toBeNull();
  await click("Back to Memory");
  expect(document.querySelector("[data-screen='settings.your-memory.topic']")).toBeNull();
  expect(row?.closest("[hidden]")).toBeNull();
});
