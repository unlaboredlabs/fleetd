import { describe, expect, it } from "vitest";
import { packTexts } from "../scripts/notices";
import { licenceTexts } from "./licences";
import notices from "./notices.json";

describe("the licence texts", () => {
  it("read back as the packages ship them", () => {
    const texts = ["MIT License\n\nCopyright © Meta", "", "“As is” 日本 🚀"];
    expect(licenceTexts(packTexts(texts))).toEqual(texts);
  });

  it("hold one for every package that ships one", () => {
    const texts = licenceTexts(notices.texts);
    for (const p of notices.packages) if (p.text !== -1) expect(texts[p.text], p.name).toMatch(/\S/u);
    expect(texts.length).toBe(Math.max(...notices.packages.map((p) => p.text)) + 1);
  });
});
