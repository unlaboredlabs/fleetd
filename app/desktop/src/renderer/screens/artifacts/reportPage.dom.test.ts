// @vitest-environment happy-dom
// A downloaded report is one page that needs nothing else and shows what the panel drew: the words, tables and charts on
// white with the styles they use, and none of the app's buttons, links into it, or rules for other screens.
import { afterEach, expect, it, vi } from "vitest";
import { htmlReportFile, reportPage } from "./reportPage";

vi.mock("../../ui/fileFonts", () => ({ fontFaces: (text: string) => Promise.resolve(text.includes("Zażółć") ? "@font-face{font-family:more}" : "") }));

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

const AT = new Date("2026-12-12T09:00:00Z");
const draw = (html: string): Element => {
  document.body.innerHTML = `<div>${html}</div>`;
  document.documentElement.dataset["theme"] = "dark";
  const el = document.body.firstElementChild;
  if (el === null) throw new Error("nothing drawn");
  return el;
};
const read = (html: string) => new DOMParser().parseFromString(html, "text/html");

it("keeps the words, the table and the chart, and drops what only works in the app", async () => {
  const drawn = draw(
    `<h2>Who owes</h2><p>See <a href="https://example.com/fees">the fees</a> and <a href="#/chat">the chat</a>.</p>
     <div><div role="group"><button>Chart</button><button>Table</button></div><div style="height: 220px"><svg width="600" height="220"><rect class="bar"></rect></svg></div></div>
     <table><thead><tr><th><button>Child<span aria-hidden="true">↓</span></button></th></tr></thead><tbody><tr><td>Noor</td></tr></tbody></table>`,
  );
  const page = read(await reportPage(drawn, "Autumn payments", AT));
  expect(page.title).toBe("Autumn payments");
  expect(page.documentElement.dataset["theme"]).toBe("light");
  expect(page.querySelector("h1")?.textContent).toBe("Autumn payments");
  expect(page.querySelectorAll("button, [role=group], script").length).toBe(0);
  expect(page.querySelector("th")?.textContent).toBe("Child");
  expect(page.querySelector("td")?.textContent).toBe("Noor");
  expect([...page.querySelectorAll("a")].map((x) => x.getAttribute("href"))).toEqual(["https://example.com/fees"]);
  expect(page.querySelector("p:not(.report-date)")?.textContent).toBe("See the fees and the chat.");
  expect(page.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 600 220");
  // The report on screen is left as it was.
  expect(drawn.querySelectorAll("button").length).toBe(3);
});

it("takes its title from a report that opens with one, and says it once", async () => {
  const page = read(await reportPage(draw("<h1>Autumn payments, 12 December</h1><p>Zażółć</p>"), "Autumn payments", AT));
  expect([...page.querySelectorAll("h1")].map((h) => h.textContent)).toEqual(["Autumn payments, 12 December"]);
  expect(page.querySelector("h1 + p.report-date")?.textContent).toContain("2026");
  expect(page.querySelector("style")?.textContent).toContain("font-family:more");
});

it("carries the styles it uses and no others, and can load nothing", async () => {
  const style = document.createElement("style");
  style.textContent = `[data-theme="light"]{--ink:#111} [data-theme="dark"]{--ink:#eee} .owed{color:red} .sidebar{color:blue} .owed:hover{color:green} @media (min-width: 1px){.owed{margin:3px} .sidebar{margin:4px}}`;
  document.head.append(style);
  const html = await reportPage(draw(`<h1>Owed</h1><p class="owed">£40</p>`), "Owed", AT);
  const css = read(html).querySelector("style")?.textContent ?? "";
  expect(css).toMatch(/--ink:\s*#111/u);
  expect(css).toMatch(/\.owed\s*\{\s*color:\s*red/u);
  expect(css).toMatch(/@media[^{]*\{\s*\.owed\s*\{\s*margin:\s*3px/u);
  expect(css).not.toMatch(/sidebar|#eee|green/u);
  expect(read(html).querySelector("meta[http-equiv]")?.getAttribute("content")).toMatch(/^default-src 'none'; style-src 'unsafe-inline'; img-src data:/u);
});

it("keeps an HTML report as its bot wrote it, able to run and to reach nothing", () => {
  const file = htmlReportFile("<!doctype html><title>Build times</title><script>draw()</script>");
  expect(file).toMatch(/^<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src/u);
  expect(file.endsWith("<title>Build times</title><script>draw()</script>")).toBe(true);
});
