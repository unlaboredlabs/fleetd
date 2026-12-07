// The ATS rules, and app.config.ts's settings under them: plain HTTP to a hub at any address, raw IPs included.
import type { ConfigContext } from "expo/config";
import { describe, expect, it } from "vitest";
import config from "../app.config";
import { problems } from "./ats";

const infoPlist = config({ projectRoot: process.cwd() } as ConfigContext).ios?.infoPlist ?? {};

describe("app.config.ts", () => {
  it("lets plain HTTP reach a hub at any address", () => {
    expect(problems(infoPlist)).toEqual([]);
  });
});
