import { describe, expect, it } from "vitest";
import { chooseKind, countAfter, keptChoices, parseDotEnv, pastedVars, shownValue, type KindChoices } from "./projectModel";

const AT = "2026-10-19T10:00:00.000Z";

describe("Settings → Bots", () => {
  it("reads a pasted .env: comments, export, quotes and a later line winning", () => {
    const vars = parseDotEnv(
      [
        "# local",
        "",
        "export DATABASE_URL=postgres://localhost/app",
        "API_URL = https://staging.example # the staging one",
        `GREETING="hello\\nworld"`,
        "RAW='a # not a comment'",
        "STRIPE_KEY=sk_old",
        "STRIPE_KEY=sk_test_42",
        "ANTHROPIC_API_KEY=sk-ant-bot",
        "ANTHROPIC_BASE_URL=https://api.example",
        "OPENAI_API_KEY=sk-openai-bot",
        "GEMINI_API_KEY=gem-bot",
        "not a line",
        "1BAD=x",
        "FLEETD_THREAD_ID=x",
      ].join("\r\n"),
    );
    const byName = Object.fromEntries(vars.map((v) => [v.name, v]));
    expect(vars.map((v) => v.name)).toEqual(["DATABASE_URL", "API_URL", "GREETING", "RAW", "STRIPE_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "GEMINI_API_KEY", "1BAD", "FLEETD_THREAD_ID"]);
    expect(byName["DATABASE_URL"]).toMatchObject({ value: "postgres://localhost/app", kind: "secret", problem: null });
    expect(byName["API_URL"]?.value).toBe("https://staging.example");
    expect(byName["GREETING"]?.value).toBe("hello\nworld");
    expect(byName["RAW"]?.value).toBe("a # not a comment");
    // Every pasted variable starts as a secret, whatever its name: a URL may hold a password.
    expect(byName["STRIPE_KEY"]).toMatchObject({ value: "sk_test_42", kind: "secret", problem: null });
    expect(byName["ANTHROPIC_API_KEY"]).toMatchObject({ value: "sk-ant-bot", kind: "secret", problem: null });
    expect(byName["ANTHROPIC_BASE_URL"]).toMatchObject({ value: "https://api.example", kind: "secret", problem: null });
    expect(byName["OPENAI_API_KEY"]).toMatchObject({ value: "sk-openai-bot", kind: "secret", problem: null });
    expect(byName["GEMINI_API_KEY"]).toMatchObject({ value: "gem-bot", kind: "secret", problem: null });
    expect(byName["1BAD"]?.problem).toBeTruthy();
    expect(byName["FLEETD_THREAD_ID"]?.problem).toContain("a bot can't set it");
    expect(byName["FLEETD_THREAD_ID"]?.problem).not.toContain("Claude");
  });

  it("starts a pasted DATABASE_URL as a secret, like any other name", () => {
    expect(parseDotEnv("DATABASE_URL=demo\nCOLOR=blue\nWEBHOOK=demo").map(({ name, kind }) => [name, kind])).toEqual([
      ["DATABASE_URL", "secret"],
      ["COLOR", "secret"],
      ["WEBHOOK", "secret"],
    ]);
  });

  it("keeps a Plain choice for the value it was made for only", () => {
    const kinds = (text: string, choices: KindChoices) => pastedVars(text, choices).map(({ name, kind }) => [name, kind]);
    const first = "DATABASE_URL=demo\nCOLOR=blue";
    const color = pastedVars(first, new Map()).find((v) => v.name === "COLOR");
    if (color === undefined) throw new Error("no COLOR");
    const plain = chooseKind(new Map(), color, "plain");
    expect(kinds(first, plain)).toEqual([
      ["DATABASE_URL", "secret"],
      ["COLOR", "plain"],
    ]);
    // Another line changing keeps it; COLOR's own value changing starts it as a secret again, and going back doesn't revive it.
    expect(kinds("DATABASE_URL=other\nCOLOR=blue", keptChoices(plain, "DATABASE_URL=other\nCOLOR=blue"))).toEqual([
      ["DATABASE_URL", "secret"],
      ["COLOR", "plain"],
    ]);
    expect(kinds("COLOR=green", plain)).toEqual([["COLOR", "secret"]]);
    const replaced = keptChoices(plain, "COLOR=green");
    expect(replaced.size).toBe(0);
    expect(kinds(first, keptChoices(replaced, first))).toEqual([
      ["DATABASE_URL", "secret"],
      ["COLOR", "secret"],
    ]);
    // A plain choice's empty value is allowed; a secret's isn't.
    const empty = pastedVars("EMPTY=", new Map())[0];
    if (empty === undefined) throw new Error("no EMPTY");
    expect(empty.problem).toBe("Type or paste the value.");
    expect(pastedVars("EMPTY=", chooseKind(new Map(), empty, "plain"))[0]).toMatchObject({ kind: "plain", problem: null });
  });

  it("shows a secret by fingerprint, never a value", () => {
    expect(shownValue({ name: "K", kind: "secret", fingerprint: "ab12cd34", bytes: 9, updatedAt: AT })).toBe("secret · ab12cd34");
    expect(shownValue({ name: "U", kind: "plain", value: "x", bytes: 1, updatedAt: AT })).toBe("x");
    expect(countAfter([{ name: "K", kind: "plain", value: "", bytes: 0, updatedAt: AT }], ["K", "L"])).toBe(2);
  });

  it("reads a quoted value over several lines: a certificate chain, a service account's JSON", () => {
    const chain = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIU\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\nMIIBrDCCAVKgAwIBAgIU\n-----END CERTIFICATE-----";
    const json = '{\n  "type": "service_account",\n  "private_key": "-----BEGIN PRIVATE KEY-----\\nMIIE\\n-----END PRIVATE KEY-----\\n"\n}';
    const vars = parseDotEnv([`TLS_CHAIN="${chain}" # the staging chain`, "AFTER=1", `SA_JSON='${json}'`, "LAST=2"].join("\n"));
    const byName = Object.fromEntries(vars.map((v) => [v.name, v]));
    expect(vars.map((v) => v.name)).toEqual(["TLS_CHAIN", "AFTER", "SA_JSON", "LAST"]);
    expect(byName["TLS_CHAIN"]?.value).toBe(chain);
    expect(byName["AFTER"]?.value).toBe("1");
    // '…' keeps a JSON's own \n escapes as they are.
    expect(byName["SA_JSON"]?.value).toBe(json);
    expect(byName["LAST"]?.value).toBe("2");
    expect(vars.every((v) => v.problem === null)).toBe(true);
  });
});
