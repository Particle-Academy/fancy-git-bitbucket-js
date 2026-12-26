# Changelog

All notable changes to `@particle-academy/fancy-git-bitbucket` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

> **Pre-1.0:** breaking changes land in MINOR releases. Until 1.0 the minor
> number is not a compatibility promise — read the entry, not the version.

> This file starts here. Earlier releases predate it and were never written up;
> `git log` is the record for those. It is not backfilled rather than
> guessed-at, because a changelog that invents its own history is worse than one
> that admits where it begins.

## [Unreleased]

## [0.4.0] - 2026-12-26

### Security

- **A base URL must use https.** The `baseUrl` option accepted a
  plain `http` base URL and sent the access token over it unencrypted, readable by
  anything on the network path. It is now refused with `invalid_argument` before
  anything is sent, as the GitLab adapter already does. So is a base URL that is
  empty or relative, has credentials, a query, a fragment, whitespace, a control
  character or a backslash, or whose path is not made of plain segments. The
  message never repeats the URL, which may hold a password.

  **What you must do:** upgrade. If you pass an `http` base URL, change it to
  `https` and replace the token, because it has been sent in the clear. If your base
  URL carries a user name or password, take it out. The default needs
  no change.

### Changed

- **BREAKING: `listReviews` with no `state` returns reviews in every state.** It
  returned only the open ones, while the contract and the GitHub adapter mean "all"
  by leaving it out. `open` and `draft` still return the open ones.

  **What you must do:** pass `state: "open"` to keep the old list.
- **`limit` is held to 10 to 50 in `listReviews`.** It was held to 10
  to 100, and refused when it was not a positive integer.
  Atlassian documents 10 to 100 for its lists in general and says an individual
  list may differ; the pull request list answers 400 `Invalid pagelen` above 50. A
  `limit` that is not a number is the default, 30, and a
  number below 10 is 10; neither throws `invalid_argument` any more.

  **What you must do:** nothing, unless you ask for more than 50 at a time: follow
  `nextCursor` for the rest.

### Fixed

- **A draft is a draft.** `createReview` ignored `draft`, so the pull request opened
  ready to merge; it now sends Bitbucket's `draft` field when `draft` is true. An open
  pull request Bitbucket marks as a draft now has the state `draft`, where it read
  as `open`. `state: "open"` still lists both, as in the GitHub adapter.

  **What you must do:** if you compare a returned state with `open`, also accept
  `draft` where you want drafts included.

## [0.3.2] - 2026-12-23

### Fixed

- **The LICENSE file carries the full MIT text.** It was shortened before. The licence itself is unchanged, so there is nothing to do.

## [0.3.1] - 2026-12-22

### Security

- **`listReviews()`'s `limit` can no longer add query parameters.** It was
  written into the query string unencoded, so a `limit` taken from user input
  such as `"30&state=MERGED"` changed what was asked for. `limit` must now be a
  positive integer, or `invalid_argument` is thrown before anything is sent,
  and it is clamped to Bitbucket's documented page length of 10 to 100 (a
  smaller one was already served as 10 by Bitbucket). Leaving it out still
  sends 30.

  **What you must do:** upgrade. If you pass `limit` from user input, parse it
  to a number first; a number outside 10 to 100 is clamped, not refused.
- **The token no longer appears in error messages.** A network failure's
  message, and an error built from Bitbucket's response body, carried
  whatever the server or a proxy echoed; fancy-git's generic redaction caught
  `Bearer <token>` but not the bare token, and cut a token holding a newline in
  half, leaving the rest in the message. The exact token is now scrubbed
  (`[REDACTED]`) from both, from the network error's cause as well as its
  message, and from a body before the 500-character cut so no prefix of it
  survives. A token holding whitespace, a control character or a non-ASCII
  character is refused with `invalid_argument` before anything is sent.
  `undefined` and `""` still send an anonymous request.

  **What you must do:** upgrade. If your logs may hold such errors, rotate the
  token. A token with a trailing newline is now an error rather than a leak:
  trim it.
- **The token is never sent to another origin on a redirect.** Requests used
  `fetch`'s default `redirect: "follow"`. Global `fetch` strips
  `Authorization` on a cross-origin hop, but a `fetch` passed in through the
  `fetch` option is not bound to. Every request now uses `redirect: "manual"`,
  and the adapter follows a redirect itself only for a GET to the same origin
  (scheme, host and port) as the base URL, at most 5 times. Any other
  redirect, and any redirect of a write, is a `GitError` with code `unknown`.

  **What you must do:** upgrade. If you pass your own `fetch` and a token may
  have been exposed this way, rotate it.
- **An owner, repository name, ref or review number can no longer change
  which API endpoint a request reaches.** `encodeURIComponent("..")` is still
  `..`, and the review number was interpolated unencoded. Every operation now
  refuses, with `invalid_argument` and before anything is sent, an owner or
  name that is empty, `.`, `..`, or holds a slash, backslash, whitespace or
  control character; a ref (`base`, `head`, `revision`) that is empty, holds
  whitespace or a control character, or has a `.` or `..` component; and a
  review number that is not a non-negative integer. A workspace UUID (`{…}`)
  and a ref with a slash are still accepted.

  **What you must do:** upgrade. Valid calls are unaffected; if you pass input
  from users, catch `invalid_argument` as you would a 404.
- Patch the Vite development dependency tree for GHSA-p4f5-76q4-ffq7; dev-server only; the published package is unchanged.

## 0.3.0 — 2026-11-19

### Changed

- **CI: the lab-certificate gate verifies against the lab's rotated key list.**
  The lab's first signing key is retired: certificates it already issued still
  verify, and nothing new it signs ever can. Consumers do nothing.

- **Releases need a lab-run certificate.** `publish.yml` gains a read-only
  `lab-certificate` job that every publishing job needs: a tag is published only
  when the fancy-labs lab has certified that exact version and commit. Consumers
  do nothing; this changes how releases are cut, not what the package does.
- Rebranded the display name to Fancy Dev Kit (README and package description). Package names, the npm scope, URLs and the `fancy-ui` MCP id are unchanged.
- **Docs:** `AGENTS.md` added: the guide to using this package (install, its entries on the Fancy MCP catalog server, API essentials, traps), and it ships in the package. `CONTRIBUTING.md` added for the contributor notes, with `CLAUDE.md` as a symlink to it. The README points to the MCP server and to `AGENTS.md`. No code changed; nothing to do.
- CI: re-pin org third-party allowlist to 2614224

### Fixed

- **Bitbucket's failures are `GitError`s with the fancy-git code.** They were
  bare `Error("Bitbucket API request failed (401).")` with no code and no
  Bitbucket message. Now 401/403 `auth`, 404 `not_found`, 400/422
  `invalid_argument`, 405 `unsupported`, 409 `conflict`, 429 `rate_limited`,
  otherwise `unknown`, with the HTTP status as `exitCode` and Bitbucket's own
  message in the text. A network failure is `unknown`. Nothing to do unless you
  matched on the old message text; `instanceof Error` still holds.
- **A GET that answers 5xx is retried, at most twice** (100 ms then 200 ms
  apart). A POST is never replayed, because Bitbucket may already hold what the
  first attempt created.
- **Every trailing slash is stripped from `baseUrl`, in linear time.** Only one
  was, so `https://.../2.0//` built `2.0//repositories/...` and Bitbucket
  answered 404. Found, with the two above, by the fancy-labs git-adapter test.

- **`CHANGELOG.md` is now in the published tarball.** `files` did not whitelist it, so npm never shipped it — and this package puts breaking changes in MINOR releases and tells you in the README to read the entry before taking one. The instruction existed for the author, who has the file, and not for the consumer, who is the only one being instructed. Nothing for you to do; the file simply arrives from this release on.

### Security

- Update Vitest to 4.1.12 for security fixes; dev toolchain only, nothing to do.

- `source-map-js` is pinned forward to `^1.2.2` via `overrides`. Versions up to
  1.2.1 allow an event-loop denial of service through indexed source-map section
  offsets, and it arrives here transitively through the build toolchain.
  **Nothing for a consumer to do, and no runtime change**: an npm package does
  not ship a lockfile, so this governs builds OF this repo, not anything
  installed FROM it. Recorded rather than left silent because the override it
  sits beside — `shell-quote` `^1.9.0`, added for an earlier advisory — was
  carried with no note of why, and had drifted back inside the vulnerable range
  before anyone looked.
- **Dev toolchain only — no runtime change, nothing for consumers to do.** The
  lockfile now resolves `vite` 8.3.5 (was 8.2.2), whose bundled
  `launch-editor` fixes GHSA-587h-7wmj-h5pm (HIGH, `fs.existsSync()` check
  bypassable on Windows), GHSA-698v-4r3x-3vcv (`escapeCmdArgs()` omits `%`
  escaping on Windows) and GHSA-r825-w8mm-5pxw (editor CLI flag
  misinterpretation). `vite` is only reached through the test/dev toolchain
  and the published package does not ship our lockfile, so the exposure was
  this repo's own dev server.

## 0.2.0 — 2026-08-07

### Changed

- **BREAKING — Node 20 is no longer supported.** `engines.node` moves from `>=20` to `>=22`.

  **What you must do:** on Node 22 or newer, nothing. Note npm only *warns* on an `engines` mismatch while **pnpm fails the install**, so this surfaces differently depending on your package manager. Node 18 is end-of-life and 20 is maintenance-only.

### Why

These are the kit 0.5 platform floors, applied across every package at once so a consumer never has to resolve a mix. **No API changed, nothing was removed, nothing was renamed** — only what the package requires.

## 0.1.1 — 2026-07-17

- Maintenance only (2 internal commits).

## 0.1.0 — 2026-07-17

### Fixed

- install core package in isolated builds

### Changed

- Add first-publish workflow
- Resolve esbuild security advisory
- Build Bitbucket Cloud provider adapter

### Changed

- Widened the `@particle-academy/fancy-git` requirement from `^0.1.0` to `>=0.1 <2.0`, so a
  sibling minor release is an upgrade and not a resolver conflict. **No action
  needed** — widening a range only adds candidates; the version you have today
  still resolves.

  A caret on a `0.x` range locks the MINOR, so this pinned a sibling at
  whatever it happened to be on the day it was written, and each sibling
  release then read as a conflict to the resolver rather than an upgrade.
  Nothing here was using an API the newer minors removed — the range was the
  whole problem.
