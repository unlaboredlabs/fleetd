// A small Excel workbook made here, for the screens and tests that open one: its parts stored in a zip, as Excel writes
// them, with a yellow box, a theme's dark heading and the columns' widths.
import { crc32 } from "node:zlib";

/** The parts in a zip, stored. */
export const zipOf = (parts: Readonly<Record<string, string>>): Buffer => {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(parts)) {
    const data = Buffer.from(text);
    const path = Buffer.from(name);
    const sizes = Buffer.alloc(12);
    sizes.writeUInt32LE(crc32(data), 0);
    sizes.writeUInt32LE(data.length, 4);
    sizes.writeUInt32LE(data.length, 8);
    const names = Buffer.alloc(4);
    names.writeUInt16LE(path.length, 0);
    const local = Buffer.concat([Buffer.from("504b0304140000000000000021" + "00", "hex"), sizes, names, path, data]);
    const where = Buffer.alloc(14);
    where.writeUInt32LE(at, 10);
    directory.push(Buffer.concat([Buffer.from("504b0102140014000000000000002100", "hex"), sizes, names, where, path]));
    locals.push(local);
    at += local.length;
  }
  const dir = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directory.length, 8);
  end.writeUInt16LE(directory.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...locals, dir, end]);
};

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** The cell styles below, by what they are for. */
export const STYLE = { plain: 0, heading: 1, box: 2, title: 3, owed: 4, date: 5 } as const;

const STYLES = `${HEAD}<styleSheet xmlns="${MAIN}">
<fonts count="5"><font><sz val="11"/><color theme="1"/></font><font><b/><sz val="11"/><color theme="0"/></font><font><b/><sz val="14"/><color rgb="FF000000"/></font><font><color rgb="FFC00000"/></font><font/></fonts>
<fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor theme="4" tint="-0.25"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFF2A8"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFFFFF"/></patternFill></fill></fills>
<cellXfs count="6"><xf numFmtId="0" fontId="0" fillId="4"/><xf numFmtId="0" fontId="1" fillId="2" applyFill="1"/><xf numFmtId="0" fontId="0" fillId="3"/><xf numFmtId="0" fontId="2" fillId="0"/><xf numFmtId="2" fontId="3" fillId="0"/><xf numFmtId="14" fontId="0" fillId="0"/></cellXfs>
</styleSheet>`;

const THEME = `${HEAD}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1></a:clrScheme></a:themeElements></a:theme>`;

export type SheetCell = string | number | null | { readonly v: string | number | null; readonly s: number };

const escaped = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

const cellXml = (cell: SheetCell, ref: string): string => {
  const { v, s } = cell === null || typeof cell !== "object" ? { v: cell, s: 0 } : cell;
  if (v === null) return s === 0 ? "" : `<c r="${ref}" s="${String(s)}"/>`;
  return typeof v === "number" ? `<c r="${ref}" s="${String(s)}"><v>${String(v)}</v></c>` : `<c r="${ref}" s="${String(s)}" t="inlineStr"><is><t>${escaped(v)}</t></is></c>`;
};

/** One sheet as a workbook, its columns as wide as `widths` (in Excel's characters; 0 hides one). */
export const workbookOf = (name: string, rows: readonly (readonly SheetCell[])[], widths: readonly number[] = []): Buffer => {
  const cols = widths.map((w, i) => `<col min="${String(i + 1)}" max="${String(i + 1)}" width="${String(w)}" customWidth="1"${w === 0 ? ' hidden="1"' : ""}/>`).join("");
  const data = rows.map((cells, r) => `<row r="${String(r + 1)}">${cells.map((c, i) => cellXml(c, `${String.fromCharCode(65 + i)}${String(r + 1)}`)).join("")}</row>`).join("");
  return zipOf({
    "xl/workbook.xml": `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="${escaped(name)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/styles.xml": STYLES,
    "xl/theme/theme1.xml": THEME,
    "xl/worksheets/sheet1.xml": `${HEAD}<worksheet xmlns="${MAIN}">${cols === "" ? "" : `<cols>${cols}</cols>`}<sheetData>${data}</sheetData></worksheet>`,
  });
};
