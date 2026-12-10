
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parsedBlock } from "./MarkdownBody";

describe("parsedBlock", () => {

  it("keeps a block with fleetd-block chips apart from the same words a person wrote", () => {
    const md = "```fleetd-block\n{}\n```";
    expect(parsedBlock(md, true)).not.toBe(parsedBlock(md, false));
  });

  it("keeps a block with structured mentions apart from the same plain text without mentions", () => {
    const md = "Check with @Shop on this.";
    const plain = parsedBlock(md, false, true);
    const mentioned = parsedBlock(md, false, true, [{ kind: "bot", name: "Shop", href: "#/project/devbox/p_shop" }]);
    expect(mentioned).not.toBe(plain);
  });

  it("renders plain prose with the fast path and falls back to full markdown for syntax, URLs, entities and refs", () => {
    const single = renderToStaticMarkup(parsedBlock("All checks passed on the branch.", false, true));
    expect(single).toBe('<p dir="auto">All checks passed on the branch.</p>');

    const multi = renderToStaticMarkup(parsedBlock("Line one.\nLine two.", false, true));
    expect(multi).toBe('<p dir="auto">Line one.<br/>Line two.</p>');

    const collapsed = renderToStaticMarkup(parsedBlock("Line one.\nLine two.", false, false));
    expect(collapsed).toBe('<p dir="auto">Line one.\nLine two.</p>');

    // Markdown syntax, inline code, HTML entities, URLs and fleetd refs must go through full markdown.
    expect(renderToStaticMarkup(parsedBlock("See **bold** and `code`.", false, true))).toContain("<strong>bold</strong>");
    expect(renderToStaticMarkup(parsedBlock("A &amp; B", false, true))).toBe('<p dir="auto">A &amp; B</p>');
    expect(renderToStaticMarkup(parsedBlock("Visit https://fleetd.sh now.", false, true))).toContain("<a ");
    expect(renderToStaticMarkup(parsedBlock("- one\n- two", false, true))).toContain("<ul>");
    expect(renderToStaticMarkup(parsedBlock("Checked T12 yesterday.", false, true))).toContain("T12");
  });
});
