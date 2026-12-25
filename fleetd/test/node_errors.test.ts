import { describe, expect, test } from "bun:test";
import { ExecutorError } from "../src/hub/executor/error.ts";
import { fromExecutor as fromExecutorRules } from "../src/hub/executor/rules.ts";
import { NodeCommandError } from "../src/hub/link/commands.ts";
import { fromExecutor, offline } from "../src/hub/link/node_errors.ts";
import { RUNNER_ID } from "../src/shared/sandbox.ts";

describe("node_errors", () => {
  test("dropped connection to fleetd's computers says plainly what happened without internal id or computer advice", () => {
    const raw = new NodeCommandError(RUNNER_ID, "lost", `the connection to ${RUNNER_ID} dropped while the command ran`);
    const wrapped = ExecutorError.failed(RUNNER_ID, "project", raw.message);
    wrapped.cause = raw;

    for (const err of [fromExecutor(wrapped), fromExecutorRules(wrapped), fromExecutor(raw)]) {
      expect(err.code).toBe("failed");
      expect(err.message).toBe("The connection to fleetd's computers dropped before it finished.");
      expect(err.fix).toBe("Try again.");
      expect(err.message).not.toMatch(/\bhosted\b/);
      expect(err.fix).not.toContain("check that the computer is online");
    }
  });

  test("relayed or causeless dropped connection on fleetd's computers gets the same plain message", () => {
    const relayed = new NodeCommandError(RUNNER_ID, "lost", `the link to ${RUNNER_ID}'s node dropped while the command ran`);
    const wrappedRelayed = ExecutorError.failed(RUNNER_ID, "project", relayed.message);
    wrappedRelayed.cause = relayed;

    const causeless = ExecutorError.failed(RUNNER_ID, "project", `the connection to ${RUNNER_ID} dropped while the command ran`);

    for (const err of [fromExecutor(wrappedRelayed), fromExecutor(causeless)]) {
      expect(err.message).toBe("The connection to fleetd's computers dropped before it finished.");
      expect(err.fix).toBe("Try again.");
    }
  });

  test("offline, timeout and other failures on fleetd's computers never name hosted or a computer to check", () => {
    const off = offline(RUNNER_ID);
    expect(off.code).toBe("machine_offline");
    expect(off.message).toBe("fleetd's computers aren't reachable right now.");
    expect(off.fix).toBe("Try again.");

    for (const err of [fromExecutor(ExecutorError.notConnected(RUNNER_ID)), fromExecutorRules(ExecutorError.notConnected(RUNNER_ID))]) {
      expect(err.code).toBe("machine_offline");
      expect(err.message).toBe("fleetd's computers aren't reachable right now.");
      expect(err.fix).toBe("Try again.");
    }

    const noReply = new NodeCommandError(RUNNER_ID, "no_reply", `${RUNNER_ID} did not answer within 180 s`);
    const wrappedTimeout = ExecutorError.failed(RUNNER_ID, "project", noReply.message);
    wrappedTimeout.cause = noReply;
    expect(fromExecutor(wrappedTimeout).message).toBe("fleetd's computers didn't answer in time.");
    expect(fromExecutor(wrappedTimeout).fix).toBe("Try again.");

    const other = ExecutorError.failed(RUNNER_ID, "project", `${RUNNER_ID} refused the call`);
    const mapped = fromExecutor(other);
    expect(mapped.message).toBe("fleetd's computers couldn't finish the request: fleetd's computers refused the call");
    expect(mapped.fix).toBe("Try again.");
    expect(mapped.message).not.toMatch(/\bhosted\b/);
  });

  test("a person's own machine keeps its name and the online/latest-fleetd advice", () => {
    const raw = new NodeCommandError("devbox", "lost", "the connection to devbox dropped while the command ran");
    const wrapped = ExecutorError.failed("devbox", "project", raw.message);
    wrapped.cause = raw;

    for (const err of [fromExecutor(wrapped), fromExecutorRules(wrapped)]) {
      expect(err.code).toBe("failed");
      expect(err.message).toContain("devbox");
      expect(err.fix).toBe("Try again. If it keeps failing, check that the computer is online and runs the latest fleetd.");
    }

    const off = fromExecutor(ExecutorError.notConnected("devbox"));
    expect(off.code).toBe("machine_offline");
    expect(off.message).toBe("Machine devbox is offline.");
    expect(off.fix).toBe("Start fleetd on devbox or check its network, then try again.");
  });
});
