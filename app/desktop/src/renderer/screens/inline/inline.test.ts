import { describe, expect, it } from "vitest";
import data from "../../../../fixtures/inline/items.json";
import type { ChatItem, CommandApprovalItem, HumanRequest, Machine, SecretRequestItem, SecureInput } from "../../../shared/contracts";
import { approvalOffline, approvalOutcome, approvalTitle, failureLine, needsConfirm, OFFLINE_LINE, secretEnvLines, secretOutcome, secretTarget, secretTitle, shellLine, signInAsks, withRequest, authenticatorProblem, signInReady, signInSend } from "./request";
import signIns from "../../../../fixtures/inline/sign-in.json";

const items = data.items as unknown as ChatItem[];
const secret = (id: string): SecretRequestItem => {
  const it = items.find((x) => x.requestId === id);
  if (it?.kind !== "secret_request") throw new Error(`no secret ${id}`);
  return it;
};
const approval = (id: string): CommandApprovalItem => {
  const it = items.find((x) => x.requestId === id);
  if (it?.kind !== "command_approval") throw new Error(`no approval ${id}`);
  return it;
};
const key = "a".repeat(43) + "=";
const devbox = (m: Partial<Machine>): Record<string, Machine> => ({
  devbox: { machineId: "devbox", name: "devbox", status: "online", lastSeenAt: "", nodeVersion: "1", tags: [], ...m },
});

describe("a secret request", () => {
  it("says where the value lands and seals to that machine's key", () => {
    expect(secretTarget(devbox({ boxPubKey: key }), secret("Q1"))).toEqual({
      ok: true,
      machine: "devbox",
      boxPubKey: key,
      where: "as STRIPE_SECRET_KEY in /srv/storefront/.env on devbox",
    });
    expect(secretTarget(devbox({ boxPubKey: key }), secret("Q2"))).toMatchObject({ where: "to /srv/storefront/.cdn-token on devbox" });
  });

  it("names the order whose agents an order: sink's variable reaches", () => {
    const order = { ...secret("Q1"), sink: "order:devbox:W27", envName: "DATABASE_URL" };
    expect(secretTarget(devbox({ boxPubKey: key }), order)).toEqual({
      ok: true,
      machine: "devbox",
      boxPubKey: key,
      where: "as DATABASE_URL for W27's agents on devbox, until the order closes",
    });
    expect(secretTarget(devbox({ boxPubKey: key }), { ...order, sink: "order:devbox:27" }).ok).toBe(false);
  });

  it("says why it can't be saved now, with what to do", () => {
    const cases: Array<[Record<string, Machine>, SecretRequestItem, string]> = [
      [devbox({}), secret("Q1"), "Update fleetd on devbox"],
      [devbox({ status: "offline", boxPubKey: key }), secret("Q1"), "back online"],
      [{}, secret("Q1"), "Add that machine"],
      [devbox({ boxPubKey: key }), { ...secret("Q1"), sink: "env:devbox:relative" }, "a destination"],
    ];
    for (const [machines, item, fix] of cases) {
      const t = secretTarget(machines, item);
      expect(t.ok).toBe(false);
      if (!t.ok && !("offline" in t)) expect(t.fix).toContain(fix);
      else throw new Error(`expected a fix for ${item.requestId}`);
    }
  });

  it("offline, checks no machine: a launch from the disk cache holds none, and the hub may well know it", () => {
    // No machines at all, as at a cold launch from the cache: never "The hub doesn't know the machine".
    expect(secretTarget({}, secret("Q1"), false)).toEqual({ ok: false, offline: true });
    expect(secretTarget(devbox({ status: "offline", boxPubKey: key }), secret("Q1"), false)).toEqual({ ok: false, offline: true });
    expect(OFFLINE_LINE.secret).toBe("Offline: save it once the workspace is back.");
    // A request that names no destination says so either way: that is the request, not the connection.
    expect(secretTarget({}, { ...secret("Q1"), sink: "env:devbox:relative" }, false)).toMatchObject({ ok: false, fix: expect.stringContaining("a destination") as unknown });
  });

  it("afterwards folds to saved or not needed, and never the value or its fingerprint", () => {
    expect(secretOutcome(secret("Q1"))).toBeUndefined();
    expect(secretOutcome(secret("Q2"))).toEqual({ tone: "success", text: "Secret saved" });
    expect(secretOutcome(secret("Q3"))?.text).toBe("Request withdrawn");
    // The folded row names it in the lead's words, not by its key.
    expect(secretTitle(secret("Q2"))).toBe("The deploy token for the CDN");
  });
});

describe("a command approval", () => {
  it("shows the exact command, quoting only what needs it, and the secrets it gets by name", () => {
    expect(shellLine(["git", "commit", "-m", "it's done"])).toBe(`git commit -m 'it'\\''s done'`);
    const gated = (id: string) => {
      const g = approval(id).gated;
      if (g === undefined) throw new Error(`${id} runs no command`);
      return g;
    };
    expect(shellLine(gated("Q4").argv)).toBe("pnpm run migrate --env staging");
    expect(secretEnvLines(gated("Q4"))).toEqual(["`DATABASE_URL` gets the secret `staging.db_url`"]);
    expect(secretEnvLines(gated("Q5"))).toEqual([]);
  });

  it("offline, an open one says why it can't be answered; an answered one says nothing more", () => {
    expect(approvalOffline("open", false)).toBe("Offline: approve once the workspace is back.");
    expect(approvalOffline("open", true)).toBeUndefined();
    expect(approvalOffline("approved", false)).toBeUndefined();
  });

  it("waits for Approve / Deny, then folds to one line that says how long it ran", () => {
    expect(approvalOutcome(approval("Q4"))).toBeUndefined();
    expect(approvalOutcome(approval("Q5"))).toEqual({ tone: "success", text: "Approved, ran in 12s" });
    expect(approvalOutcome(approval("Q6"))).toEqual({ tone: "danger", text: "Approved, ran in 4s · exit 1" });
    expect(approvalOutcome(approval("Q11"))).toEqual({ tone: "danger", text: "Approved, didn't run" });
    expect(approvalOutcome(approval("Q8"))?.text).toBe("Denied, nothing ran");
    expect(approvalOutcome(approval("Q9"))?.text).toBe("Approved, running…");
    // A session's tool prompt runs in the session, never reported back: approved is all it ever says, not running.
    expect(approvalOutcome({ ...approval("Q8"), state: "approved" })).toEqual({ tone: "quiet", text: "Approved" });
    // An older hub records no finish time: no duration rather than a wrong one.
    const { finishedAt: _, ...unfinished } = approval("Q5");
    expect(approvalOutcome(unfinished)?.text).toBe("Approved and ran");
    // A signal or the timeout ended it: no exit code.
    const { exitCode: __, ...stopped } = approval("Q5");
    expect(approvalOutcome(stopped)).toEqual({ tone: "warning", text: "Approved, stopped after 12s" });
    // Approved while the node was offline: open again; the item shows the hub's note and asks again.
    expect(approvalOutcome(approval("Q7"))).toBeUndefined();
    // A state from a newer hub never shows as a raw word.
    expect(approvalOutcome({ ...approval("Q4"), state: "queued_on_node" })?.text).toBe("Changed in a newer fleetd. Update the app to see it.");
    expect(secretOutcome({ ...secret("Q1"), state: "sealed_pending" })?.text).toBe("Changed in a newer fleetd. Update the app to see it.");
  });

  it("asks once more only for a command that can't be undone", () => {
    expect(["Q4", "Q5", "Q6", "Q7", "Q8", "Q10"].filter((id) => needsConfirm(approval(id)))).toEqual(["Q4", "Q7"]);
  });

  it("folds to what it was about, as plain text", () => {
    expect(approvalTitle(approval("Q4"))).toBe("Run the database migration on the staging box: it adds the share_snapshots table");
    // A tool prompt is always the lead's (F1838).
    expect(approvalTitle(approval("Q8"))).toBe("The lead wanted to use Bash");
  });

  it("folds a first visit to the site it allowed or not (F1839)", () => {
    const visit = { ...approval("Q8"), permission: { threadId: "t-lead", requestId: "perm-9", toolName: "Bash", summary: "agent-browser open https://duckduckgo.com", site: "duckduckgo.com" } };
    expect([approvalOutcome({ ...visit, state: "approved" })?.text, approvalTitle(visit)]).toEqual(["Allowed", "duckduckgo.com"]);
    expect(approvalOutcome(visit)?.text).toBe("Not allowed");
  });
});

describe("a failed answer", () => {
  it("is one plain sentence by the error's code, never the hub's message", () => {
    expect(failureLine("approve", { code: "failed" }, "devbox")).toEqual({ text: "Not approved: something went wrong.", retry: true });
    expect(failureLine("save", { code: "timeout" }, "devbox")).toEqual({ text: "Not saved: no answer in time.", retry: true });
    expect(failureLine("deny", { code: "disconnected" }, "devbox")).toEqual({ text: "Not denied: you're offline.", retry: true });
    expect(failureLine("save", { code: "machine_offline" }, "devbox")).toEqual({ text: "Not saved: devbox is offline.", retry: true });
    expect(failureLine("save", { code: "invalid" }, "devbox").retry).toBe(true);
    // Trying again can't help: no Retry.
    expect(failureLine("approve", { code: "forbidden" }, "devbox")).toEqual({ text: "Not approved: this computer can't answer for devbox.", retry: false });
    expect(failureLine("approve", { code: "invalid" }, "devbox")).toEqual({ text: "Not approved: it was already answered.", retry: false });
    expect(failureLine("deny", { code: "not_found" }, "devbox").retry).toBe(false);
    // A code from a newer hub still reads as a sentence.
    expect(failureLine("approve", { code: "rate_limited" }, "devbox").text).toBe("Not approved: something went wrong.");
  });
});

describe("the item as the request says it is now", () => {
  const posted = (id: string): ChatItem => {
    const it = items.find((x) => x.requestId === id);
    if (it === undefined) throw new Error(`no item ${id}`);
    return it;
  };
  const request = (r: Partial<HumanRequest> & Pick<HumanRequest, "requestId" | "kind" | "state">): HumanRequest => ({
    projectRef: { machineId: "devbox", projectId: "storefront" },
    text: "",
    createdAt: "2026-10-20T10:00:00.000Z",
    ...r,
  });

  it("takes the request's state, fingerprint and run result over the item it was posted as", () => {
    const stored = withRequest(posted("Q1"), request({ requestId: "Q1", kind: "secret", state: "stored", evidence: "fingerprint 0a1b2c3d", secret: { key: "stripe.test_key", sink: "env:devbox:/srv/storefront/.env", fingerprint: "0a1b2c3d" } }));
    expect(stored).toMatchObject({ state: "stored", fingerprint: "0a1b2c3d" });
    // Evidence that only records the outcome (here a hash) never becomes the item's note.
    expect("note" in stored).toBe(false);
    const ran = withRequest(
      posted("Q4"),
      request({ requestId: "Q4", kind: "approval", state: "ran", exitCode: 2, outputTail: "boom", evidence: "exit 2 on devbox", answeredAt: "2026-10-20T10:00:00.000Z", finishedAt: "2026-10-20T10:01:05.000Z" }),
    );
    expect(ran).toMatchObject({ state: "ran", exitCode: 2, outputTail: "boom" });
    expect(approvalOutcome(ran as CommandApprovalItem)).toEqual({ tone: "danger", text: "Approved, ran in 1m05s · exit 2" });
    const failed = withRequest(posted("Q4"), request({ requestId: "Q4", kind: "approval", state: "failed", evidence: "not run on devbox: no workspace" }));
    expect(failed).toMatchObject({ state: "failed", note: "not run on devbox: no workspace" });
  });

  it("leaves the item alone without a matching request", () => {
    expect(withRequest(posted("Q4"), undefined)).toEqual(posted("Q4"));
    expect(withRequest(posted("Q4"), request({ requestId: "Q9", kind: "approval", state: "ran" }))).toEqual(posted("Q4"));
  });
});

describe("sign-in forms", () => {
  const [saved, code, waiting] = signIns.items as unknown as [SecretRequestItem, SecretRequestItem, SecretRequestItem & ChatItem];
  it("folds to what was filled, and whether it went in the vault", () => {
    expect(secretOutcome(saved)).toEqual({ tone: "success", text: "Filled in, saved to Vault" });
    expect(secretOutcome({ ...code, state: "stored" })).toEqual({ tone: "success", text: "Code filled in" });
    expect(secretOutcome({ ...code, state: "stored", secureInput: { ...(code.secureInput as SecureInput), signIn: { fields: ["otp"], saved: { itemId: "V1", label: "Shop" } } } })).toEqual({ tone: "success", text: "Code filled in, secret saved to Vault" });
    expect(secretOutcome({ ...waiting, state: "stored" })).toEqual({ tone: "success", text: "Filled in" });
    expect(secretOutcome(waiting)).toBeUndefined();
    expect(secretTitle(saved)).toBe("Sign in to Devbox Store");
  });
  it("asks for a whole login, or the code alone", () => {
    expect(signInAsks(["password"])).toEqual(["username", "password"]);
    expect(signInAsks(["username", "password", "otp"])).toEqual(["username", "password", "otp"]);
    expect(signInAsks(["otp"])).toEqual(["otp"]);
  });
  it("checks an authenticator secret as the workspace does: a site's base32 key or a QR code's otpauth://totp/ link", () => {
    expect(authenticatorProblem("")).toBeUndefined();
    expect(authenticatorProblem("jbsw y3dp ehpk 3pxp")).toBeUndefined();
    expect(authenticatorProblem("otpauth://totp/Shop:ada?secret=JBSWY3DPEHPK3PXP&issuer=Shop&digits=8&period=60&algorithm=SHA256")).toBeUndefined();
    expect(authenticatorProblem("JBSWY3DPEHPK3PX")).toContain("too short");
    expect(authenticatorProblem("JBSWY3DPEHPK3PX1")).toContain("letters A to Z and digits 2 to 7");
    expect(authenticatorProblem("otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1")).toContain("counted codes");
    expect(authenticatorProblem("otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=MD5")).toContain("algorithm");
    expect(authenticatorProblem("otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=4")).toContain("length or period");
  });
  it("lets a secret stand in for a code, never a password, and saves a code's form only for its secret", () => {
    const KEY = "JBSWY3DPEHPK3PXP";
    expect(signInReady(["otp"], {})).toBe(false);
    expect(signInReady(["otp"], { totp: KEY })).toBe(true);
    expect(signInReady(["otp"], { totp: "JBSW" })).toBe(false);
    expect(signInReady(["username", "password"], { username: "a", totp: KEY })).toBe(false);
    expect(signInReady(["username", "password"], { username: "a", password: "b", totp: KEY })).toBe(true);
    expect(signInSend(["otp"], { otp: "123456" }, true, true)).toEqual({ values: { otp: "123456" }, save: false });
    expect(signInSend(["otp"], { totp: ` ${KEY} ` }, false, true)).toEqual({ values: { otp: "", totp: KEY }, save: true });
    expect(signInSend(["username", "password"], { username: "a", password: "b", totp: KEY }, false, false)).toEqual({ values: { username: "a", password: "b", totp: KEY }, save: false });
  });
  it("takes the request's vault login once saved, and why it wasn't", () => {
    const request = { requestId: waiting.requestId, state: "stored", evidence: "not saved to the vault: the vault is locked", secureInput: { ...waiting.secureInput, signIn: { fields: ["username", "password"] } } } as unknown as HumanRequest;
    const shown = withRequest(waiting, request) as SecretRequestItem;
    expect(shown.state).toBe("stored");
    expect(shown.note).toBe("not saved to the vault: the vault is locked");
    expect(failureLine("fill", { code: "invalid" }, "devbox").text).toBe("Not filled in: the sign-in page wasn't showing these fields. Try again in a moment, or tell the agent in the chat.");
  });
  it("reads Dismissed once a person dismissed it, and Request withdrawn once the workspace closed it", () => {
    const withdrawn = (answeredBy: string) => withRequest(waiting, { requestId: waiting.requestId, state: "withdrawn", answeredBy, secureInput: waiting.secureInput } as unknown as HumanRequest) as SecretRequestItem;
    expect(secretOutcome(withdrawn("human:ada-laptop"))).toEqual({ tone: "quiet", text: "Dismissed" });
    expect(secretOutcome(withdrawn("hub"))).toEqual({ tone: "quiet", text: "Request withdrawn" });
    expect(failureLine("dismiss", { code: "offline" }, "devbox")).toEqual({ text: "Not dismissed: you're offline.", retry: true });
  });
});
