// What a chat takes, by a file's name and whether its bytes are text, and the name a file is opened or saved under.
import { expect, it } from "vitest";
import { safeFileName } from "./files";

it("keeps a file under a name of its type, with no folders, so opening it never runs it", () => {
  expect(safeFileName("itinerary.pdf", "application/pdf")).toBe("itinerary.pdf");
  expect(safeFileName("run.command", "text/plain")).toBe("run.command.txt");
  expect(safeFileName("../../.ssh/key.pdf", "application/pdf")).toBe("_.._.ssh_key.pdf");
  expect(safeFileName("receipts.pdf", "text/csv")).toBe("receipts.pdf.csv");
  expect(safeFileName("...", "application/pdf")).toBe("file.pdf");
});
