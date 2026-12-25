// The thread that masks what sessions' conversations hold (./masking.ts): one job after another.
import type { SessionCopy } from "../../shared/sessions.ts";
import { copyOf, readTranscript } from "./copy.ts";
import { type Conversation, scrubConversation } from "./scrub.ts";

export type MaskJob = { secrets: [name: string, value: string][]; filled: [name: string, value: string][] } & (
  | { scrub: Conversation }
  | { copy: { sessionId: string; projectId: string; cwd: string; configDir: string }; held: { offset: number; sha256: string } | undefined }
);
export type MaskReply = { id: number; copy?: SessionCopy } | { id: number; error: string };

declare const self: Worker;

self.onmessage = async ({ data: { id, job } }: MessageEvent<{ id: number; job: MaskJob }>) => {
  try {
    if ("scrub" in job) {
      scrubConversation(job.scrub, job.secrets, job.filled);
      postMessage({ id } satisfies MaskReply);
      return;
    }
    const { configDir, ...session } = job.copy;
    const raw = await readTranscript(configDir, session.cwd, session.sessionId);
    postMessage({ id, copy: copyOf({ ...session, raw, secrets: job.secrets, filled: job.filled }, job.held) } satisfies MaskReply);
  } catch (error) {
    postMessage({ id, error: (error as Error).message } satisfies MaskReply);
  }
};
