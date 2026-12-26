// Decisions (the hub's hub/ledger): what the area serves. The work is in ./decisions.ts.
import type { Area } from "../area.ts";
import { decisionsList, decisionsOverturn, decisionsRecord, decisionsSearch } from "./decisions.ts";

export const area: Area = {
  name: "decisions",
  tools: {
    decisions_record: ({ tx, caller, clock }, input) => decisionsRecord(tx, caller, input, clock),
    decisions_search: ({ tx, caller }, input) => decisionsSearch(tx, caller, input),
    decisions_list: ({ tx, caller }, input) => decisionsList(tx, caller, input),
    decisions_overturn: ({ tx, caller, clock }, input) => decisionsOverturn(tx, caller, input, clock),
  },
};
