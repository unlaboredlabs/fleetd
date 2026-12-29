// A team's people, their roles, devices and invites (the hub's hub/people). The work is in ./tools.ts and ./store.ts.
import { type Area, outside } from "../area.ts";
import { labelled, REMOVED } from "../seeing.ts";
import { replayAnswerGet, replayAnswerSet } from "./replays.ts";
import { deviceRevoke, inviteCreate, inviteRevoke, peopleList, personAvatarGet, personAvatarSet, personLeave, personNameSet, personRemove, personSet } from "./tools.ts";

export const area: Area = {
  name: "people",
  tools: labelled(REMOVED, ["invite_revoke", "person_remove", "person_leave"], {
    people_list: ({ tx, caller, clock }, input) => peopleList(tx, caller, input, clock),
    invite_create: async ({ tx, caller, clock, team, service }, input) => await inviteCreate(tx, caller, input, clock, { hubUrl: await service.hubUrl(team) }),
    invite_revoke: ({ tx, caller, clock }, input) => inviteRevoke(tx, caller, input, clock),
    person_set: ({ tx, caller, clock }, input) => personSet(tx, caller, input, clock),
    person_remove: ({ tx, caller, clock }, input) => personRemove(tx, caller, input, clock),
    person_leave: ({ tx, caller, clock }, input) => personLeave(tx, caller, input, clock),
    device_revoke: ({ tx, caller, clock }, input) => deviceRevoke(tx, caller, input, clock),
    person_name_set: ({ tx, caller, clock }, input) => personNameSet(tx, caller, input, clock),
    person_avatar_get: ({ tx, caller }, input) => personAvatarGet(tx, caller, input),
    replay_answer_get: ({ tx, caller }) => replayAnswerGet(tx, caller),
    replay_answer_set: ({ tx, caller }, input) => replayAnswerSet(tx, caller, input),
    // Takes the upload, makes the picture and keeps it in transactions of its own: a render holds no connection.
    person_avatar_set: outside((call, input) => personAvatarSet(call, input)),
  }),
};
