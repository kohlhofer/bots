# Contributing

bots has one maintainer and answers when there is time. Small, tested changes are the easiest to take.

## Setup

You need Node 24.

```sh
npm ci
npm run typecheck && npm test
```

The tests run on a faux model provider and need no server or key. [Testing](docs/testing.md) lists the opt-in suites (`BOTS_TEST_CONTAINER=1`, `BOTS_TEST_REAL_KEYCHAIN=1`). Leave `BOTS_EVAL=1` to the maintainer: it needs a real model.

To try a change, use a throwaway house and never your own:

```sh
HOME=<scratch>/home BOTS_HOUSE=<scratch>/house BOTS_PORT=<free port> node src/cli.ts up
# on macOS also set BOTS_KEYCHAIN_SERVICE=<a scratch name>, so it never touches your Keychain items (docs/connections.md)
```

`node src/cli.ts init <scratch>/house` makes the house. To try a model that is down, point `model.base_url` at a port nothing listens on, for example `http://127.0.0.1:54321/v1`.

## Commits

Style follows `git log`: `type(scope): a lowercase sentence saying what now holds`, no final period. The types are fix, feat, test, docs, refactor and chore, and `!` marks a breaking change. One logical change per commit, explicit paths in `git add`, no amending, no `--no-verify`.

## Rules

- A change to one of the controls in [the threat model](docs/threat-model.md) updates the threat model in the same pull request.
- A new limit goes in [known issues](docs/known-issues.md), under the heading of its control.
- A new `bots.yaml` or `persona.md` key, or a new tool value, is refused by older code. Say so in the pull request and add it to the list in [Upgrading and downgrading](docs/running.md#upgrading-and-downgrading).
- No model host, id or key in source or tests. The model is the house's `model:` block.
- Compare the owner with `house.owner.id`, never with a literal.
- Builds and personas never touch `.github/`, `launchd/` or `systemd/`.

## Welcome

- Bug fixes with a test.
- Corrections where the docs and the code disagree.
- Linux ports of the shell or the browser. Open an issue first.
- New tools as plugins ([Plugins](docs/plugins.md)).

## Not welcome

- New runtime dependencies without an issue first.
- Anything that widens what runs without a card.
- Large refactors without an issue first.

## Conduct

Be civil. The maintainer may close or lock a thread.
