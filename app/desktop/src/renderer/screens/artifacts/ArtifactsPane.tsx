// A chat's Artifacts (W367, D292): the reports its lead or agents published with publish_artifact, the newest
// first, each one line, its title and when (who published it, its format and version in its hover); then the files
// sent in the chat, each opening here as its chat card's Open does (screens/files: in the wide panel, or this
// computer's app for Word, PowerPoint and zips), or saved. One artifact (`artifacts/<name>[/<version>]`, the
// wide panel) shows its newest version, or the one a card or link named, with a picker for every kept version:
// Markdown rendered in the app's own style (no raw HTML), HTML in a sandboxed frame of its own (HtmlFrame) with its
// scripts on and no network or reach into the app. Reads artifacts_list and artifact_get; artifacts.changed reads
// both again, so a new version shows while it is open.
import { Download } from "lucide-react";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ArtifactSummary, ChatFile, ProjectRef, ToolOutput } from "../../../shared/contracts";
import { glyphOf } from "../../../shared/files";
import { useData, useDataLayer, useToolQuery } from "../../src/data/react";
import { Button, Markdown, Select, Text, VirtualList, toast } from "../../ui";
import { GLYPHS } from "../chat/blocks/FileCard";
import { errorText } from "../settings/hub";
import { GroupLabel, PanelEmpty } from "../panel/folds";
import { navigate } from "../shell/navigation";
import { panelRoute, type ProjectKey } from "../shell/routes";
import { FileView } from "../files/FileView";
import { openChatFile } from "../files/open";
import { RemoveFile } from "../files/RemoveFile";
import { useFileVersions } from "../files/versions";
import { saySaved } from "../files/saved";
import { FormatIcon } from "./FormatIcon";
import { pageImageMenu } from "./pageFile";
import { HtmlFrame } from "./HtmlFrame";
import { fileDetail, rowDetail, versionLabel } from "./model";
import { when } from "../live/when";
import s from "./artifacts.module.css";

const refOf = (p: ProjectKey): ProjectRef => ({ machineId: p.machineId, projectId: p.projectId });

const open = (project: ProjectKey, artifact: string | null, version?: number) =>
  navigate(panelRoute(project, { tab: "artifacts", artifact, ...(version === undefined ? {} : { version }) }));

export { FormatIcon };

/** One artifact asks for the frame's wide width, so a report reads at a comfortable measure. */
export function ArtifactsTabView(props: { project: ProjectKey; artifact: string | null; version: number | undefined; file?: string | undefined; onWide: (wide: boolean) => void }) {
  const { project, artifact, version, file, onWide } = props;
  useLayoutEffect(() => {
    onWide(artifact !== null || file !== undefined);
  }, [artifact, file, onWide]);
  useLayoutEffect(() => () => onWide(false), [onWide]);
  if (artifact === null && file !== undefined) return <FileView key={file} project={project} attachmentId={file} />;
  return artifact === null ? <ArtifactsPane project={project} /> : <ArtifactView key={artifact} project={project} name={artifact} version={version} />;
}

function Loading({ label }: { label: string }) {
  return (
    <div className={s.skeleton} aria-busy="true" aria-label={label}>
      <span />
      <span />
    </div>
  );
}

type ArtifactsListItem =
  | { readonly kind: "artifact"; readonly key: string; readonly artifact: ArtifactSummary }
  | { readonly kind: "filesLabel"; readonly key: string; readonly count: number }
  | { readonly kind: "file"; readonly key: string; readonly file: ChatFile };

/** Virtualize past this many rows so hundreds of reports and files never mount hundreds of rows at once. */
const VIRTUALIZE_OVER = 24;
const artifactItemKey = (item: ArtifactsListItem) => item.key;
const artifactItemSize = (item: ArtifactsListItem) => (item.kind === "filesLabel" ? 30 : 36);

export function ArtifactsPane({ project }: { project: ProjectKey }) {
  const fresh = useData((st) => st.fresh);
  const list = useToolQuery("artifacts_list", { projectRef: refOf(project) });
  // Day-grained stamps: read once a mount.
  const [now] = useState(() => Date.now());
  const rows = list.data?.artifacts;
  const files = list.data?.files;
  const projectRef = useMemo(() => refOf(project), [project]);
  const items = useMemo<readonly ArtifactsListItem[]>(() => {
    if (rows === undefined) return [];
    const out: ArtifactsListItem[] = rows.map((artifact) => ({ kind: "artifact", key: `a:${artifact.name}`, artifact }));
    const fileList = files ?? [];
    if (fileList.length > 0) {
      out.push({ kind: "filesLabel", key: "label:files", count: fileList.length });
      for (const file of fileList) out.push({ kind: "file", key: `f:${file.attachmentId}`, file });
    }
    return out;
  }, [rows, files]);
  const renderListItem = useCallback(
    (item: ArtifactsListItem) =>
      item.kind === "artifact" ? (
        <ArtifactRow project={project} artifact={item.artifact} now={now} />
      ) : item.kind === "filesLabel" ? (
        <GroupLabel label="Files" count={item.count} />
      ) : (
        <FileRow project={projectRef} file={item.file} now={now} as="div" />
      ),
    [project, projectRef, now],
  );
  if (rows === undefined) {
    return (
      <div className={s.screen} data-screen={list.isError ? "artifacts.error" : "artifacts.loading"}>
        {!fresh ? (
          <div className={s.note}>
            <Text tone="quiet">Artifacts show once you’re connected.</Text>
          </div>
        ) : list.isError ? (
          <div className={s.note} role="alert">
            <Text tone="quiet">Couldn’t read the artifacts.</Text>
            <Button onClick={() => void list.refetch()}>Retry</Button>
          </div>
        ) : (
          <Loading label="Loading the artifacts" />
        )}
      </div>
    );
  }
  const fileList = files ?? [];
  if (rows.length === 0 && fileList.length === 0) {
    return (
      <div className={s.screen} data-screen="artifacts.empty">
        <PanelEmpty title="No artifacts yet" line="The reports and files the lead shares show here." />
      </div>
    );
  }
  if (rows.length + fileList.length > VIRTUALIZE_OVER) {
    return (
      <div className={s.screen} data-screen="artifacts">
        <div className={s.listWrap}>
          <VirtualList
            items={items}
            getKey={artifactItemKey}
            estimateSize={artifactItemSize}
            paddingStart={4}
            paddingEnd={16}
            aria-label="Artifacts"
            renderItem={renderListItem}
          />
        </div>
      </div>
    );
  }
  return (
    <div className={s.screen} data-screen="artifacts">
      <div className={s.rows}>
        {rows.length > 0 ? (
          <ul className={s.group} aria-label="Artifacts">
            {rows.map((a) => (
              <li key={a.name}>
                <ArtifactRow project={project} artifact={a} now={now} />
              </li>
            ))}
          </ul>
        ) : null}
        {fileList.length > 0 ? (
          <section aria-label="Files">
            <GroupLabel label="Files" count={fileList.length} />
            <ul className={s.group}>
              {fileList.map((f) => (
                <FileRow key={f.attachmentId} project={projectRef} file={f} now={now} />
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </div>
  );
}

const ArtifactRow = memo(function ArtifactRow({ project, artifact: a, now }: { project: ProjectKey; artifact: ArtifactSummary; now: number }) {
  return (
    <button type="button" className={s.row} data-artifact={a.name} title={rowDetail(a.newest)} onClick={() => open(project, a.name)}>
      <FormatIcon format={a.newest.format} className={s.icon} />
      <span className={s.title}>{a.newest.title}</span>
      <span className={s.when}>{when(a.newest.at, now)}</span>
    </button>
  );
});

/** A file sent in the chat, by its newest version: opens as its card's Open does, saves, or goes. */
const FileRow = memo(function FileRow({ project, file, now, as = "li" }: { project: ProjectRef; file: ChatFile; now: number; as?: "li" | "div" }) {
  const { hub } = useDataLayer();
  const removes = useFileVersions();
  const [busy, setBusy] = useState(false);
  const Glyph = GLYPHS[glyphOf(file.mime)];
  const act = async (what: "open" | "save") => {
    if (busy) return;
    if (what === "open" && openChatFile(project, file)) return;
    setBusy(true);
    const request = { projectRef: project, attachmentId: file.attachmentId };
    const out = await (what === "open" ? window.fleetd.files.open(hub, request) : window.fleetd.files.save(hub, request)).catch((e: unknown) => ({ ok: false as const, message: String(e) }));
    setBusy(false);
    if (what === "save") saySaved(out, file.name);
    else if (!out.ok) toast({ tone: "danger", title: `Couldn’t open ${file.name}`, description: out.message });
  };
  const Wrap = as;
  return (
    <Wrap className={s.fileItem}>
      <button type="button" className={s.row} data-file={file.name} title={fileDetail(file)} aria-busy={busy} onClick={() => void act("open")}>
        <Glyph aria-hidden className={s.icon} />
        <span className={s.title}>{file.name}</span>
        <span className={s.when}>{when(file.at, now)}</span>
      </button>
      <span className={s.acts}>
        <Button variant="quiet" size="sm" iconOnly icon={<Download />} aria-label={`Save ${file.name}`} title="Save…" disabled={busy} onClick={() => void act("save")} />
        {removes ? <RemoveFile project={project} file={file} /> : null}
      </span>
    </Wrap>
  );
});

function ArtifactView({ project, name, version }: { project: ProjectKey; name: string; version: number | undefined }) {
  const read = useToolQuery("artifact_get", { projectRef: refOf(project), name, ...(version === undefined ? {} : { version }) });
  const [now] = useState(() => Date.now());
  const got = read.data;
  if (got === undefined) {
    return (
      <div className={s.screen} data-screen={read.isError ? "artifact.error" : "artifact.loading"}>
        {read.isError ? (
          <div className={s.note} role="alert">
            <Text tone="quiet">{errorText(read.error)}</Text>
            <Button onClick={() => void read.refetch()}>Retry</Button>
          </div>
        ) : (
          <Loading label="Loading the artifact" />
        )}
      </div>
    );
  }
  return <Report project={project} name={name} got={got} now={now} />;
}

/** A report, with its versions to pick from and Download: a file someone without fleetd can open (reportPage.ts). */
function Report({ project, name, got, now }: { project: ProjectKey; name: string; got: ToolOutput<"artifact_get">; now: number }) {
  const doc = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const { artifact, versions } = got;
  const download = async () => {
    const drawn = doc.current?.firstElementChild;
    setBusy(true);
    try {
      const file = await import("./reportPage");
      const html = artifact.format === "html" ? file.htmlReportFile(got.content) : await file.reportPage(drawn ?? document.createElement("div"), artifact.title, new Date(artifact.at));
      const out = await window.fleetd.files.saveReport({ title: artifact.title, html, kind: artifact.format === "html" ? "page" : "document" });
      saySaved(out, artifact.title);
    } catch (e) {
      toast({ tone: "danger", title: `Couldn’t save ${artifact.title}`, description: errorText(e) });
    }
    setBusy(false);
  };
  const newest = versions[0]?.version ?? artifact.version;
  return (
    <div className={s.screen} data-screen={artifact.format === "html" ? "artifact.html" : "artifact"}>
      <header className={s.head}>
        <div className={s.titleRow}>
          <Text as="h2" size="lg" className={s.heading}>
            {artifact.title}
          </Text>
          <Button size="sm" variant="quiet" icon={<Download aria-hidden />} disabled={busy} onClick={() => void download()}>
            Download
          </Button>
        </div>
        {versions.length > 1 ? (
          <div className={s.toolbar}>
            <Select
              aria-label="Version"
              className={s.versions}
              value={String(artifact.version)}
              options={versions.map((v) => ({ value: String(v.version), label: versionLabel(v, newest, now) }))}
              onValueChange={(v) => open(project, name, Number(v) === newest ? undefined : Number(v))}
            />
            {artifact.version !== newest ? (
              <Button size="sm" variant="quiet" onClick={() => open(project, name)}>
                Show the newest
              </Button>
            ) : null}
          </div>
        ) : null}
      </header>
      {artifact.format === "html" ? (
        <HtmlFrame html={got.content} title={artifact.title} source={{ projectRef: refOf(project), name, version: artifact.version }} />
      ) : (
        <div className={s.scroll}>
          <div
            ref={doc}
            className={s.doc}
            onContextMenuCapture={(e) => {
              const img = e.target;
              if (!window.fleetd.files.pageImage || !(img instanceof HTMLImageElement) || !img.naturalWidth || !img.currentSrc.startsWith("data:")) return;
              e.preventDefault();
              void pageImageMenu(artifact.title, img.currentSrc);
            }}
          >
            <Markdown source={got.content} blocks={false} reports />
          </div>
        </div>
      )}
    </div>
  );
}
