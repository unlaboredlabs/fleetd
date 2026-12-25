/** The endings only a local network, one computer or a tailnet knows. */
const LOCAL = [".local", ".localhost", ".internal", ".lan", ".home.arpa", ".ts.net"];

/** Whether `host` is a name the internet may know: no IP address, no loopback, no local or tailnet name. */
export function publicName(host: string): boolean {
  const name = host.replace(/\.+$/, "").toLowerCase();
  return name.includes(".") && !name.includes(":") && !/^[\d.]+$/.test(name) && !LOCAL.some((end) => name.endsWith(end));
}
