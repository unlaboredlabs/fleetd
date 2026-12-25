// A file in a message as a card: its kind's glyph, name, kind and size, with Open and Save. Open shows a table, a
// sheet, a note, JSON, a PDF, text or code in the wide panel (screens/files), reading only what it shows; Word,
// PowerPoint and zips open in this computer's app for their type, where main reads the file from the workspace
// (main/files.ts), or save on the web. A lead's `file` block, and any file a message carries that isn't an image. A
// file sent again corrected says which version each card is ("Version 2"). While one comes, the card says how much
// ("4.1 of 20.3 MB") over a thin bar along its foot, and Cancel stops it.
import { Download, File, FileArchive, FileImage, FileSpreadsheet, FileText, Presentation, type LucideIcon } from "lucide-react";
import { glyphOf, type FileGlyph } from "../../../../shared/files";
import { useDataLayer } from "../../../src/data/react";
import { kindWord } from "../../files/cardKind";
import { openChatFile } from "../../files/open";
import { saySaved } from "../../files/saved";
import { cancelTransfer, runTransfer, transferShare, transferWords, useTransfer } from "../../files/transfers";
import { useFileVersion } from "../../files/versions";
import { Button, Text, toast, Truncate } from "../../../ui";
import { fmtBytes } from "../attachments";
import type { ProjectRef } from "../slots";
import b from "./blocks.module.css";

export const GLYPHS: Record<FileGlyph, LucideIcon> = {
  pdf: FileText,
  doc: FileText,
  text: FileText,
  sheet: FileSpreadsheet,
  slides: Presentation,
  zip: FileArchive,
  image: FileImage,
  file: File,
};

export type CardFile = { readonly attachmentId: string; readonly name: string; readonly mime: string; readonly bytes: number | undefined };

/** A caption worth showing under the card: none when it only says the file's name again, which the card shows. */
export const ownCaption = (caption: string | undefined, name: string): string | undefined => {
  const said = caption?.trim().replace(/^`(.*)`$/u, "$1");
  return said === undefined || said === "" || said.toLowerCase() === name.trim().toLowerCase() ? undefined : caption;
};

export function FileCard({ project, file, caption }: { project: ProjectRef | undefined; file: CardFile; caption?: string | undefined }) {
  const { hub } = useDataLayer();
  const transfer = useTransfer(hub, file.attachmentId);
  const glyph = glyphOf(file.mime);
  const Glyph = GLYPHS[glyph];
  const kind = kindWord(file.name, file.mime);
  const said = ownCaption(caption, file.name);
  const version = useFileVersion(project, file.attachmentId);
  const meta = [kind, file.bytes === undefined ? undefined : fmtBytes(file.bytes), version === undefined ? undefined : `Version ${String(version)}`].filter((w) => w !== undefined).join(" · ");
  // Before the first byte: Open says so, and Save keeps the card as it is while its dialog asks where.
  const words = transfer === undefined ? meta : (transferWords(transfer, file.bytes) ?? (transfer.what === "open" ? "Opening…" : meta));
  const act = async (what: "open" | "save") => {
    if (project === undefined || transfer !== undefined) return;
    if (what === "open" && openChatFile(project, file)) return;
    const out = await runTransfer(hub, file.attachmentId, what, (id) => {
      const request = { projectRef: project, attachmentId: file.attachmentId, transfer: id };
      return (what === "open" ? window.fleetd.files.open(hub, request) : window.fleetd.files.save(hub, request)).catch((e: unknown) => ({ ok: false as const, message: String(e) }));
    });
    if (out === undefined) return;
    if (what === "save") saySaved(out, file.name);
    else if (!out.ok && !("cancelled" in out)) toast({ tone: "danger", title: `Couldn’t open ${file.name}`, description: out.message });
  };
  return (
    <div className={b.fileCard} data-block="file">
      <div className={b.fileRow} data-busy={transfer === undefined ? undefined : ""} onDoubleClick={() => void act("open")}>
        <span className={b.fileGlyph} data-glyph={glyph} aria-hidden>
          <Glyph />
        </span>
        <span className={b.fileText}>
          {/* A file name is a machine token: the code voice, as the composer's chips show it. */}
          <span data-text="code">
            <Truncate size="sm" mono expand="none">
              {file.name}
            </Truncate>
          </span>
          <Text size="xs" tone="quiet" tabular aria-live="polite">
            {words}
          </Text>
        </span>
        {project === undefined ? null : transfer === undefined ? (
          <span className={b.fileActions}>
            <Button variant="secondary" onClick={() => void act("open")}>
              Open
            </Button>
            <Button variant="ghost" iconOnly icon={<Download />} aria-label={`Save ${file.name}`} title="Save…" onClick={() => void act("save")} />
          </span>
        ) : (
          <span className={b.fileActions}>
            <Button variant="ghost" onClick={() => void cancelTransfer(transfer)}>
              Cancel
            </Button>
          </span>
        )}
        {transfer?.done === undefined ? null : (
          <span
            className={b.fileTrack}
            role="progressbar"
            aria-label={transfer.what === "open" ? `Opening ${file.name}` : `Saving ${file.name}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(transferShare(transfer) * 100)}
          >
            <span className={b.fileBar} style={{ transform: `scaleX(${String(transferShare(transfer))})` }} />
          </span>
        )}
      </div>
      {said !== undefined ? (
        <Text size="xs" tone="quiet">
          {said}
        </Text>
      ) : null}
    </div>
  );
}
