# Cattr CLA Actions

Centralized GitHub Actions automation for the Cattr Contributor License Agreement (CLA) flow.

This public repository contains reusable workflows and a TypeScript GitHub Action used by Cattr repositories that require CLA acceptance. Source repositories keep only their own `CLA.md` and a small caller workflow. CLA snapshots, authorship claims, and acceptance records are stored separately in the private `cattr-app/cla-registry` repository.

The action has no runtime npm dependencies. GitHub API access uses the Node.js 20 built-in `fetch` API. TypeScript is bundled with esbuild into a single committed `dist/index.js`, so caller repositories do not install dependencies or build the action.

## Architecture

```text
CLA-enabled repository
├── CLA.md
└── .github/workflows/cla.yml
          │
          ▼
cattr-app/cla-actions
├── reusable workflows
└── TypeScript action
          │
          ├── Cattr CLA Bot
          │     ├── reads source repositories
          │     ├── reads cla-registry
          │     ├── posts PR comments
          │     └── creates Cattr CLA checks
          │
          └── Cattr CLA Registry
                └── writes cla-registry
                         │
                         ▼
                 private cla-registry
```

Two GitHub Apps intentionally separate permissions:

- **Cattr CLA Bot** is contributor-facing and cannot modify repository contents.
- **Cattr CLA Registry** can write registry contents and is installed only on `cattr-app/cla-registry`.

## Repository structure

```text
.
├── .github/
│   └── workflows/
│       ├── check.yml
│       ├── sign.yml
│       ├── claim.yml
│       ├── sync.yml
│       ├── verify.yml
│       └── ci.yml
├── src/
│   ├── operations/
│   │   ├── check.ts
│   │   ├── sign.ts
│   │   ├── claim.ts
│   │   ├── sync.ts
│   │   └── verify.ts
│   ├── cla.ts
│   ├── config.ts
│   ├── contributors.ts
│   ├── range.ts
│   ├── github.ts
│   ├── registry.ts
│   ├── runtime.ts
│   ├── types.ts
│   └── index.ts
├── dist/
│   └── index.js
├── tests/
│   └── cla.test.ts
├── examples/
│   └── cla.yml
├── AGENTS.md
├── action.yml
├── package.json
└── tsconfig.json
```

## Contributor detection

A pull request passes only when every human contributor represented by its commits has accepted the effective CLA version for that repository.

The check is not limited to the pull request author.

GitHub GraphQL `Commit.authors` is used so both the primary Git author and identities attributed through `Co-authored-by` trailers are included.

Resolved GitHub users are de-duplicated by numeric GitHub user ID. Usernames are descriptive metadata because they can change.

The default explicit automation exemption is:

```text
dependabot[bot]
```

Additional exemptions can be supplied through a newline-separated `CLA_EXEMPT_LOGINS` environment variable. Bot-like usernames are never automatically trusted.

Co-author emails can also be exempted using the newline-separated `CLA_EXEMPT_COAUTHOR_EMAILS` Actions variable (repository or organization level). Entries are matched as exact email addresses, case-insensitively, without wildcard or domain matching. The default is empty.

This exemption applies **only** to `Co-authored-by` trailer identities, never to the primary Git author of a commit. It applies whether GitHub resolves that co-author to an account or not. Human authors and other co-authors still require CLA acceptance. Unlike login exemptions, this list should be reserved for intentional automation-attribution addresses; do not include personal emails.

## Unresolved authors and `/cla-claim`

Sometimes GitHub cannot associate a Git author or co-author identity with a GitHub account. Such identities are not silently ignored.

The bot reports an unresolved identity with a command such as:

```text
/cla-claim abc123def456 deadbeef1234
```

A claim means that the commenting GitHub account explicitly claims authorship/co-authorship of that exact unresolved identity in that exact commit.

A claim does **not** itself accept the CLA. The claimant still accepts the effective agreement with:

```text
/cla-sign 1
```

The registry does not persist the unresolved Git email. The claim key is a SHA-256 fingerprint of the exact Git name/email pair, calculated in memory.

If multiple GitHub users claim the same unresolved identity, the check fails for maintainer review. The automation never chooses between competing claims.

Prefer fixing commit authorship and pushing rewritten commits when practical. Do not claim third-party commits.

## Release gate and the acceptance trailer

The `check` operation judges a pull request. Commits can also reach a protected branch without one, for example a fix developed in a temporary private fork of a security advisory. The `verify` operation closes that gap: it reads the commits of a range and requires every human contributor of those commits to have accepted the CLA in effect at the end of the range. It is meant to run before a release is built.

A contributor passes in either of two ways:

1. a valid acceptance in the registry, as recorded by `/cla-sign`;
2. a commit in the range that carries the acceptance trailer and was made by that contributor.

The trailer is a single line in the final paragraph of the commit message:

```text
Cattr-CLA: 1 sha256:<digest of CLA.md>
```

The version and the digest must be those of the CLA in effect at the end of the range (the digest is the SHA-256 shown in the CLA check comment).

A trailer is only the contributor's own statement when the commit proves it. It counts when all of these hold:

- the contributor is the **primary author** of the commit;
- the commit is signed and GitHub reports the signature as valid. Any signature type that GitHub verifies counts (GPG, SSH or S/MIME), because in each case GitHub checks that the key belongs to the signing account. An unsigned commit, or one whose signature is not verified (for example an unknown or expired key), never counts;
- the **signer is that same account**, and the commit was not signed by GitHub itself (a web merge).

A commit that was rebased, amended or applied by someone else is signed by that person, so its trailer is ignored. A co-author cannot accept through a commit they did not author and sign; they accept with `/cla-sign` or by their own signed commit. A malformed, repeated or mismatching trailer is never an acceptance.

Merge commits are not judged, the commits they bring in are. Unresolved identities and conflicting claims fail the range, and so does any registry or API error.

Every read of a run is bound to one state. `base` and `head` may be tags or branches, but they are resolved to commits once, and the CLA at `head`, the commit list and the registry are all read at those commits and at one registry commit, which is printed in the log. A tag or branch that moves while the gate runs cannot change what was verified.

The registry is also checked more strictly than the pull request check:

- the archived `CLA.md` of the version must exist and match the digest, not only its metadata;
- a registry record that exists but is not a valid acceptance (for example the JSON value `null` or `false`) is inconsistent and never falls back to a trailer;
- a missing acceptance counts as absent only if a control read of the archived snapshot at the same registry commit still succeeds, so a lost registry access is an error and not a gap;
- a failed account lookup is an error. Only an account that GitHub no longer knows stays unresolved.

Contributors are identified by the numeric account ID that GitHub reports with each commit; the login is never looked up again, so a login that changes hands cannot move an acceptance to another account. An author that GitHub reports with a login but without an account ID is treated as unresolved for the same reason.

An unresolved author cannot be repaired by a trailer, and `/cla-claim` only works in an open pull request that contains the exact commit. If the gate fails for an unresolved identity of a commit that has already landed, either open a pull request that contains that commit and claim the identity there, or build a new candidate whose history replaces the offending commit with a corrected one, and verify the full release range of that candidate. Verifying only a commit added on top does not help, because the offending commit stays in the range. Resolving the identity is not enough on its own: the contributor must also have accepted the CLA version in effect at `head`, which may be newer than the one in the recovery pull request. If it is, they accept that version through a pull request that carries it or with a qualifying signed trailer inside the release range. The check is not waived.

Two limits are deliberate and fail closed: the gate needs the archived `CLA.md` of the version in effect at `head` even when every contributor has a trailer, so a registry that never archived that version needs a maintainer to archive it; and a single commit with more than 100 authors is rejected.

The reusable workflows run the action at the same major tag (`@v1`), so `v1` is the unit of release: a workflow revision does not pin the verifier by itself. A caller that needs the gate fixed to exact code can call the action directly at a commit SHA instead of the reusable workflow.

`verify` only reads: it does not change the registry layout or write acceptance records, and the trailer is not copied into the registry. Call it from a release workflow, where `previous` is a job that exports the previous release tag as its `tag` output:

```yaml
jobs:
  cla:
    needs: previous
    uses: cattr-app/cla-actions/.github/workflows/verify.yml@v1
    with:
      base: ${{ needs.previous.outputs.tag }}
      head: ${{ github.sha }}
    secrets:
      CATTR_CLA_BOT_PRIVATE_KEY: ${{ secrets.CATTR_CLA_BOT_PRIVATE_KEY }}
```

## Effective CLA

Each participating repository keeps:

```text
/CLA.md
```

with exactly one marker:

```md
<!-- cattr-cla-version: 1 -->

# Cattr Contributor License Agreement
```

Versions are monotonically increasing integers. Any textual modification requires a new version.

For a pull request, the effective CLA is loaded from trusted repository history, never from contributor-controlled head content.

Normally the CLA is pinned to the PR base commit. For legacy pull requests whose base commit predates the introduction of `CLA.md`, the action resolves the current target branch to a concrete commit SHA and loads the CLA from that pinned commit instead. The fallback is used only when the CLA file is absent from the original base revision; malformed or mismatched CLA data does not fall through to a newer version.

A PR that changes `CLA.md` remains governed by the version in its base revision. The new version becomes effective after merge to the default branch and synchronization to the registry.

## Registry layout

```text
cla-registry/
├── agreements/
│   └── <repository-id>/
│       └── <cla-version>/
│           ├── CLA.md
│           └── metadata.json
├── acceptances/
│   └── <github-user-id>/
│       └── <repository-id>/
│           └── <cla-version>.json
└── claims/
    └── <repository-id>/
        └── <commit-sha>/
            └── <identity-sha256>/
                └── <github-user-id>.json
```

Agreement snapshots and acceptance records are append-only by automation. Existing records are validated rather than overwritten.

## GitHub Apps

### Cattr CLA Bot

Install on every CLA-enabled repository and on `cattr-app/cla-registry`.

Repository permissions:

```text
Contents:       Read-only
Issues:         Read & write
Pull requests: Read-only
Checks:         Read & write
Metadata:       Read-only
```

### Cattr CLA Registry

Install only on `cattr-app/cla-registry`.

Repository permissions:

```text
Contents: Read & write
Metadata: Read-only
```

Webhooks, OAuth user authorization, and client secrets are not required. GitHub Actions creates short-lived installation tokens from the private keys.

## Organization Actions configuration

Variables:

```text
CATTR_CLA_BOT_CLIENT_ID
CATTR_CLA_REGISTRY_CLIENT_ID
CLA_EXEMPT_COAUTHOR_EMAILS  # Optional, newline-separated exact emails
```

Secrets:

```text
CATTR_CLA_BOT_PRIVATE_KEY
CATTR_CLA_REGISTRY_PRIVATE_KEY
```

## Adding CLA support to a repository

Create `CLA.md`, then copy [`examples/cla.yml`](examples/cla.yml) to:

```text
.github/workflows/cla.yml
```

Install **Cattr CLA Bot** on the repository.

After the first PR creates the custom `Cattr CLA` check, make that check required for the protected default branch.

## Contributor flow

Normal resolved contributor:

```text
PR opened
    ↓
CLA check
    ↓
/cla-sign 1
    ↓
acceptance recorded
    ↓
check reevaluated
```

Unresolved Git identity:

```text
PR opened
    ↓
unresolved identity reported
    ↓
/cla-claim <commit> <identity>
    ↓
GitHub account associated with that commit identity
    ↓
/cla-sign 1
    ↓
acceptance recorded
    ↓
check reevaluated
```

For a multi-author PR, every human author and co-author must independently satisfy the CLA check.

## Security model

The caller uses `pull_request_target` so fork PRs can participate in the CLA flow while organization secrets remain available to the trusted workflow.

The action never checks out or executes the pull request head. The effective CLA is fetched through the GitHub API from either the trusted PR base SHA or, only when that revision has no CLA file, a concrete SHA resolved from the trusted target branch.

Do not change this invariant. In particular, CLA workflows must never execute contributor-controlled files, scripts, or actions.

`/cla-claim` is an explicit self-attestation rather than cryptographic proof of Git authorship. Conflicting claims block the check for maintainer review.


## Package manager

This repository uses pnpm, pinned through the `packageManager` field in `package.json`.

```bash
corepack enable
pnpm install
```

pnpm is used only for development, tests, and building the action. Caller repositories execute the committed `dist/index.js` directly.

After the first `pnpm install`, commit the generated `pnpm-lock.yaml`. Once the lockfile exists, CI should use `pnpm install --frozen-lockfile`.

## Development

Type-check:

```bash
pnpm typecheck
```

Run tests directly against the TypeScript sources:

```bash
pnpm test
```

Build the deployable GitHub Action:

```bash
pnpm build
```

The build command is intentionally kept directly in `package.json`:

```text
esbuild src/index.ts --bundle --platform=node --format=cjs --target=node20 --outfile=dist/index.js --legal-comments=none
```

There is no repository-level `scripts/` directory.

`dist/index.js` is the only generated deployment artifact and must be committed because GitHub Actions executes it directly. Never edit `dist/index.js` manually; change `src/` and rebuild it.

Before committing a change that affects the action:

```bash
pnpm check
pnpm build
git diff -- dist/index.js
```

CI type-checks the source, runs the tests, rebuilds the action with esbuild, and validates the generated JavaScript syntax.

## Releases

Do not consume this repository from `@main`.

Publish immutable releases:

```text
v1.0.0
v1.0.1
v1.1.0
```

and maintain a moving backwards-compatible major tag:

```text
v1
```

Cattr repositories normally call:

```yaml
uses: cattr-app/cla-actions/.github/workflows/check.yml@v1
```

Breaking workflow, action-input, or registry-contract changes require a new major version.
