# Releasing

This is the maintainer's checklist for publishing. The public repository is filled from a private one. Nothing here is run by the tests, and nothing here publishes by itself.

## The flow

[Publishing](#publishing) has the script that does it. Each release is one commit on the public `main` whose tree is the private release tree without the paths `.private` lists: what is not ready to be public, with its docs and tests. `public-tree.sh` prints that tree. Public pull requests are applied in the private repository first, by cherry-pick or by re-applying the change, and reach the public one with the next release.

Before each release, `git diff public/main "$(bash public-tree.sh <private sha>)"` must show only the changes you intend. A change made only on the public side would otherwise be reverted silently, because the new commit replaces the tree.

The private repository is never force-pushed.

## The maintainer's own install

The maintainer runs bots the way a user does: the installer's copy in `~/.local/share/bots`, the `local.bots` login agent, and Bots.app in /Applications. A push to `main` changes nothing that runs. Once releases are published, Settings, System, Updates (or `bots update`) takes each one, as it does for everyone.

Before a release exists, or to try `main` ahead of one, install a commit by hand while no run is going (`GET /api/status` shows `running` and `pending` empty):

```sh
dir=$(mktemp -d)
git archive main | tar -xf - -C "$dir"
bash "$dir/install/install.sh" --from-dir "$dir" --no-open
```

The installer takes the version from `package.json`, replaces that version's folder, keeps the house and `~/.config/bots` as they are, and reinstalls the login agent, which restarts bots. Use `git archive` rather than the checkout itself, so no `node_modules` or untracked file is copied. Bots.app is installed the same way a user installs it: `mac/build.sh`, then drag `Bots.app` from `mac/dist/Bots.dmg` into /Applications.

## What the first publish drops

Public history starts at 0.1.0. The private history stays private, and with it:

- the blame of every line;
- more than 600 commit messages and the reasons they give for each change;
- the `Co-Authored-By` trailers, and the author name of the persona builder.

The front page says the code was written with Claude. After the first publish that line is the only record.

## What a release is

Users install and update from GitHub releases, not from `main` ([Running](running.md#updating)). A release is:

- `version` in `package.json` raised (semver while it is 0.x: the patch number for most releases, the minor number for a large change a user has to act on);
- `.node-version` naming the exact Node the release runs on (the installer and updates download it); raise it with the Node checks in [known issues](known-issues.md#before-upgrading-node-srt-or-the-browser-image);
- a section in `CHANGELOG.md` for that version, in a user's words;
- `.node-sha256` with the hashes of that Node, from nodejs.org's `SHASUMS256.txt`: change the two files together;
- a tag `v<version>` on the public commit, and a published GitHub release of that tag (not a draft or a pre-release) whose notes are the CHANGELOG section. The installer and Check for updates read `releases/latest`, so a tag with no release is invisible to them;
- its files: `bots-v<version>.tar.gz` (the source), `Bots.dmg`, `SHA256SUMS` with the hash of both, and `SHA256SUMS.sig`, the signature over that list. Without them no installed copy takes the release ([Signed releases](running.md#signed-releases)).

The repository the installer and updates use is the one `package.json` names (`repository.url`) and, in the installer, `BOTS_REPO` (default `kohlhofer/bots`): the public repository is `kohlhofer/bots`, and the private one it is filled from is `kohlhofer/bots-pi`. A fork that publishes its own releases changes both.

## The release key

`./release.sh key` makes the key once, `~/.config/bots-release/release-key.pem` (mode 600, ECDSA P-256), and prints its public half; `./release.sh key --pin` also writes that into `RELEASE_KEYS` at the top of `install/install.sh`, the one list every check reads. Commit it. Until a real key is there the list holds the word `RELEASE-KEY-NOT-SET`: the installer then downloads nothing, and `release.sh` refuses to go on.

Keep a copy of the key somewhere that is not this computer. Without it no installed copy takes another release: their owners would have to run a new installer.

To replace it, add the new public key to the list, make a release signed with the old key, and sign with the new one from the next release on. Take the old one out a few releases later. A stolen key cannot be called back in the copies that trust it, so replace it the same day, with a release, and say so in its notes.

## The data format

A release that writes something an older release cannot read raises `DATA_FORMAT` in `src/data-format.ts` by one, in the same commit as the change, and says so in the CHANGELOG: older versions then refuse the house, and Go back to them is not offered ([Running](running.md#the-data-format)). Keep the line's shape, `export const DATA_FORMAT = <n>;`: the launcher and the installer read it with sed. A change that older code can live with (a key it ignores, a file it never opens) leaves the number alone.

## Checks on the release tree

`release.sh` does not run these: they need a reader. Run them on the tree you are about to publish (`git archive "$(bash public-tree.sh <release sha>)"`, or a clone of the public commit for the suite), not on the history.

1. `npm ci && npm run typecheck && npm test`.
2. `npm audit --omit=dev`. It sends the dependency list to the npm registry, so run it on purpose. The known finding is described under Dependencies in [known issues](known-issues.md#dependencies).
3. A secret scan with a pinned gitleaks. Confirm the tag exists (`gitleaks version`) before the first run, and keep it pinned:

   ```sh
   docker run --rm -v "$PWD:/repo" ghcr.io/gitleaks/gitleaks:v8.21.2 dir /repo --redact -v
   ```

   Then run it again on the one commit you are about to push, with `git /repo` in place of `dir /repo`.
4. A grep for what must not ship, against a written allowlist:

   ```sh
   git grep -nE 'kohlhofer|/Users/|ts\.net|Studio|zshenv|gmail|OWNER DECISION|OWNER adds' <release sha>
   ```

   The allowed hits are:

   - the repository URL or name in `package.json`, `README.md`, `docs/getting-started.md`, `docs/releasing.md`, `install/install.sh`, `test/release-smoke.sh`, `house-template/README.md`, `.github/ISSUE_TEMPLATE/config.yml`, `test/release-smoke.sh` and `LICENSE`;
   - `ts.net` in `src/egress.ts` and `docs/connections.md`, where it is the tailnet suffix a check refuses;
   - the product name LM Studio;
   - `.zshenv` in the list of files a sandbox protects, in the source and in its tests;
   - stand-in paths such as `/Users/someone`, `/Users/a`, `/Users/x` and `/Users/owner` in tests and in `test/fixtures`;
   - stand-in tailnet names ending in `ts.net` in tests;
   - the tests that assert the word Studio is absent from a text (`doesNotMatch` and `!/Studio` lines in `test/owner-*.test.ts`, `test/settings.test.ts`, `test/oauth.test.ts`, `test/ui-*.test.ts`), and the comments there that say so;
   - `someone@gmail.com` in `test/browser-trust.test.ts`, a mail address used as input to the site-name rule, and the `gmail` in the forbidden-words list of `test/docs.test.ts`.
   - the app's bundle identifier `io.github.kohlhofer.bots` in `mac/build.sh`, and the repository URL as Web Push's subject in `src/push.ts`;
   - Gmail as a Composio app (`composio-gmail`, `GMAIL_...`) in `docs/composio.md`, `plugins/composio`, `src/undo.ts` and their tests.

   Anything else is a finding. `OWNER DECISION` in `SECURITY.md` and `OWNER adds` in `README.md` must be gone, because those are the placeholders.
5. The installer on the release tree, into a scratch home, with a scratch agent label and port so it does not meet a running bots:

   ```sh
   S=$(mktemp -d); mkdir -p "$S/home"
   HOME="$S/home" BOTS_SERVICE_LABEL=local.bots-release BOTS_PORT=<free port> BOTS_KEYCHAIN_SERVICE=bots-release-check \
     bash install/install.sh --from-dir . --no-open
   HOME="$S/home" BOTS_SERVICE_LABEL=local.bots-release BOTS_PORT=<the same port> "$S/home/.local/bin/bots" service status
   HOME="$S/home" "$S/home/.local/bin/bots" version
   HOME="$S/home" BOTS_SERVICE_LABEL=local.bots-release "$S/home/.local/bin/bots" service uninstall
   ```

   It must end with bots answering on the port, and `bots version` naming the new tag. Give `service status` the port too: without `BOTS_PORT` it asks the default port, 7766, where the copy you run every day may answer in place of the scratch one.
6. Look again at the copyright holder in `NOTICE`, and retake `docs/images/home.png` and `home-dark.png` when Home has changed (a scratch house, an owner named Sam, notices dismissed, 1280 by 800 at 2x, scaled to 1600 wide).

## Publishing

`release.sh` does it, in an order that lets nothing reach a user half done. It is the maintainer's and is not in the public repository. With the version raised, the CHANGELOG section written and `main` pushed:

```sh
./release.sh --dry-run --with-dmg            # everything that stays on this computer
SIGN_ID="Developer ID Application: <name> (<team>)" ./release.sh
```

| Step | What it does |
| --- | --- |
| `check` | the CHANGELOG section, the release key against the pinned list, `.node-sha256` against nodejs.org, the signing identity, the notary profile |
| `ci` | waits for the private repository's checks of the commit, and stops when they are not green. `--no-private-ci` leaves it out, for when GitHub starts no job there (a billing limit); run the suite on this computer first. The checks in `branch` are never left out |
| `build` | the public commit (the tree of `public-tree.sh`, the public `main` as its parent) and its tarball |
| `branch` | pushes the commit to `release/v<version>` on the public repository, and waits for its checks, macOS included |
| `dmg` | `mac/build.sh` on that tree: signed, notarized, stapled |
| `sign` | `SHA256SUMS` and its signature, checked against the pinned keys |
| `smoke` | `test/release-smoke.sh` on those files: the signature, the DMG, an install into a scratch home, a start |
| `draft` | a draft release with every file, downloaded again and compared |
| `publish` | asks you to type the tag, then pushes the tag, publishes, and moves the public `main` last, so the installer on `main` is never newer than the newest release |
| `after` | the smoke check on what a user gets |

It keeps the files and a mark per finished step in `~/.config/bots-release/v<version>/`. When a step fails, fix the cause and start it again: it goes on from that step. `--from <step>` does a step and those after it again, `--to <step>` stops after one. A different commit needs `--from check`. Before `publish`, look at what the public gets with the `git diff` line the `build` step prints: only intended changes, and nothing `.private` lists.

The public repository has immutable releases switched on: once published, a release's files and tag cannot be changed or added to. That is why everything is uploaded to the draft and checked first, and why a mistake found later is a new version.

A dry run pushes nothing, asks GitHub nothing and needs no key: with the placeholder in place it signs with a throwaway one. It leaves its folder under the temp folder and prints its name.

What the Mac needs, once:

- the release key (above);
- the Developer ID Application certificate with its private key in the login keychain (`security find-identity -v -p codesigning` lists it). A certificate downloaded from the developer site has no key: export it with its key as a `.p12` from Keychain Access on the Mac that made it, and import that file;
- the notary profile, `xcrun notarytool store-credentials bots --apple-id <Apple ID> --team-id <team>` with an app-specific password. It has been seen to vanish, so `check` looks for it.

The first signing asks for the keychain: answer Always Allow, or `codesign` waits on the dialog with no output.

`test/release-smoke.sh v<version>` can be run on its own at any time, on any computer (no tag: the latest release). It checks the signature with openssl against the keys the release's installer carries and this checkout's, the tarball and the DMG against the signed list, the DMG's notarization (`spctl`, `stapler validate`) and the app inside it (`codesign --verify --deep --strict`, `spctl`) mounted read-only in a scratch folder, never in /Applications. It runs that release's `install/install.sh` into a scratch `HOME` with no login agent, starts the installed copy on a free port with a scratch house, and checks that `GET /api/status` answers and that `bots version` and `GET /api/update` name the tag. It never uses `~/.local/share/bots`, `local.bots`, `~/Bots` or port 7766, and removes everything it made (`--keep` leaves it). Every line it prints starts `ok` or `FAIL`; it exits 1 on the first failure.

Then on a computer with the previous release installed: Settings, System, Check for updates must offer the new one, and Update must come back on it.

## A clean-machine check

On a machine with nothing of yours on it: run the one line from Getting Started, choose a model in Settings, Model, and send `example` a message. Then on GitHub check that the license is detected, that `SECURITY.md` shows under Security, that private vulnerability reporting is on, that the relative links in the docs render, and that `main` has branch protection.
