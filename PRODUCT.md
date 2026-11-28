# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

One owner per house. They run a house of AI personas on their own computer (a Mac, or a Linux box) and use this page to talk to the personas in chat, answer the approval cards for anything risky, and check runs, tasks and settings. The page is reached from the same computer or over the owner's tailnet, often from a phone. It should also serve people who are not developers, through the page rather than files and the command line: install with one line, then everything from the page.

## Product Purpose

bots runs every persona of a house in one process. The page is where the owner sees what the personas are doing, steers them, and keeps the risky edges under their own hand. Success is that the owner trusts what runs without watching it, and can find what needs them in seconds.

## Operating Context

Personas wake on messages, schedules and tasks. What needs the owner arrives as approval cards, questions, notices and tasks on the Board. Settings covers the model, plugins, apps (connections, Composio), what the personas know about the owner, review, and the system. The page is served with a content security policy: no inline script or style.

## Capabilities and Constraints

- Plain ES modules in `ui/js`, CSS in `ui/css`, no build step; UI tests import the modules with a fake document (docs/ui.md).
- Light and dark mode both work.
- Owner-only actions stay with the owner; persona-written text on a page is shown as quoted data.

## Brand Commitments

- Friendlier than the owner's other projects: warmer and more approachable. The owner's flat, typographic, no-cards style does not apply here.
- The shell has a recessed sidebar with the content raised above it, in a soft glass treatment (owner's direction, 2026-11-25).

## Product Principles

1. What needs the owner is never more than one look away.
2. The owner's hand stays on every risky edge; the page never makes approval feel like a formality.
3. Plain words over jargon: a persona is a bot, an operation is what it does.
4. Works on a phone as well as at a desk.
