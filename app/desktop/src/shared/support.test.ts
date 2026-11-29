import { expect, it } from "vitest";
import { REPORT_DETAILS_MAX, reportMail } from "./support";

it("a report is a mail to support: a space for the person's words, then what the app knows, cut to fit a mailto: link", () => {
  const url = new URL(reportMail("fleetd 0.9.66 (darwin)\nPart: the chat"));
  expect(url.protocol).toBe("mailto:");
  expect(url.pathname).toBe("support@fleetd.dev");
  expect(url.searchParams.get("subject")).toBe("A problem with fleetd");
  const body = url.searchParams.get("body") ?? "";
  expect(body.startsWith("What happened, and what did you expect?\n\n\n\n-- What the app knows --\nfleetd 0.9.66")).toBe(true);
  const long = new URL(reportMail("z".repeat(10_000))).searchParams.get("body") ?? "";
  expect(long.match(/z/gu)?.length).toBe(REPORT_DETAILS_MAX);
  expect(new URL(reportMail("")).searchParams.get("body")).not.toContain("What the app knows");
});
