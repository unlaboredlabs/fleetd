// Mounted once by the shell, in the hub's frame: Connections, a sheet over whatever is on screen. `#/connections`
// (links, Settings search, the QA harness) opens it and gives the address back to the screen behind, which stays
// mounted as it was, so Back never reopens it; the palette has it as a command.
import { useEffect, useMemo } from "react";
import { Arriving } from "../../ui";
import { useCommands, type Command } from "../palette";
import { screenHash } from "../shell/navigation";
import { parseHash } from "../shell/routes";
import { ConnectionsSheet } from "./sheet";
import { closeConnections, openConnections, useConnectionsOpen } from "./state";

export function ConnectionsHost() {
  const open = useConnectionsOpen();
  useEffect(() => {
    const take = () => {
      if (parseHash(window.location.hash).id !== "connections") return;
      openConnections();
      window.location.replace(screenHash() || "#/");
    };
    take();
    window.addEventListener("hashchange", take);
    return () => window.removeEventListener("hashchange", take);
  }, []);
  const commands = useMemo<ReadonlyArray<Command>>(
    () => [
      {
        id: "go:connections",
        title: "Connections",
        group: "go-to",
        keywords: ["connect", "integrations", "mcp", "mcp servers", "github", "google", "gmail", "calendar", "drive", "docs", "sheets", "paper", "notion", "context.dev", "scrape", "treg", "tailscale", "tailnet", "gitcafe", "origin", "oauth", "apps", "agent connector", "claude", "chatgpt", "grok", "webhook"],
        run: openConnections,
      },
    ],
    [],
  );
  useCommands(commands, []);
  return open ? (
    <Arriving fallback={null}>
      <ConnectionsSheet onClose={closeConnections} connect={open === true ? undefined : open} />
    </Arriving>
  ) : null;
}
