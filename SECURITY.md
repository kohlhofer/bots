# Security

bots is experimental software with one maintainer. It runs as you and can act on your computer, so what each control stops, and what it does not, is written down in [the threat model](docs/threat-model.md). Read that first.

## Reporting

Report a vulnerability in private. Please do not open a public issue.

Use GitHub's private vulnerability reporting on this repository (Security, then Report a vulnerability). That is the only channel.

Say which version you tested (`bots version`), which control you got past, the steps to repeat it, and what the threat model says about it. I answer within 14 days. This is best effort, from one person.

## In scope

- A way past a control that the threat model says it stops.
- A statement in the threat model that the code does not hold.
- The API token, a credential or the model's key reaching a persona, a shell, a build's output or a log anywhere other than where the threat model says it goes.

## Out of scope

Anything listed under "does not stop" in the threat model, which links to [the known issues](docs/known-issues.md). Open an ordinary issue for those.

## Supported versions

The latest release. A fix ships as a new release, which an installed copy takes from Settings, System, or `bots update`.
