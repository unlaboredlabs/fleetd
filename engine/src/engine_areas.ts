// The areas that came whole from fleetd's engine, with the labels of their keyless ways in (./seeing.ts), as both lists
// of areas take them.
import type { Area } from "./area.ts";
import { area as signIn } from "./login/area.ts";
import { area as pairing } from "./pair/area.ts";
import { each, everyBot, keyless, OPEN_BOTS } from "./seeing.ts";

const PAIRED = everyBot("the code is the pass, and a computer is every bot's on it");
export const pair: Area = { ...pairing, routes: keyless(PAIRED, pairing.routes ?? []), jobs: each(PAIRED, pairing.jobs ?? {}) };
export const login: Area = { ...signIn, routes: keyless(OPEN_BOTS, signIn.routes ?? []) };
