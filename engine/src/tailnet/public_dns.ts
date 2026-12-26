import { Resolver } from "node:dns/promises";

export const tsName = (host: string) => /\.ts\.net\.?$/iu.test(host);

export function dnsName(host: string): string {
  const name = host.replace(/\.$/u, "");
  if (name.length > 253 || name.split(".").some((label) => !/^[a-z0-9-]{1,63}$/iu.test(label))) throw new Error("Invalid DNS name");
  return name;
}

export async function publicDns(host: string): Promise<string[]> {
  const name = dnsName(host);
  const resolver = new Resolver({ timeout: 1000, tries: 2 });
  resolver.setServers(["1.1.1.1", "1.0.0.1"]);
  const missing = (error: NodeJS.ErrnoException): string[] => {
    if (error.code === "ENODATA" || error.code === "ENOTFOUND") return [];
    throw error;
  };
  const [ipv4, ipv6] = await Promise.all([resolver.resolve4(`${name}.`).catch(missing), resolver.resolve6(`${name}.`).catch(missing)]);
  return [...ipv4, ...ipv6];
}
