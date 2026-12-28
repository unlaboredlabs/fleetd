// `browser_download_send` (the hub's hub/browser/downloads.ts): a person puts a file a screen's browser downloaded in
// the bot's chat, from the screen's card. The session lists what its browser downloaded (`downloads`, from its node's
// reports: ./calls.ts); the file named is read from the machine the screen ran on, a piece at a time (`read_download`,
// which reads only that session's own downloads folder and only a file the chat takes), stored as the person's own
// upload and sent as their message with it attached, as if they had attached it themselves (chat_send, with a
// request id of the screen and the name, so a second press returns the same message). The node keeps the files a day
// after the screen ends; past that, or with its machine away, the call says so.
//
// It waits on the machine, so it holds no transaction: the session is read in one, the file through the node with
// none open (the artifacts area's `readNodeFile`, a team's reads at once capped as chat_file's are), and the message
// sent in one of its own.
import type { BrowserDownloadSendInput, BrowserDownloadSendOutput } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { allows, type Call, isHuman, requireRole } from "../area.ts";
import { safeName, storeAttachment } from "../artifacts/attachments.ts";
import { chatFiles, readNodeFile } from "../artifacts/lead_calls.ts";
import { NotAsGiven } from "../artifacts/objects.ts";
import { chatSend } from "../chat/flow.ts";
import { getOn, runsOn } from "./store.ts";

const notFound = (id: string) => new ToolError("not_found", `No screen ${id}.`, "Call browser_sessions for the bot's screens.");

export async function browserDownloadSend(call: Omit<Call, "tx">, input: BrowserDownloadSendInput): Promise<BrowserDownloadSendOutput> {
  const { service, team, caller } = call;
  const id = input.sessionId;
  const { session, machine } = await service.db.transaction(team, async (tx) => {
    const session = await getOn(tx, id);
    if (!session) throw notFound(id);
    const r = session.projectRef;
    if (!allows(caller, "read", r.machineId)) throw notFound(id);
    if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person's device puts a screen's download in the chat.", "Use the fleetd app.");
    requireRole(caller, "operate", r.machineId);
    return { session, machine: await runsOn(tx, session) };
  });
  const listed = session.downloads?.find((d) => d.name === input.name);
  if (!listed) throw new ToolError("not_found", `Screen ${id} downloaded no ${input.name}.`, "Pick a name from the session's downloads (browser_sessions).");
  const r = session.projectRef;
  const changed = () => new ToolError("failed", `${listed.name} changed while it was read.`, "Try again in a moment.");
  const stored = await chatFiles(service).run(team, async () => {
    const { mime, source } = await readNodeFile(service, team, {
      machineId: machine,
      piece: (offset) => ({ op: "read_download", sessionId: id, name: listed.name, offset }),
      fix: "Its machine keeps a screen's downloads a day after it ends: past that, download it again.",
      changed,
    });
    try {
      return { mime, ...(await storeAttachment(service, team, source, safeName(listed.name), mime, caller.keyId, service.clock.now())) };
    } catch (error) {
      if (error instanceof NotAsGiven) throw changed();
      throw error;
    }
  });
  const sent = await service.db.transaction(team, (tx) =>
    chatSend({ ...call, tx }, { projectRef: r, text: "", attachments: [stored.attachmentId], clientRequestId: `download:${id}:${listed.name}` }),
  );
  const message = sent.message;
  return { attachmentId: stored.attachmentId, messageId: message.messageId };
}
