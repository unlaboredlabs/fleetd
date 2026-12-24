/**
 * The long chat of today's app's stream-in-long fixture with its bot at work on a question, then a whole answer every
 * second: what a person sees of a reply in either app.
 */
interface Message {
  readonly seq: number;
  readonly author: string;
  readonly state: string;
  readonly text: string;
}

export const answers = async (to: string): Promise<void> => {
  const fixture = await Bun.file(`${import.meta.dir}/../../desktop/fixtures/stream-in-long.json`).json();
  const [first] = fixture.frames;
  first.snapshot.chats[0].leadWorking = true;
  const says = (frame: any): Message | undefined => frame.event?.data?.message;
  const kept = fixture.frames.filter((f: any) => f.t !== "chat_delta" && says(f)?.state !== "streaming");
  // Its chat is history before anything waits: the scenes take the first long wait for the start of what comes live.
  for (const f of kept) if (f.afterMs !== undefined) f.afterMs = 2;
  const written: string = fixture.frames.filter((f: any) => f.t === "chat_delta").map((f: any) => f.delta.append).join("");
  const model = kept.findLast((f: any) => says(f)?.author === "human");
  const last = kept.findLast((f: any) => says(f) !== undefined).event;
  const message = (n: number, author: string, text: string, afterMs: number) => {
    const f = structuredClone(model);
    const [seq, at] = [says(kept.at(-1))!.seq + n, new Date(Date.parse(last.at) + n * 1000).toISOString()];
    Object.assign(f, { afterMs });
    Object.assign(f.event, { seq: last.seq + n, at });
    Object.assign(f.event.data, { seq, author, messageId: `m${String(seq)}` });
    Object.assign(f.event.data.message, { seq, author, text, messageId: `m${String(seq)}`, createdAt: at });
    return f;
  };
  const parts = written.split(/\n\n(?=## )/u);
  const replies = Array.from({ length: 10 }, (_, i) => message(i + 3, "lead", parts[i % parts.length] ?? "", i === 0 ? 10_000 : 1000));
  const asked = message(1, "human", "And the discounts?", 2);
  const { projectRef } = first.snapshot.chats[0];
  const working = structuredClone(asked);
  Object.assign(working.event, { seq: asked.event.seq + 1, type: "chat.waiting", summary: "The lead's turn" });
  working.event.data = { projectRef, needsYou: false, leadWorking: true, lastSeq: asked.event.data.seq, lastMessageAt: asked.event.at };
  // What it is on, which today's app says beside its face.
  const live = kept.find((f: any) => f.t === "live");
  const activity = { activity: { kind: "tool", name: "Edit", detail: "src/checkout/discounts.ts" }, since: asked.event.at };
  live.frame.lanes.push({ ...live.frame.lanes[0], laneId: `lead:${projectRef.machineId}/${projectRef.projectId}`, activity, status: "working" });
  fixture.frames = [...kept, asked, working, ...replies];
  await Bun.write(to, JSON.stringify(fixture));
};
