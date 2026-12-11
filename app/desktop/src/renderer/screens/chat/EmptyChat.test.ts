import { expect, it } from "vitest";
import type { ProjectRepo } from "../../../shared/contracts";
import { NO_REPO_STARTERS, STARTERS, startersOf } from "./EmptyChat";

const checkout = { machineId: "devbox", projectId: "hello" };
const hello: ProjectRepo = { checkout, name: "hello", repoId: "r1" };
const storefront: ProjectRepo = { checkout, name: "storefront", repoId: "r2", repoKey: "github.com/acme/storefront" };

it("offers code and CI starters only to a bot whose repo has a remote", () => {
  expect(startersOf(undefined)).toBe(NO_REPO_STARTERS);
  expect(startersOf([])).toBe(NO_REPO_STARTERS);
  // A cloud bot made with no repo: its own folder, no remote.
  expect(startersOf([hello])).toBe(NO_REPO_STARTERS);
  expect(startersOf([hello, storefront])).toBe(STARTERS);
});
