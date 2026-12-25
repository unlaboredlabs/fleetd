# Releasing fleetd native

For maintainers. `.github/workflows/native-release.yml` builds, signs and tries the downloads, then publishes them. It
is started by hand (Actions › Native release › Run workflow) on main and takes about an hour. It cancels itself when one
of fleetd's own builds waits for a Mac: start it again then.

`try.sh` sees the updater work here, with a key it makes up: a new version, a download cut off, a wrong signature, an
older version, and builds that won't start.

## Publishing

On while the repository variable `FLEETD_NATIVE_PUBLISH` is `true`. Off, a run leaves its files on the run and changes
nothing else. The release is the pre-release tagged `native`, never "latest", and keeps the five newest versions.

An installed app finds a new version within ten minutes and puts it in at its next start. The `.deb` doesn't update
itself.

## The update key

Every installed app takes only updates signed with this key. **It exists: never make a second one.** Apps already
installed would never update again.

- The key is the secret `FLEETD_NATIVE_UPDATE_KEY` of the GitHub environment `release` (Settings › Environments ›
  release), which `build` and `publish` run in. It isn't among the repository's own secrets: `gh secret list` shows it
  only with `--env release`.
- Its one copy is sealed in the Vault of fleetd's own bot, as `NATIVE_APP_UPDATE_KEY`. If the secret is lost, put that
  copy back.
- Its public half is the repository variable `FLEETD_NATIVE_UPDATE_KEYS`, which is built into the app. `publish` stops
  when the secret isn't the key to it.

Setting a secret takes admin rights on the repository; agents' GitHub access can't, on purpose. An agent told to put the
copy back does it on the settings page in a recorded browser, where the Vault fills the field and nobody sees the key.

## Another key

Only if this one leaks. `FLEETD_NATIVE_UPDATE_KEYS` takes several public halves, a comma between two. Add the new public
half beside the old one, publish a version still signed with the old key, and replace the secret and the Vault's copy
only once people have that version. `key.sh <key, PEM>` prints a key's public half.
