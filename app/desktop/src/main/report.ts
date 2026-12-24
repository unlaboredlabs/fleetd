// A report saved as a file someone without fleetd can open. A Markdown report comes as one page of HTML, drawn by the
// app and holding all it needs (renderer/screens/artifacts/reportPage.ts), and is printed to a PDF here: in a page nobody
// sees, with no JavaScript and no preload, in a session of its own that reaches only that page. An HTML report is saved
// as the page it is.
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { app, BrowserWindow, dialog, session, shell, WebContentsView, type Session, type WebContents } from "electron";
import { reportFileName } from "../shared/files";
import type { OpenOutcome } from "../shared/hub";
import type { ReportRequest } from "../shared/ipc";
import { ARTIFACT_SCHEME } from "./artifactFrames";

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

/** Asks where to save the report, under its title; cancelled is `{ ok: true }` too: nothing to say. */
export const saveReport = async ({ title, html, kind }: ReportRequest, sender: WebContents, print = printReport): Promise<OpenOutcome> => {
  const win = BrowserWindow.fromWebContents(sender);
  const options = { title: "Save report", defaultPath: reportFileName(title, kind === "document" ? "pdf" : "html") };
  const picked = win === null ? await dialog.showSaveDialog(options) : await dialog.showSaveDialog(win, options);
  if (picked.canceled || picked.filePath === "") return { ok: true };
  try {
    await writeFile(picked.filePath, kind === "document" ? await print(html) : html);
    shell.showItemInFolder(picked.filePath);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: `The report couldn't be saved: ${error instanceof Error ? error.message : String(error)}` };
  }
};
