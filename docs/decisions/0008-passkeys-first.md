# 0008 — Passkeys first, Cloudflare Access optional

**Status**: accepted
**Date**: written 2026-11-29, recording a decision the code has embodied since migration 0010
**Supersedes**: [0001](0001-cloudflare-access-for-auth.md)

## Context

ADR 0001 chose Cloudflare Access as the only way in, and rejected passkeys as more code than two
users justified. Publishing the project for self-hosting changed the weighing:

- Access cannot be set up by a deploy — not by the Deploy to Cloudflare button, not by wrangler. A
  new installation was a live Worker with nothing in front of it, and the first screen a self-hoster
  met was a Zero Trust walkthrough.
- An Access session that expires does not return a 401. It redirects to another origin, which an
  installed PWA handles badly: the black-screen and reload-loop bugs in the changelog are all that.
- Access needs an email address per person and a policy that lists them. A household app has no
  other use for either.

## Decision

Sign-in is a passkey (WebAuthn, `@simplewebauthn`), built into the Worker:

- A new installation is **claimed**: the first passkey registered becomes the owner. An installation
  with members refuses claiming for good.
- Others join by **one-time invite link** from the owner, valid 48 hours.
- Sessions are a `__Host-` cookie; the database stores hashes of session and invite tokens, never
  the tokens.

Cloudflare Access stays supported as an additional door: if `TEAM_DOMAIN` and `POLICY_AUD` are set,
a verified Access JWT is accepted too. It is hardening for someone who wants the app invisible to
the internet, not a requirement.

## Consequences

- There is authentication code to maintain, which 0001 set out to avoid. It is confined to
  `worker/passkeys.ts`, and the cryptography is the library's.
- The claim window — between deploying and opening the URL — is real. What it exposes is an empty
  database, and the docs say to claim at once.
- Nothing in the Worker rate-limits the public ceremony routes. Expired challenges, sessions and
  invites are cleared nightly; a rate-limiting rule or Access in front is the answer to a flood.
- A member can end all of their own sessions ("Sign out on all devices"). Removing another member,
  or a single passkey, is still a database operation.
