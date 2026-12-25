// A picture in the composer before it goes: a small square of it, its name and size in its tooltip, dimmed while it
// uploads and edged in red if it didn't, with remove (and Try again) at its corner. A click shows it large, as the
// viewer shows a sent one, from the file on this computer; after the app quit, from the workspace, which has it.
import { Dialog as D } from "radix-ui";
import { RotateCw, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, cx, Text, Tooltip } from "../../ui";
import { fmtBytes } from "./attachments";
import { useToolQuery } from "../../src/data/react";
import type { Attached } from "./drafts";
import type { ProjectRef } from "./slots";
import c from "./pictureChip.module.css";
import v from "./viewer.module.css";

export function PictureChip({ project, a, onRemove, onRetry }: { project: ProjectRef; a: Attached & { thumb: NonNullable<Attached["thumb"]> }; onRemove: () => void; onRetry: (() => void) | undefined }) {
  const [open, setOpen] = useState(false);
  const failed = a.upload !== undefined && !a.upload.ok;
  const state = a.upload === undefined ? "uploading…" : a.upload.ok ? fmtBytes(a.bytes) : "didn’t upload";
  return (
    <span className={cx(c.thumb, failed && c.thumbFailed)} data-attached={a.name} data-uploading={a.upload === undefined ? "" : undefined}>
      <Tooltip content={`${a.name} · ${state}`}>
        <button type="button" className={c.thumbOpen} aria-label={`Show ${a.name}`} onClick={() => setOpen(true)}>
          <img src={a.thumb.src} alt="" draggable={false} />
        </button>
      </Tooltip>
      <span className={c.thumbTools}>
        {onRetry !== undefined ? (
          <button type="button" className={c.thumbTool} aria-label={`Try ${a.name} again`} onClick={onRetry}>
            <RotateCw aria-hidden />
          </button>
        ) : null}
        <button type="button" className={c.thumbTool} aria-label={`Remove ${a.name}`} onClick={onRemove}>
          <X aria-hidden />
        </button>
      </span>
      {!open ? null : a.thumb.picture !== undefined ? (
        <FromFile file={a.thumb.picture} name={a.name} onClose={() => setOpen(false)} />
      ) : a.upload?.ok === true ? (
        <FromWorkspace project={project} attachmentId={a.upload.ref.attachmentId} name={a.name} onClose={() => setOpen(false)} />
      ) : null}
    </span>
  );
}

function FromFile({ file, name, onClose }: { file: File; name: string; onClose: () => void }) {
  const [src, setSrc] = useState<string | undefined>(undefined);
  useEffect(() => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" && setSrc(reader.result);
    reader.readAsDataURL(file);
    return () => reader.abort();
  }, [file]);
  return <Large src={src} name={name} onClose={onClose} />;
}

function FromWorkspace({ project, attachmentId, name, onClose }: { project: ProjectRef; attachmentId: string; name: string; onClose: () => void }) {
  const got = useToolQuery("attachment_get", { projectRef: project, attachmentId });
  const src = got.data === undefined ? undefined : `data:${got.data.mime};base64,${got.data.dataB64}`;
  return <Large src={src} failed={got.error?.message} name={name} onClose={onClose} />;
}

function Large({ src, failed, name, onClose }: { src: string | undefined; failed?: string | undefined; name: string; onClose: () => void }) {
  return (
    <D.Root open onOpenChange={(o) => !o && onClose()}>
      <D.Portal>
        <D.Overlay className={v.backdrop} />
        <D.Content className={v.viewer} data-viewer aria-label={name} aria-describedby={undefined} onClick={(e) => e.target === e.currentTarget && onClose()}>
          <figure className={v.figure} onClick={(e) => e.target === e.currentTarget && onClose()}>
            {src === undefined ? (
              <Text size="sm" tone="quiet">
                {failed ?? "Loading…"}
              </Text>
            ) : (
              <img className={v.image} src={src} alt={name} />
            )}
            <figcaption className={v.caption}>
              <Text size="sm">{name}</Text>
            </figcaption>
          </figure>
          <D.Close asChild>
            <Button className={v.close} variant="quiet" iconOnly aria-label="Close">
              <X />
            </Button>
          </D.Close>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
