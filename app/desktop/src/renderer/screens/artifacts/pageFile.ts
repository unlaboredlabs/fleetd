// A file a bot's page made and the person saves: the page's frame hands its bytes over (shared/artifactPage.ts), and the
// app saves them as it saves its own files.
import { dataUrl, PAGE_FILE_MAX, PAGE_FILE_TOO_BIG, PAGE_FILE_UNREADABLE } from "../../../shared/artifactLink";
import { pageFileName } from "../../../shared/files";
import type { SaveOutcome } from "../../../shared/hub";
import { saySaved } from "../files/saved";
import { errorText } from "../settings/hub";

const save = async (name: string, file: Blob | string): Promise<SaveOutcome> => {
  const bytes = typeof file === "string" ? dataUrl(file)?.bytes : file.size > PAGE_FILE_MAX ? "big" : new Uint8Array(await file.arrayBuffer());
  if (bytes === undefined) return { ok: false, message: PAGE_FILE_UNREADABLE };
  if (bytes === "big" || bytes.byteLength > PAGE_FILE_MAX) return { ok: false, message: PAGE_FILE_TOO_BIG };
  return window.fleetd.files.savePageFile({ name, bytes });
};

export const savePageFile = async (given: string, file: Blob | string): Promise<void> => {
  const name = pageFileName(given);
  saySaved(await save(name, file).catch((e: unknown) => ({ ok: false as const, message: errorText(e) })), name);
};
