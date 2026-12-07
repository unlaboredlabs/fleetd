
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { heldCache } from "./held.ts";

export default defineGroup({
  fixtures: (base) => [
    (() => {
      const f = Fixture.from(base("chat-long"), "offline-held", "The workspace doesn't answer; the last launch's cache holds the bots and storefront's chat, with one message queued.");
      const down = base("hub-unreachable").state;
      // The next attempt counted from this fixture's own clock, not the base's.
      f.state = down.phase === "retrying" ? { ...down, retryAt: Date.parse(f.now) + 8000 } : down;
      f.cache = heldCache(f, f.state.phase === "retrying" ? f.state.hub : "");
      return f;
    })(),
  ],
});
