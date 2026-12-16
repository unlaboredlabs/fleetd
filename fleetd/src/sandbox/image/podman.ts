const packages = {
  podman: "4.9.3+ds1-1ubuntu0.2",
  crun: "1.14.1-1",
  uidmap: "1:4.13+dfsg1-4ubuntu3.2",
  catatonit: "0.1.7-1",
  apparmor: "4.0.1really4.0.1-0ubuntu0.24.04.9",
};

export function withPodman(base: string): string {
  const install = "&& apt-get update && tries apt-get install -y --no-install-recommends";
  if (!base.includes(install)) throw new Error("Missing the image's pinned apt install step.");
  return base.replace(install, `${install} ${Object.entries(packages).map(([name, version]) => `${name}=${version}`).join(" ")}`);
}

export const podmanCheck = [
  ...Object.entries(packages).map(([name, version]) => `test "$(dpkg-query -W -f='\${Version}' ${name})" = '${version}'`),
  "test -u /usr/bin/newuidmap && test -u /usr/bin/newgidmap",
  "test -x /usr/libexec/podman/catatonit",
  "grep -q 'userns,' /etc/apparmor.d/podman",
  "podman --version && crun --version",
].join(" && ");
