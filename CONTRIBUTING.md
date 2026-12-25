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
node src/cli.ts fixture
```

It makes a house in a temp folder with its own port, home and Keychain service, prints a sign-in link, and removes it all on Ctrl-C. Its model is down unless you give it one with `--model-url` ([A throwaway house](docs/running.md#a-throwaway-house)).

## What happens to a pull request

This repository is published from a private one, one commit per release, so a pull request is never merged here. When it is taken:

1. The maintainer reviews it here and may ask for changes.
2. The change is applied to the private repository, with you named as its author or co-author (`Co-authored-by`), sometimes with edits.
3. It ships in the next release, and the changelog names you.
4. The pull request is then closed with a note saying which release has it. Closed means taken when the note says so.

Base your branch on the newest `main`. If you would rather not be named, say so in the pull request.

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
