// A youth club's bot that writes no code: a report with a chart and a table, slides, and a fee sheet it corrected once,
// with what a search finds of them (screens/palette/found.ts) and what each preview reads (screens/files).
import { fold, marksOf } from "./marks.ts";
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { type Draft, firstProject, writeChat } from "../kit/chat.ts";
import { at } from "../kit/ids.ts";
import { STYLE, workbookOf } from "../kit/xlsx.ts";

const REPORT = `# Choosing booking software

Three tools take bookings and payments for a club our size. **Book Club Fees is the one to pick**: it costs least at 96 children and lets a family pay by the month.

\`\`\`stats
[{"label":"Children","value":"96"},{"label":"Cheapest a year","value":"£312"},{"label":"Hours saved a term","value":"14"}]
\`\`\`

## What each costs a year

\`\`\`chart
{"type":"bar","x":["60 children","96 children","140 children"],"unit":"£","series":[{"name":"Book Club Fees","values":[240,312,420]},{"name":"Clubmate","values":[300,480,700]},{"name":"Term Desk","values":[540,540,540]}]}
\`\`\`

| Tool | Monthly payments | Texts to families | The landlord's calendar |
|---|---|---|---|
| Book Club Fees | Yes | 4p each | Reads it |
| Clubmate | Yes, for £8 a month | Included | No |
| Term Desk | No | Included | Reads it |

## When families book

\`\`\`heatmap
{"rows":["Mon","Tue","Wed","Thu","Fri"],"columns":["8","12","16","20"],"values":[[4,2,9,14],[3,2,11,12],[5,4,16,18],[2,3,8,11],[1,2,6,4]]}
\`\`\`

## Before you switch

- Ask the landlord for the hall's calendar link: two of the three can read it.
- Move the autumn fees across first, then the waiting list.
`;

const FAMILIES: ReadonlyArray<readonly [string, string, string, number, number | null]> = [
  ["Asha", "Shah", "Tuesday drama, Thursday art", 84, 42],
  ["Tom", "Okafor", "Wednesday football", 48, 48],
  ["Ines", "Moreau", "Tuesday drama", 42, null],
  ["Leo", "Whitfield", "Wednesday football, Friday chess", 78, 30],
  ["Mina", "Haddad", "Thursday art", 42, 42],
  ["Jonah", "Price", "Friday chess", 30, null],
];

/** The fee sheet: a title across the top, headings, a yellow box to fill in, and what each child owes at the far side. */
const fees = (owed: (fee: number, paid: number | null) => number) =>
  workbookOf(
    "Autumn fees",
    [
      [{ v: "Autumn fees: type what each family has paid in the yellow box", s: STYLE.title }],
      ["Child", "Family", "Clubs", "Fee", "Paid", "Owes"].map((v) => ({ v, s: STYLE.heading })),
      ...FAMILIES.map(([child, family, clubs, fee, paid]) => [child, family, clubs, fee, { v: paid, s: STYLE.box }, { v: owed(fee, paid), s: STYLE.owed }]),
    ],
    [11, 13, 34, 8, 10, 10],
  );

const club = (base: Fixture): Fixture => {
  const f = Fixture.from(base, "found-club", "A club's bot that writes no code: a report, slides and a corrected fee sheet to find, open, download and remove.");
  const ref = firstProject(f);
  const minutes = (n: number) => at(f.now, -n * 60_000);
  if (f.state.phase === "live") f.state = { ...f.state, features: [...(f.state.features ?? []), "artifacts", "file_versions", "workspace_find"] };
  for (const p of (f.snapshot?.["projects"] ?? []) as Array<Record<string, unknown>>) if (p["projectId"] === ref.projectId) p["title"] = "Riverside clubs";

  const said = "The slides for Thursday are ready, six of them. The third is the one about the landlord and the hall's new hours";
  const drafts: Draft[] = [
    { author: "human", text: "can you compare booking software for us? we have 96 children", minutesAgo: 190 },
    { author: "lead", text: "done: [Choosing booking software](artifact:booking-software). short answer, Book Club Fees", minutesAgo: 170 },
    { author: "human", text: "and slides for Thursday's meeting please, the landlord will be there", minutesAgo: 95 },
    { author: "lead", text: said, minutesAgo: 88 },
    { author: "human", text: "the fees sheet has Asha owing £126, that's wrong", minutesAgo: 14 },
    { author: "lead", text: "you're right, it added what the family had paid instead of taking it off. Autumn fees.xlsx is corrected in place, and Asha owes £42", minutesAgo: 9 },
  ];
  writeChat(f, ref, drafts);

  const right = fees((fee, paid) => fee - (paid ?? 0));
  const wrong = fees((fee, paid) => fee + (paid ?? 0));
  const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const file = (attachmentId: string, name: string, mime: string, bytes: number, ago: number) => ({ attachmentId, name, mime, bytes, at: minutes(ago) });
  const newest = file("F12", "Autumn fees.xlsx", XLSX, right.length, 9);
  const older = file("F8", "Autumn fees.xlsx", XLSX, wrong.length, 64);
  const slides = file("F10", "Landlord meeting slides.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", 88_120, 88);
  const letter = file("F6", "Hall letter.pdf", "application/pdf", 41_300, 1500);
  const sheet = { ...newest, versions: [{ ...newest, version: 2 }, { ...older, version: 1 }] };
  const files = [sheet, slides, letter];
  const report = { version: 1, title: "Choosing booking software", format: "md", by: "Lead", at: minutes(170), bytes: Buffer.byteLength(REPORT) };
  f.answer("artifacts_list", { projectRef: ref }, { artifacts: [{ name: "booking-software", newest: report }], files });
  f.answer("artifact_get", { projectRef: ref, name: "booking-software" }, { name: "booking-software", artifact: report, content: REPORT, versions: [report] });
  for (const [id, name, bytes] of [["F12", newest.name, right], ["F8", older.name, wrong]] as const)
    f.answer("attachment_get", { projectRef: ref, attachmentId: id }, { attachmentId: id, name, mime: XLSX, bytes: bytes.length, dataB64: Buffer.from(bytes).toString("base64") });
  f.answer("attachment_remove", { projectRef: ref, attachmentId: "F12" }, { ok: true, name: newest.name, removed: 2 });

  // A search finds a word anywhere in these: the title or name first, then the line of its text it is in.
  const lines = {
    report: "- Ask the landlord for the hall's calendar link: two of the three can read it.".slice(2),
    slides: "Slide 3: what the landlord has offered, and the hall's new hours",
    sheet: "Asha Shah Tuesday drama, Thursday art 84 42 42",
  };
  f.answer("workspace_find", {}, { reports: [], files: [], messages: [] });
  for (const words of ["landlord", "Shah"]) {
    const has = (text: string) => fold(text).includes(fold(words));
    const line = (text: string) => (has(text) ? { line: { text, marks: marksOf(text, words) } } : {});
    f.answer("workspace_find", { words }, {
      reports: has(lines.report) ? [{ projectRef: ref, name: "booking-software", version: 1, format: "md", title: report.title, titleMarks: [], at: report.at, ...line(lines.report) }] : [],
      files: [
        ...(has(lines.slides) ? [{ projectRef: ref, file: slides, nameMarks: marksOf(slides.name, words), ...line(lines.slides) }] : []),
        ...(has(lines.sheet) ? [{ projectRef: ref, file: sheet, nameMarks: [], ...line(lines.sheet) }] : []),
      ],
      messages: drafts
        .map((d, i) => ({ d, i }))
        .filter(({ d }) => has(d.text))
        .reverse()
        .map(({ d, i }) => ({ projectRef: ref, hit: { messageId: `m${String(i + 1)}`, seq: i + 1, author: d.author, text: d.text, marks: marksOf(d.text, words), createdAt: minutes(d.minutesAgo ?? 0) } })),
    });
  }
  return f;
};

export default defineGroup({
  fixtures: (base) => [club(base("chat-empty"))],
});
