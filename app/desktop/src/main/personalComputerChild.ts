// Bundled Electron utility-process entry for "Let bots use this computer".
// Runs inside app.asar via utilityProcess.fork so no separate binary, download,
// or extra macOS codesign / quarantine handling is needed.
import WebSocket from "ws";
import { runPersonalComputerChild, type PcWebSocketCtor } from "../../../../fleetd/src/personal_computer/child.ts";
import { trustSystemCAs } from "./trust";

// Its own process, so it trusts what the app trusts (a workspace behind a private CA) only by saying so itself.
trustSystemCAs();
runPersonalComputerChild({ WebSocket: WebSocket as unknown as PcWebSocketCtor });
