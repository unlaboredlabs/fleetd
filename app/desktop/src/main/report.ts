// A report saved as a file someone without fleetd can open. A Markdown report comes as one page of HTML, drawn by the
// app and holding all it needs (renderer/screens/artifacts/reportPage.ts), and is printed to a PDF here: in a page nobody
// sees, with no JavaScript and no preload, in a session of its own that reaches only that page. An HTML report is saved
// as the page it is, and so is a file a bot's page made (shared/artifactPage.ts hands it over).
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { app, BrowserWindow, session, WebContentsView, type Session, type WebContents } from "electron";
import { pageFileName, reportFileName } from "../shared/files";
import type { SaveOutcome } from "../shared/hub";
import type { PageFileRequest, ReportRequest } from "../shared/ipc";
import { ARTIFACT_SCHEME } from "./artifactFrames";
import { showSaveDialog } from "./dialogs";
import { savedAt } from "./files";

const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

/** Where paper is US Letter; everywhere else it is A4. */
const LETTER: ReadonlySet<string> = new Set(["US", "CA", "MX", "PH", "CL", "CO", "VE", "CR", "GT", "SV", "NI", "PA", "DO", "PR"]);

/** The pages being printed, by address. */
const pages = new Map<string, string>();
let printing: Session | undefined;

/** The session they load in: in memory, and it reaches nothing but them. */
const printSession = (): Session => {
  if (printing !== undefined) return printing;
  printing = session.fromPartition("fleetd-report");
  printing.protocol.handle(ARTIFACT_SCHEME, ({ url }) => {
    const html = pages.get(url);
    return html === undefined ? new Response("Not found", { status: 404 }) : new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP } });
  });
  printing.webRequest.onBeforeRequest(({ url }, callback) => {
    callback({ cancel: !pages.has(url) && !url.startsWith("data:") });
  });
  return printing;
};

/** The page as a PDF. */
export const printReport = async (html: string): Promise<Buffer> => {
  const own = printSession();
  const page = `${ARTIFACT_SCHEME}://${randomBytes(16).toString("hex")}/`;
  pages.set(page, html);
  const { webContents } = new WebContentsView({ webPreferences: { session: own, sandbox: true, contextIsolation: true, javascript: false } });
  try {
    await webContents.loadURL(page);
    return await webContents.printToPDF({
      pageSize: LETTER.has(app.getLocaleCountryCode().toUpperCase()) ? "Letter" : "A4",
      printBackground: true,
      margins: { top: 0.7, bottom: 0.7, left: 0.7, right: 0.7 },
      generateTaggedPDF: true,
      generateDocumentOutline: true,
    });
  } finally {
    pages.delete(page);
    webContents.close();
  }
};

/** Asks where to save a `what`, as `name`; cancelled is a bare `{ ok: true }`: nothing to say. */
const saveAs = async (what: "file" | "report", name: string, sender: WebContents, bytes: () => Promise<string | Uint8Array> | string | Uint8Array): Promise<SaveOutcome> => {
  const picked = await showSaveDialog(BrowserWindow.fromWebContents(sender), { title: `Save ${what}`, defaultPath: name });
  if (picked.canceled || picked.filePath === "") return { ok: true };
  try {
    await writeFile(picked.filePath, await bytes());
    return savedAt(picked.filePath);
  } catch (error) {
    return { ok: false, message: `The ${what} couldn't be saved: ${error instanceof Error ? error.message : String(error)}` };
  }
};

/** Saves the report under its title. */
export const saveReport = ({ title, html, kind }: ReportRequest, sender: WebContents, print = printReport): Promise<SaveOutcome> =>
  saveAs("report", reportFileName(title, kind === "document" ? "pdf" : "html"), sender, () => (kind === "document" ? print(html) : html));

/** Saves a file a bot's page made, under the page's name for it. */
export const savePageFile = ({ name, bytes }: PageFileRequest, sender: WebContents): Promise<SaveOutcome> => saveAs("file", pageFileName(name), sender, () => bytes);
