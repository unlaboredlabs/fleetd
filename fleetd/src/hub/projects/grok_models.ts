// Subscription access is per sign-in, even when a workspace also has an xAI key.
// The shared list includes the beta if any account has it. A start checks the actual payer separately.
import { catalogOf, GROK_5_BETA, type ServedModels } from "../../shared/ai_models.ts";
import type { ClaudeAccount, ModelSubscription } from "../../shared/contracts.ts";
import type { GrokBeta, GrokSignin } from "../../shared/sessions.ts";

export type Holder = GrokSignin & { machine: string; connectedAt: string };
export function noGrokBeta(account?: ClaudeAccount) {
  const login = account?.kind === "hub" ? "The workspace xAI key" : "The selected Grok sign-in";
  return `${login} has no access to Grok 5 Beta — pick another model or use a login with access.`;
}

export function holder(personId: string, sub: ModelSubscription | undefined, ready: (machine: string) => boolean): Holder | undefined {
  const copy = sub?.sealedOn.find(s => ready(s.machineId));
  return sub && copy && { personId, fingerprint: copy.fingerprint, machine: copy.machineId, connectedAt: sub.connectedAt };
}

export function holders(subs: Map<string, ModelSubscription>, ready: (machine: string) => boolean): Holder[] {
  return [...subs].flatMap(([person, sub]) => holder(person, sub, ready) ?? []);
}

type Entry = { fingerprint: string; connectedAt: string; until: number; access?: boolean; late?: boolean; asking?: Promise<void> };

export class GrokLists {
  private entries = new Map<string, Entry>();
  connected: Holder[] = [];

  constructor(private now: () => number, private fresh: number, private retry: number) {}

  forget(person: string) {
    this.entries.delete(person);
  }

  private match(h: Holder) {
    const entry = this.entries.get(h.personId);
    return entry?.fingerprint === h.fingerprint && entry.connectedAt === h.connectedAt ? entry : undefined;
  }

  allowed(h: Holder) {
    const entry = this.match(h);
    return entry?.access === true && entry.until > this.now();
  }

  includeBeta(out: ServedModels, signins = this.connected) {
    if (!signins.some(h => this.allowed(h))) return;
    // Never add a subscription's grant to the key's own cached set.
    const models = out.xai ?? catalogOf("xai").map(m => m.id);
    out.xai = new Set([...models, GROK_5_BETA]);
  }

  async check(h: Holder, ask: (signin: GrokSignin) => Promise<GrokBeta | undefined>, waitMs?: number, changed?: () => void) {
    let entry = this.match(h);
    if (!entry) {
      entry = { fingerprint: h.fingerprint, connectedAt: h.connectedAt, until: 0 };
      this.entries.set(h.personId, entry);
    }
    const cached = entry;
    if (cached.until <= this.now()) {
      cached.asking ??= ask({ personId: h.personId, fingerprint: h.fingerprint }).catch(() => undefined).then(result => {
        const before = cached.access;
        const now = this.now();
        const valid = result && result.expiresAtMs > now && typeof result.access === "boolean";
        cached.access = valid ? result.access : undefined;
        cached.until = valid ? Math.min(now + this.fresh, result.expiresAtMs) : now + this.retry;
        cached.asking = undefined;
        const visible = cached.access === true;
        if (this.match(h) === cached && (visible !== (before === true) || visible && cached.late)) changed?.();
        cached.late = false;
      });
      if (waitMs === undefined) await cached.asking;
      else if (waitMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<"late">(resolve => (timer = setTimeout(() => resolve("late"), waitMs)));
        if (await Promise.race([cached.asking, late]) === "late") cached.late = true;
        clearTimeout(timer);
      } else cached.late = true;
    }
    return this.allowed(h);
  }
}
