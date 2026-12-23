import { expect, it, vi } from "vitest";
import { installHost } from "./github";

const team = { origin: "https://acme.example", key: "device", name: "Acme" };

it("asks the desktop's cloud team for GitCafe's address and opens exactly that page", async () => {
  const url = "https://cafe.example/signin?state=once";
  const request = vi.fn(() => Promise.resolve(Response.json({ url })));
  const open = vi.fn(() => Promise.resolve());
  expect(await installHost(request, team, "gitcafe", open)).toEqual({ ok: true });
  expect(request).toHaveBeenCalledWith("https://acme.example/hosts/v1/install", expect.objectContaining({
    method: "POST",
    headers: { authorization: "Bearer device", "content-type": "application/json" },
    body: JSON.stringify({ host: "gitcafe" }),
  }));
  expect(open).toHaveBeenCalledWith(url);
});

it("keeps a refusal's reason and next step and never opens a refused or non-https address", async () => {
  const failure = { code: "failed", message: "Origin is already connected.", fix: "Disconnect it first." };
  const open = vi.fn();
  expect(await installHost(() => Promise.resolve(Response.json(failure, { status: 409 })), team, "origin", open)).toEqual({ ok: false, failure });
  expect((await installHost(() => Promise.resolve(Response.json({ url: "file:///test" })), team, "origin", open)).ok).toBe(false);
  expect(open).not.toHaveBeenCalled();
});
