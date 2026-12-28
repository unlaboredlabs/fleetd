// What every other area forgets of a person removed from the team (the hub's people/events.ts `onPersonRemoved`):
// their GitHub connection, the Google connection they made, their Claude subscription and other providers' sign-ins, their sign-in; what waited on them goes to the owner. Each runs inside the removal's transaction,
// row work only (a call to the outside goes in a job), and one that throws undoes the removal.
//
// A list of imports, not a registry filled at load: an area that has something to forget adds its import and one
// entry here.
import { forgetPerson as phones } from "../automations/push.ts";
import { handOn as chat } from "../chat/messages.ts";
import { forgetPerson as github } from "../github/people.ts";
import { forgetPerson as google } from "../google/forget.ts";
import { forgetPerson as hosts } from "../hosts/order_tokens.ts";
import { forgetPerson as personal } from "../personal/store.ts";
import { personRemoved } from "../plugs/frame.ts";
import { forgetPerson as claude } from "../vault/claude_accounts.ts";
import { forgetPerson as models } from "../vault/model_accounts.ts";
import { forgetPerson as onePassword } from "../vault/onepassword.ts";
import type { Forget } from "./store.ts";

export const FORGETS: readonly Forget[] = [personRemoved, github, hosts, google, phones, personal, claude, models, onePassword, chat];
