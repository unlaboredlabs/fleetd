# Releasing fleetd native

For maintainers. `.github/workflows/native-release.yml` builds, signs and tries the downloads; it is started by hand
(Actions › Native release › Run workflow) on main. Until publishing is on, a run leaves its files on the run and changes
nothing else, and it needs no update key.

`try.sh` sees the updater work here, with a key it makes up: a new version, a download cut off, a wrong signature, an
older version, and builds that won't start.

## The update key, once, before the first published release

Every installed app takes only updates signed with this key. It lives in one place, the repository secret
`FLEETD_NATIVE_UPDATE_KEY`. Its public half goes into the variable `FLEETD_NATIVE_UPDATE_KEYS`, which is built into the
app.

You need:

- the release workflow on main;
- admin rights on the repository, with `gh` signed in (agents' GitHub access can't write secrets, on purpose);
- OpenSSL 3 as `openssl`. A Mac's own has no Ed25519: `brew install openssl@3`, and put its `bin` first in `PATH`;
- bash or zsh, without `set -x`.

First check that there is no key yet: `gh secret list -R unlaboredlabs/fleetd` doesn't show `FLEETD_NATIVE_UPDATE_KEY`.
**Running this a second time replaces the key, and apps already installed then never update again.**

```sh
k=$(openssl genpkey -algorithm ed25519) &&
  printf '%s\n' "$k" | gh secret set FLEETD_NATIVE_UPDATE_KEY -R unlaboredlabs/fleetd &&
  printf '%s\n' "$k" | openssl pkey -pubout -outform DER | tail -c 32 | od -An -v -tx1 | tr -d ' \n' |
  gh variable set FLEETD_NATIVE_UPDATE_KEYS -R unlaboredlabs/fleetd
unset k
```

It prints no key and leaves no file. No copy is kept anywhere: if the secret is lost, people download the app once more.

## Publishing

Set the variable `FLEETD_NATIVE_PUBLISH` to `true` and start the workflow on main. Builds made before the key existed
have no public half in them and never update themselves, so don't hand those out. The release is the pre-release tagged
`native`, never "latest", and keeps the five newest versions.

## Another key

`FLEETD_NATIVE_UPDATE_KEYS` takes several public halves, a comma between two. To change keys, add the new public half
beside the old one, publish a version still signed with the old key, and replace the secret only once people have that
version. `key.sh <key, PEM>` prints a key's public half.
