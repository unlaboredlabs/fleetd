// @vitest-environment happy-dom
// The web app's gate in Get started's look: each screen its bot, its title and one box with its one thing to do;
// an invitation joined or put off in turn, a refusal said in the box.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UiProvider } from "../renderer/ui";
import { Gate, type GateActions, type GateView } from "./Gate";
import type { AccountPreviewOutcome, DeleteAccountOutcome } from "../shared/cloud";
import { removedLine, type WebFailure } from "./session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const actions = {
  signIn: vi.fn(),
  signUp: vi.fn(),
  retry: vi.fn(),
  join: vi.fn(),
  later: vi.fn(),
  makeTeam: vi.fn(() => Promise.resolve<WebFailure | null>(null)),
  accountPreview: vi.fn(() => Promise.resolve<AccountPreviewOutcome>({ ok: true, preview: { email: "ada@example.com", deletes: [], leaves: [], blocked: [] } })),
  deleteAccount: vi.fn(() => Promise.resolve<DeleteAccountOutcome>({ ok: true, workspaces: [] })),
  deleted: vi.fn(),
  signOut: vi.fn(),
} satisfies GateActions;

const show = async (view: GateView) => {
  await act(async () => {
    root.render(
      <UiProvider>
        <Gate view={view} actions={actions} />
      </UiProvider>,
    );
    await Promise.resolve();
  });
};
const press = async (name: string) =>
  act(async () => {
    [...host.querySelectorAll("button")].find((b) => b.textContent === name)?.click();
    await Promise.resolve();
  });

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  for (const f of Object.values(actions)) f.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("a removed person reads which workspace they are no longer in, and whom to ask", async () => {
  await show({ at: "no-team", email: "lee@example.com", removed: removedLine(["Lantern Workshop"]) });
  expect(document.body.querySelector("h1")?.textContent).toBe("You’re no longer in Lantern Workshop");
  expect(document.body.textContent).toContain("Ask its owner if that’s a mistake.");
});

it("no workspace: Delete account reads what goes, asks for the email typed back, and starts the page over", async () => {
  await show({ at: "no-team", email: "lee@example.com", removed: "You were removed from acme." });
  actions.accountPreview.mockResolvedValueOnce({ ok: true, preview: { email: "lee@example.com", deletes: [], leaves: [], blocked: [] } });
  await press("Delete account…");
  await vi.waitFor(() => {
    expect(actions.accountPreview).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("Your sign-in and its history are erased.");
  });
  const input = document.body.querySelector<HTMLInputElement>("input[type=email]");
  if (input === null) throw new Error("no email field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "lee@example.com");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
  const remove = [...document.body.querySelectorAll("button")].find((b) => b.textContent === "Delete account");
  await act(async () => {
    remove?.click();
    await Promise.resolve();
  });
  expect(actions.deleteAccount).toHaveBeenCalledWith("lee@example.com");
  expect(actions.deleted).toHaveBeenCalledOnce();
});
