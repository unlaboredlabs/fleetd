// Export and import of a team: the file `fleetd export` writes on a hub (the hub's hub/transfer, its format, sealing,
// table lists and tar, imported from the package) out of a team (./export.ts), and into a team with no data
// (./import.ts). The cloud's own; the hub's are commands on its machine. Only the team's owner runs them (./http.ts);
// an export the service's operator makes calls `exportDownload` directly. One at a time per team (./runs.ts); an
// import's work is a job any instance takes up again when the one doing it stops (./work.ts), going on from where its
// rows got to, the team closed meanwhile (./moving.ts). A moved workspace's older history comes after its import, into
// the open team (./import.ts), and its recordings straight to the store (./recordings.ts).
import type { Area } from "../area.ts";
import { exportRoute, importBegin, importCheck, importCancel, importPiece, importPieceDone, importPieceUrl, importRejoin, importStart, importUndo, runRoute } from "./http.ts";
import { admit, movingPeer, reload } from "./moving.ts";
import { recordingsDone, recordingsList, recordingsSign } from "./recordings.ts";
import { drain, IMPORT_JOB, importJob } from "./work.ts";
import { each, everyBot, ITS_ASKER } from "../seeing.ts";

/** Whether a workspace is empty, what a move put there and what its undo takes away are every bot's; none is named. */
const MOVE = everyBot("a move brings the whole workspace, and its lists of who sees which bot last");

export const area: Area = {
  name: "transfer",
  routes: [
    { method: "POST", path: "/transfer/v1/export", auth: "key", handle: exportRoute },
    { method: "POST", path: "/transfer/v1/imports", auth: "key", ...MOVE, handle: importBegin },
    // Before the run's route, which would take `check` for a run's id.
    { method: "GET", path: "/transfer/v1/imports/check", auth: "key", ...MOVE, handle: importCheck },
    // Before the pieces' route, which would take `start` for a piece's number.
    { method: "POST", path: "/transfer/v1/imports/{run_id}/start", auth: "key", ...MOVE, handle: importStart },
    // POST makes the codes, GET reads which machines are back.
    { method: "ANY", path: "/transfer/v1/imports/{run_id}/rejoin", auth: "key", ...MOVE, handle: importRejoin },
    { method: "ANY", path: "/transfer/v1/imports/{run_id}/undo", auth: "key", ...MOVE, handle: importUndo },
    // A moved workspace's recordings after its import (./recordings.ts), before the pieces' routes.
    { method: "GET", path: "/transfer/v1/imports/{run_id}/recordings", auth: "key", ...MOVE, handle: recordingsList },
    { method: "POST", path: "/transfer/v1/imports/{run_id}/recordings/sign", auth: "key", ...MOVE, handle: recordingsSign },
    { method: "POST", path: "/transfer/v1/imports/{run_id}/recordings/done", auth: "key", ...MOVE, handle: recordingsDone },
    // A piece straight to the store: its signed address, then word that it landed.
    { method: "POST", path: "/transfer/v1/imports/{run_id}/{n}/url", auth: "key", ...MOVE, handle: importPieceUrl },
    { method: "POST", path: "/transfer/v1/imports/{run_id}/{n}/done", auth: "key", ...MOVE, handle: importPieceDone },
    { method: "ANY", path: "/transfer/v1/imports/{run_id}/{n}", auth: "key", ...MOVE, handle: importPiece },
    // DELETE, under the router's ANY: an upload given up.
    { method: "ANY", path: "/transfer/v1/imports/{run_id}", auth: "key", ...MOVE, handle: importCancel },
    { method: "GET", path: "/transfer/v1/runs/{run_id}", auth: "key", handle: runRoute },
  ],
  jobs: each(MOVE, { [IMPORT_JOB]: importJob }),
  // A workspace a move is loading into is closed but to the move (./moving.ts).
  admit,
  beat: (service) => reload(service, true),
  peer: each(ITS_ASKER, { "/transfer/moving": movingPeer }),
  drain,
};
