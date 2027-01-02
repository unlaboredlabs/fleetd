// A restart at each step of a landing without a pull request.
import { describe, test } from "bun:test";
import { landingRestarts } from "fleetd/fakes/train";
import { landingOn, setup } from "./landing_kit.ts";

setup();

describe("direct", () => landingRestarts(test, (setup) => landingOn("direct", setup), { groups: false, skipped: "ci_failed" }));
