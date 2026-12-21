import test from "node:test";
import assert from "node:assert/strict";

import { parseAcceptanceTrailer, sha256 } from "../src/cla";
import { classifyActors } from "../src/contributors";
import { GitHubClient, GitHubHttpError } from "../src/github";
import { evaluateRange } from "../src/operations/verify";
import { findTrailerAcceptance, RangeCommit } from "../src/range";

const CLA = "<!-- cattr-cla-version: 1 -->\n\n# Cattr CLA\n";
const DIGEST = sha256(CLA);
const REPOSITORY_ID = 7;

function trailer(version = 1, digest = DIGEST): string {
    return `Cattr-CLA: ${version} sha256:${digest}`;
}

function message(...trailers: string[]): string {
    return ["fix: something", "", "Body of the change.", "", ...trailers].join("\n");
}

test("the acceptance trailer is read from the final paragraph only", () => {
    assert.deepEqual(
        parseAcceptanceTrailer(`${message(trailer(), "Signed-off-by: A <a@example.com>")}\n`),
        { version: 1, sha256: DIGEST },
    );
    assert.deepEqual(
        parseAcceptanceTrailer(message(trailer()).replace(/\n/g, "\r\n")),
        { version: 1, sha256: DIGEST },
    );
});

test("a malformed, repeated or misplaced trailer is not an acceptance", () => {
    assert.equal(parseAcceptanceTrailer("fix: something"), null);
    assert.equal(parseAcceptanceTrailer(message(trailer(), trailer())), null);
    assert.equal(parseAcceptanceTrailer(message(`Cattr-CLA: 1 sha256:${DIGEST.slice(1)}`)), null);
    assert.equal(parseAcceptanceTrailer(message(`Cattr-CLA: 1 sha256:${DIGEST.toUpperCase()}`)), null);
    assert.equal(parseAcceptanceTrailer(message(`cattr-cla: 1 sha256:${DIGEST}`)), null);
    assert.equal(parseAcceptanceTrailer(message(`Cattr-CLA: 0 sha256:${DIGEST}`)), null);
    assert.equal(parseAcceptanceTrailer(`${trailer()}\n\nThe change follows.`), null);
});

function rangeCommit(overrides: Partial<RangeCommit> = {}): RangeCommit {
    return {
        oid: "c".repeat(40),
        message: message(trailer()),
        actors: [],
        primaryAuthorId: 10,
        signature: { valid: true, signerId: 10, wasSignedByGitHub: false },
        ...overrides,
    };
}

test("a commit signed by its author with the matching trailer is an acceptance", () => {
    const commit = rangeCommit();

    assert.equal(findTrailerAcceptance([commit], 10, 1, DIGEST), commit);
});

test("only the author's own verified signature counts", () => {
    const cases: Array<[string, Partial<RangeCommit>]> = [
        ["unsigned", { signature: null }],
        ["invalid signature", { signature: { valid: false, signerId: 10, wasSignedByGitHub: false } }],
        ["signed by someone else", { signature: { valid: true, signerId: 11, wasSignedByGitHub: false } }],
        ["signed by GitHub", { signature: { valid: true, signerId: 10, wasSignedByGitHub: true } }],
        ["signer unknown", { signature: { valid: true, signerId: null, wasSignedByGitHub: false } }],
        ["another primary author", { primaryAuthorId: 11 }],
        ["no primary author account", { primaryAuthorId: null }],
        ["another CLA version", { message: message(trailer(2)) }],
        ["another CLA text", { message: message(trailer(1, "0".repeat(64))) }],
    ];

    for (const [name, overrides] of cases) {
        assert.equal(findTrailerAcceptance([rangeCommit(overrides)], 10, 1, DIGEST), null, name);
    }
});

test("a co-author cannot accept through a commit they did not author and sign", () => {
    const commit = rangeCommit();

    assert.equal(findTrailerAcceptance([commit], 11, 1, DIGEST), null);
});

interface FakeCommit {
    oid: string;
    message: string;
    authors: Array<{ name: string; email: string; login: string | null; id: number | null }>;
    signature?: { isValid: boolean; state: string; wasSignedByGitHub: boolean; signerId: number | null } | null;
    parents?: number;
}

function acceptance(userId: number, overrides: Record<string, unknown> = {}) {
    return {
        github_user_id: userId,
        repository_id: REPOSITORY_ID,
        cla_version: 1,
        cla_sha256: DIGEST,
        ...overrides,
    };
}

interface Calls {
    claRefs: Array<string | undefined>;
    compare: Array<[string, string]>;
    registryRefs: Array<string | undefined>;
    userLookups: string[];
}

function makeGithub(options: {
    commits: FakeCommit[];
    registry?: Record<string, unknown>;
    rawRegistry?: Record<string, string>;
    cla?: string | null;
    snapshot?: Record<string, unknown> | null;
    archivedCla?: string | null;
    /** The registry answers this many reads, then reports every path as missing. */
    registryReadsBeforeLoss?: number;
    /** Makes every login resolve to this account, as if the login had changed hands. */
    loginResolvesTo?: number;
}) {
    const files: Record<string, string> = {};

    for (const [path, value] of Object.entries(options.registry ?? {})) {
        files[path] = JSON.stringify(value);
    }

    for (const [path, value] of Object.entries(options.rawRegistry ?? {})) {
        files[path] = value;
    }

    const snapshot = options.snapshot === undefined
        ? { repository_id: REPOSITORY_ID, version: 1, sha256: DIGEST }
        : options.snapshot;

    if (snapshot) {
        files[`agreements/${REPOSITORY_ID}/1/metadata.json`] = JSON.stringify(snapshot);
    }

    const archived = options.archivedCla === undefined ? CLA : options.archivedCla;

    if (archived !== null) {
        files[`agreements/${REPOSITORY_ID}/1/CLA.md`] = archived;
    }

    const calls: Calls = { claRefs: [], compare: [], registryRefs: [], userLookups: [] };
    let registryReads = 0;
    const cla = options.cla === undefined ? CLA : options.cla;
    const github = {
        async getRepository() {
            return { id: REPOSITORY_ID, defaultBranch: "main" };
        },
        async getCommit(_repository: string, ref: string) {
            return { sha: `sha-of-${ref}`, committedAt: "2026-01-01T00:00:00Z" };
        },
        async getFile(repository: string, path: string, ref?: string) {
            if (repository === "cattr-app/server-application") {
                calls.claRefs.push(ref);
                return path === "CLA.md" ? cla : null;
            }

            calls.registryRefs.push(ref);
            registryReads += 1;

            if (
                options.registryReadsBeforeLoss !== undefined &&
                registryReads > options.registryReadsBeforeLoss
            ) {
                return null;
            }

            return files[path] ?? null;
        },
        async getDirectory(_repository: string, _path: string, ref?: string) {
            calls.registryRefs.push(ref);
            return null;
        },
        async compareCommits(_repository: string, base: string, head: string) {
            calls.compare.push([base, head]);

            return options.commits.map(commit => ({
                sha: commit.oid,
                parentCount: commit.parents ?? 1,
            }));
        },
        async getUserId(login: string) {
            calls.userLookups.push(login);

            if (options.loginResolvesTo !== undefined) {
                return options.loginResolvesTo;
            }

            const author = options.commits
                .flatMap(commit => commit.authors)
                .find(candidate => candidate.login === login);

            return author?.id ?? 999;
        },
        async graphql(_query: string, variables: { oid: string }) {
            const commit = options.commits.find(candidate => candidate.oid === variables.oid)!;
            const signature = commit.signature;

            return {
                repository: {
                    object: {
                        oid: commit.oid,
                        message: commit.message,
                        authors: {
                            nodes: commit.authors.map(author => ({
                                name: author.name,
                                email: author.email,
                                user: author.login
                                    ? { login: author.login, databaseId: author.id }
                                    : null,
                            })),
                            pageInfo: { hasNextPage: false },
                        },
                        signature: signature
                            ? {
                                isValid: signature.isValid,
                                state: signature.state,
                                wasSignedByGitHub: signature.wasSignedByGitHub,
                                signer: { databaseId: signature.signerId },
                            }
                            : null,
                    },
                },
            };
        },
    };

    return { github: github as unknown as GitHubClient, calls };
}

const client = (options: Parameters<typeof makeGithub>[0]) => makeGithub(options).github;

const INPUT = {
    repository: "cattr-app/server-application",
    base: "v4.4.0",
    head: "d".repeat(40),
    claPath: "CLA.md",
    registryRepository: "cattr-app/cla-registry",
    exemptLogins: new Set<string>(),
    exemptCoauthorEmails: new Set<string>(),
};

const AUTHOR = { name: "Author", email: "author@example.com", login: "author", id: 10 };
const VALID_SIGNATURE = { isValid: true, state: "VALID", wasSignedByGitHub: false, signerId: 10 };

function commit(overrides: Partial<FakeCommit> = {}): FakeCommit {
    return {
        oid: "a".repeat(40),
        message: message(),
        authors: [AUTHOR],
        signature: null,
        ...overrides,
    };
}

test("a contributor with a registry acceptance passes", async () => {
    const result = await evaluateRange(
        client({
            commits: [commit()],
            registry: { [`acceptances/10/${REPOSITORY_ID}/1.json`]: acceptance(10) },
        }),
        INPUT,
    );

    assert.equal(result.ok, true);
    assert.deepEqual(result.accepted, [{ login: "author", via: "registry" }]);
});

test("a contributor with a signed acceptance trailer passes", async () => {
    const result = await evaluateRange(
        client({
            commits: [commit({ message: message(trailer()), signature: VALID_SIGNATURE })],
        }),
        INPUT,
    );

    assert.equal(result.ok, true);
    assert.deepEqual(result.accepted, [{ login: "author", via: "trailer", commit: "a".repeat(40) }]);
});

test("a contributor without any acceptance fails", async () => {
    const result = await evaluateRange(client({ commits: [commit()] }), INPUT);

    assert.equal(result.ok, false);
    assert.equal(result.problems.length, 1);
    assert.match(result.problems[0], /@author has not accepted CLA version 1/);
});

test("a trailer on a commit signed by someone else does not count", async () => {
    const result = await evaluateRange(
        client({
            commits: [commit({
                message: message(trailer()),
                signature: { ...VALID_SIGNATURE, signerId: 11 },
            })],
        }),
        INPUT,
    );

    assert.equal(result.ok, false);
});

test("an unverified signature does not count", async () => {
    const result = await evaluateRange(
        client({
            commits: [commit({
                message: message(trailer()),
                signature: { ...VALID_SIGNATURE, isValid: false, state: "UNKNOWN_KEY" },
            })],
        }),
        INPUT,
    );

    assert.equal(result.ok, false);
});

test("an inconsistent registry acceptance fails even with a trailer", async () => {
    const result = await evaluateRange(
        client({
            commits: [commit({ message: message(trailer()), signature: VALID_SIGNATURE })],
            registry: {
                [`acceptances/10/${REPOSITORY_ID}/1.json`]: acceptance(10, { cla_sha256: "0".repeat(64) }),
            },
        }),
        INPUT,
    );

    assert.equal(result.ok, false);
    assert.match(result.problems[0], /inconsistent/);
});

test("merge commits are not judged", async () => {
    const result = await evaluateRange(
        client({
            commits: [commit({
                oid: "b".repeat(40),
                authors: [{ name: "Maintainer", email: "m@example.com", login: "maintainer", id: 20 }],
                parents: 2,
            })],
        }),
        INPUT,
    );

    assert.equal(result.ok, true);
    assert.deepEqual(result.accepted, []);
});

test("an author without a GitHub account fails", async () => {
    const result = await evaluateRange(
        client({
            commits: [commit({
                authors: [{ name: "Ghost", email: "ghost@example.com", login: null, id: null }],
            })],
        }),
        INPUT,
    );

    assert.equal(result.ok, false);
    assert.match(result.problems[0], /not linked to a GitHub account/);
});

test("every contributor of the range must have accepted", async () => {
    const result = await evaluateRange(
        client({
            commits: [
                commit({ message: message(trailer()), signature: VALID_SIGNATURE }),
                commit({
                    oid: "e".repeat(40),
                    authors: [{ name: "Other", email: "o@example.com", login: "other", id: 12 }],
                }),
            ],
        }),
        INPUT,
    );

    assert.equal(result.ok, false);
    assert.deepEqual(result.accepted.map(entry => entry.login), ["author"]);
    assert.match(result.problems[0], /@other has not accepted/);
});

test("a missing CLA or a mismatching registry snapshot fails the range", async () => {
    const missing = await evaluateRange(client({ commits: [commit()], cla: null }), INPUT);
    const mismatch = await evaluateRange(
        client({ commits: [commit()], snapshot: { repository_id: REPOSITORY_ID, version: 1, sha256: "0".repeat(64) } }),
        INPUT,
    );
    const unregistered = await evaluateRange(client({ commits: [commit()], snapshot: null }), INPUT);

    for (const result of [missing, mismatch, unregistered]) {
        assert.equal(result.ok, false);
        assert.equal(result.problems.length, 1);
    }
});

test("the range, the CLA and the registry are bound to resolved commits", async () => {
    const { github, calls } = makeGithub({
        commits: [commit({ message: message(trailer()), signature: VALID_SIGNATURE })],
    });

    const result = await evaluateRange(github, INPUT);

    assert.equal(result.ok, true);
    assert.deepEqual(result.revision, {
        base: "sha-of-v4.4.0",
        head: `sha-of-${INPUT.head}`,
        registry: "sha-of-main",
    });
    assert.deepEqual(calls.compare, [["sha-of-v4.4.0", `sha-of-${INPUT.head}`]]);
    assert.deepEqual([...new Set(calls.claRefs)], [`sha-of-${INPUT.head}`]);
    assert.deepEqual([...new Set(calls.registryRefs)], ["sha-of-main"]);
});

test("a present acceptance file with an invalid JSON value is inconsistent, even with a trailer", async () => {
    for (const raw of ["false", "0", "\"\"", "null", "[]", "42"]) {
        const result = await evaluateRange(
            client({
                commits: [commit({ message: message(trailer()), signature: VALID_SIGNATURE })],
                rawRegistry: { [`acceptances/10/${REPOSITORY_ID}/1.json`]: raw },
            }),
            INPUT,
        );

        assert.equal(result.ok, false, raw);
        assert.match(result.problems[0], /inconsistent/, raw);
    }
});

test("an unparsable acceptance file raises instead of passing", async () => {
    await assert.rejects(
        evaluateRange(
            client({
                commits: [commit({ message: message(trailer()), signature: VALID_SIGNATURE })],
                rawRegistry: { [`acceptances/10/${REPOSITORY_ID}/1.json`]: "{ not json" },
            }),
            INPUT,
        ),
    );
});

test("absence of an acceptance is not trusted when the registry stops answering", async () => {
    await assert.rejects(
        evaluateRange(
            client({
                commits: [commit({ message: message(trailer()), signature: VALID_SIGNATURE })],
                // metadata and the archived CLA are read, then every read reports a missing file
                registryReadsBeforeLoss: 2,
            }),
            INPUT,
        ),
        /absence of an acceptance cannot be confirmed/,
    );
});

test("a missing or different archived CLA snapshot fails the range", async () => {
    const missing = await evaluateRange(client({ commits: [commit()], archivedCla: null }), INPUT);
    const different = await evaluateRange(
        client({ commits: [commit()], archivedCla: `${CLA}\nAltered.\n` }),
        INPUT,
    );

    for (const result of [missing, different]) {
        assert.equal(result.ok, false);
        assert.match(result.problems[0], /registered snapshot/);
    }
});

test("contributors are identified by the account ID of the commit, not by a later login lookup", async () => {
    // the login now resolves to account 999, which has an acceptance of its own; the commit was made by 10
    const { github, calls } = makeGithub({
        commits: [commit()],
        loginResolvesTo: 999,
        registry: { [`acceptances/999/${REPOSITORY_ID}/1.json`]: acceptance(999) },
    });
    const result = await evaluateRange(github, INPUT);

    assert.equal(result.ok, false);
    assert.match(result.problems[0], /@author has not accepted/);
    assert.deepEqual(result.accepted, []);
    assert.deepEqual(calls.userLookups, []);
});

test("a range author with a login but no account ID is unresolved, never looked up by login", async () => {
    const { github, calls } = makeGithub({
        commits: [commit({ authors: [{ name: "Author", email: "author@example.com", login: "author", id: null }] })],
        loginResolvesTo: 999,
        registry: { [`acceptances/999/${REPOSITORY_ID}/1.json`]: acceptance(999) },
    });
    const result = await evaluateRange(github, INPUT);

    assert.equal(result.ok, false);
    assert.match(result.problems[0], /not linked to a GitHub account/);
    assert.deepEqual(calls.userLookups, []);
});

test("without a captured account ID a failed lookup raises, while an unknown account stays unresolved", async () => {
    const actors = [{ commit: "a".repeat(40), name: "A", email: "a@example.com", login: "a", isCoauthor: false }];
    const failing = (error: Error) => ({
        async getUserId() {
            throw error;
        },
    }) as unknown as GitHubClient;

    await assert.rejects(
        classifyActors(failing(new GitHubHttpError(503, "unavailable")), actors, new Set(), new Set(), true),
        /503/,
    );

    const unknown = await classifyActors(
        failing(new GitHubHttpError(404, "not found")),
        actors,
        new Set(),
        new Set(),
        true,
    );

    assert.equal(unknown.contributors.length, 0);
    assert.equal(unknown.unresolved.length, 1);
});
