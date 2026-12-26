// @vitest-environment happy-dom
// The composer's "/" picker with models on added endpoints: each under its endpoint's name, found by it, and named with
// it in the message only where two would read the same.
import { act, useRef, useState } from "react";
import { expect, it, vi } from "vitest";
import type { AiChipModel, ModelChip } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, settle } from "../dom.test-util";
// Its list is a chunk of its own: there already, as it is once the app has shown.
import "./ModelList";
import { useModelPicker } from "./ModelPicker";

vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const dom = domRoot({ before: () => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }), after: () => vi.unstubAllGlobals() });

const kimi = (id: string, endpoint: string): AiChipModel => ({ model: `@${id}/moonshotai/kimi-k3`, name: "Kimi K3", efforts: [], speeds: [], connection: { id, name: endpoint, model: "moonshotai/kimi-k3", maker: "Moonshot" } });
const MODELS: AiChipModel[] = [{ model: "claude-opus-5-6", name: "Opus 5.6", efforts: [], speeds: [] }, kimi("a1b2c3d4", "Acme"), kimi("e5f6a7b8", "Router")];

/** One its endpoint gives no name: the hub names it by its ID. */
const NAMELESS: AiChipModel = { model: "@c9d8e7f6/accounts/fast/models/kimi-k3", name: "accounts/fast/models/kimi-k3", efforts: [], speeds: [], connection: { id: "c9d8e7f6", name: "Fast", model: "accounts/fast/models/kimi-k3" } };

const picked: { chip: ModelChip; label: string }[] = [];
function Box() {
  const box = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const picker = useModelPicker((_start, _end, chip, label) => void picked.push({ chip, label }));
  return (
    <>
      {picker.popup}
      <textarea
        ref={box}
        value={text}
        onChange={(ev) => {
          setText(ev.target.value);
          picker.input(ev.target, ev.nativeEvent);
        }}
        onKeyDown={picker.onKeyDown}
      />
    </>
  );
}

const type = async (text: string) => {
  const box = dom.host.querySelector("textarea");
  if (box === null) throw new Error("no box");
  for (const data of text) {
    await act(async () => {
      const next = box.value + data;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, next);
      box.setSelectionRange(next.length, next.length);
      box.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data }));
      await Promise.resolve();
    });
    await settle();
  }
  await settle();
};
const lines = () => [...dom.host.querySelectorAll("[role='listbox'] > li")].map((x) => x.textContent);

const render = async (models: AiChipModel[]) => {
  picked.length = 0;
  const fake = fakeHub((tool) => Promise.resolve({ ok: true, output: tool === "ai_chip_catalog" ? { models } : { presets: [] } }));
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>
          <Box />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1, features: ["ai_chips", "ai_connections"] } });
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    await Promise.resolve();
  });
  await settle();
};

it("lists each endpoint's models under its name, finds them by it, and says whose a twin is", async () => {
  await render(MODELS);
  await type("/");
  expect(lines()).toEqual(["Models", "Opus 5.6", "Acme", "Kimi K3", "Router", "Kimi K3"]);
  await type("router");
  expect(lines()).toEqual(["Router", "Kimi K3"]);
  await act(async () => {
    dom.host.querySelector("[role='option']")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await Promise.resolve();
  });
  expect(picked).toEqual([{ chip: { model: "@e5f6a7b8/moonshotai/kimi-k3" }, label: "Kimi K3 from Router" }]);
});

it("lists a model without a name by its ID's last part, finds it by the whole ID, and picks it by that", async () => {
  await render([...MODELS, NAMELESS]);
  await type("/accounts/fast");
  // A "/" ends the search: an ID is found by any part of it.
  expect(lines()).toEqual([]);
  await type(" /accounts");
  expect(lines()).toEqual(["Fast", "kimi-k3"]);
  await act(async () => {
    dom.host.querySelector("[role='option']")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await Promise.resolve();
  });
  expect(picked).toEqual([{ chip: { model: NAMELESS.model }, label: "kimi-k3" }]);
});
