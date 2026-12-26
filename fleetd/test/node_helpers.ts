// A node for the screens' tests: the node core's real `Node` (src/node/api.ts) on a fresh home under $TMPDIR, its
// lead relay and link stood in by the test, which answers its lead calls and delivers the hub's frames.
import { Node } from "../src/node/api.ts";
import type { Transport } from "../src/node/browser/cdp.ts";
import type { LeadRelay } from "../src/node/lead/index.ts";
import type { LinkContext } from "../src/node/link/index.ts";
import { tempHome } from "./helpers.ts";

export type TestNode = {
  node: Node;
  /** The hub's side of the node's link and lead calls. */
  link: {
    sent: Record<string, unknown>[];
    calls: { op: string; args: Record<string, unknown> }[];
    /** How a test answers a lead call: its result, or a thrown ToolError. */
    answer: (op: string, args: Record<string, unknown>, threadId?: string) => Promise<Record<string, unknown>>;
    deliver(frame: { t: string } & Record<string, unknown>): void;
  };
  /** agent-mcp's side of the node's socket. */
  local: { call(op: string, call: Record<string, unknown>, thread?: string): Promise<unknown> };
  done(): void;
};

/** `on`: the home of a node before, which this one starts on as a restarted node does (the test removes it). */
export function testNode(machineId = "devbox", config: Record<string, unknown> = {}, on?: string): TestNode {
  const home = on ? { dir: on, done: () => {} } : tempHome();
  const link: TestNode["link"] = {
    sent: [],
    calls: [],
    answer: async () => ({}),
    deliver(frame) {
      node.area("link").handler(frame.t)?.(frame as never, ctx);
    },
  };
  const relay = {
    async call(frame: { id: string; call: { op: string } & Record<string, unknown>; threadId?: string }) {
      const { op, ...args } = frame.call;
      link.calls.push({ op, args });
      try {
        return { id: frame.id, result: { ...(await link.answer(op, args, frame.threadId)), op } };
      } catch (e) {
        const err = e as { toJSON?: () => unknown; message: string };
        return { id: frame.id, error: err.toJSON ? err.toJSON() : { code: "failed", message: err.message } };
      }
    },
  } as unknown as LeadRelay;
  const node = new Node(home.dir, { hub: "http://127.0.0.1:1", machineId, ...config } as never, relay);
  const ctx = { send: (f: Record<string, unknown>) => link.sent.push(f), hubCaps: [] } as unknown as LinkContext;
  node.area("link").linked(ctx);
  return {
    node,
    link,
    local: {
      async call(op, call, thread) {
        const answer = await node.area("local").answer(thread ?? "", { id: op, cwd: "/", call: { ...call, op } });
        if (answer.error) {
          const e = answer.error as { code: string; message: string };
          throw Object.assign(new Error(e.message), { code: e.code });
        }
        return answer.result;
      },
    },
    done: home.done,
  };
}

/** A browser that answers every command with its method, with one blank page by default. */
export function fakeBrowser(targetInfos = [{ targetId: "P1", type: "page", url: "about:blank" }]): Transport & {
  got: Record<string, unknown>[];
  emit: (method: string, params: Record<string, unknown>, sessionId?: string) => void;
} {
  let deliver: (text: string) => void = () => {};
  const got: Record<string, unknown>[] = [];
  return {
    got,
    emit: (method, params, sessionId) => deliver(JSON.stringify({ method, params, sessionId })),
    send(text) {
      const m = JSON.parse(text) as { id: number; method: string; params?: { targetId?: string } };
      got.push(m);
      const result =
        m.method === "Target.getTargets"
          ? { targetInfos }
          : m.method === "Target.createTarget"
            ? { targetId: "C1" }
            : m.method === "Target.attachToTarget"
              ? {
                  sessionId:
                    m.params?.targetId === "C1"
                      ? "check-s"
                      : m.params?.targetId === "P1" && got.filter((g) => g.method === "Target.attachToTarget" && (g.params as { targetId?: string } | undefined)?.targetId === "P1").length === 1
                        ? "broker-s"
                        : "driver-s",
                }
              : { echo: m.method };
      queueMicrotask(() => deliver(JSON.stringify({ id: m.id, result })));
      return true;
    },
    onMessage: (fn) => (deliver = fn),
    onClose: () => {},
    close: () => {},
  };
}
