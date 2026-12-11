import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { findLeaks, localWords } from "./leaks.ts";

const hits = (text: string) => localWords().filter(([, re]) => re.test(text));

afterEach(() => vi.restoreAllMocks());

it("a devbox's common account name is no banned word, but its home path and a person's own name are", () => {
  vi.stubEnv("CI", undefined);
  vi.spyOn(os, "hostname").mockReturnValue("devbox");
  const as = (username: string) =>
    vi
      .spyOn(os, "userInfo")
      .mockReturnValue({ username } as os.UserInfo<string>);
  as("user");
  expect(hits("the user asked")).toEqual([]);
  expect(findLeaks("/home/user/src")).toHaveLength(1);
  expect(findLeaks("/Users/user/src")).toHaveLength(1);
  as("wynnjones");
  expect(hits("hi wynnjones")).toHaveLength(1);
  vi.unstubAllEnvs();
});
