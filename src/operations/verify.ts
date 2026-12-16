import { Config } from "../config";
import { parseClaVersion, sha256 } from "../cla";
import { applyClaims, classifyActors } from "../contributors";
import { GitHubClient } from "../github";
import { fetchRangeCommits, findTrailerAcceptance } from "../range";
import {
    acceptancePath,
    agreementDir,
    isRecordObject,
    readJson,
    readRecord,
    validateAcceptance,
    validateAgreement,
} from "../registry";
import { error, info, repository, shortSha } from "../runtime";
import { AcceptanceRecord, AgreementMetadata } from "../types";

export interface VerifyInput {
    repository: string;
    base: string;
    head: string;
    claPath: string;
    registryRepository: string;
    exemptLogins: Set<string>;
    exemptCoauthorEmails: Set<string>;
}

export interface VerifyResult {
    ok: boolean;
    version: number | null;
    /** The immutable endpoints and registry revision every read of the run was bound to. */
    revision: { base: string; head: string; registry: string };
    accepted: Array<{ login: string; via: "registry" | "trailer"; commit?: string }>;
    problems: string[];
}

/**
 * Checks that every human contributor of the commits in `base..head` has accepted the CLA in effect
 * at `head`: through a registry acceptance, or through the acceptance trailer of a commit they signed.
 *
 * It only reads, and every read is bound to one revision: `base` and `head` are resolved to commits once,
 * and the registry is read at one commit, so the CLA, the commit list, the claims and the acceptances all
 * describe the same state. Any lookup failure raises, and anything that cannot be confirmed is a problem,
 * so a contributor is never passed by default.
 */
export async function evaluateRange(
    github: GitHubClient,
    input: VerifyInput,
): Promise<VerifyResult> {
    const problems: string[] = [];
    const accepted: VerifyResult["accepted"] = [];
    const source = await github.getRepository(input.repository);
    const registry = await github.getRepository(input.registryRepository);

    const base = (await github.getCommit(input.repository, input.base)).sha;
    const head = (await github.getCommit(input.repository, input.head)).sha;
    const registryRef = (await github.getCommit(input.registryRepository, registry.defaultBranch)).sha;
    const revision = { base, head, registry: registryRef };

    const fail = (version: number | null, problem: string): VerifyResult => ({
        ok: false,
        version,
        revision,
        accepted,
        problems: [problem],
    });

    // `head` is a commit that is already part of the protected history, so its CLA is trusted.
    const cla = await github.getFile(input.repository, input.claPath, head);

    if (cla === null) {
        return fail(null, `${input.claPath} does not exist at ${shortSha(head)}`);
    }

    const version = parseClaVersion(cla);
    const digest = sha256(cla);
    const snapshotDirectory = agreementDir(source.id, version);
    const metadata = await readJson<AgreementMetadata>(
        github,
        input.registryRepository,
        `${snapshotDirectory}/metadata.json`,
        registryRef,
    );
    const snapshot = await github.getFile(
        input.registryRepository,
        `${snapshotDirectory}/CLA.md`,
        registryRef,
    );

    if (
        !isRecordObject(metadata) ||
        !validateAgreement(metadata as unknown as AgreementMetadata, source.id, version, digest) ||
        snapshot === null ||
        sha256(snapshot) !== digest
    ) {
        return fail(version, `CLA version ${version} does not match its registered snapshot`);
    }

    const commits = await fetchRangeCommits(github, input.repository, base, head);
    const raw = await classifyActors(
        github,
        commits.flatMap(commit => commit.actors),
        input.exemptLogins,
        input.exemptCoauthorEmails,
        true,
    );
    const contributors = await applyClaims(
        github,
        input.registryRepository,
        source.id,
        raw,
        registryRef,
    );

    for (const identity of contributors.unresolved) {
        problems.push(
            `${identity.name} in ${shortSha(identity.commit)} is not linked to a GitHub account`,
        );
    }

    for (const conflict of contributors.claimConflicts) {
        problems.push(
            `Authorship claims for ${shortSha(conflict.commit)} need maintainer review (${conflict.reason})`,
        );
    }

    for (const contributor of contributors.contributors) {
        const stored = await readRecord(
            github,
            input.registryRepository,
            acceptancePath(contributor.githubUserId, source.id, version),
            registryRef,
        );

        if (stored.found) {
            if (
                isRecordObject(stored.value) &&
                validateAcceptance(
                    stored.value as unknown as AcceptanceRecord,
                    contributor.githubUserId,
                    source.id,
                    version,
                    digest,
                )
            ) {
                accepted.push({ login: contributor.githubLogin, via: "registry" });
            } else {
                problems.push(
                    `The registry acceptance of @${contributor.githubLogin} is inconsistent with CLA version ${version}`,
                );
            }

            continue;
        }

        // A missing file is only evidence of absence while the registry is still readable: a control read of
        // the snapshot at the same revision must succeed, otherwise the 404 may be a lost access, not a gap.
        if (await github.getFile(input.registryRepository, `${snapshotDirectory}/CLA.md`, registryRef) === null) {
            throw new Error(
                `The registry stopped answering at ${shortSha(registryRef)}; absence of an acceptance cannot be confirmed`,
            );
        }

        const commit = findTrailerAcceptance(commits, contributor.githubUserId, version, digest);

        if (commit) {
            accepted.push({ login: contributor.githubLogin, via: "trailer", commit: commit.oid });
            continue;
        }

        problems.push(
            `@${contributor.githubLogin} has not accepted CLA version ${version} ` +
            `(commits: ${contributor.commits.map(sha => shortSha(sha)).join(", ")})`,
        );
    }

    return { ok: problems.length === 0, version, revision, accepted, problems };
}

export async function runVerify(config: Config): Promise<void> {
    if (!config.botToken) {
        throw new Error("verify requires bot-token");
    }

    if (!config.base || !config.head) {
        throw new Error("verify requires base and head");
    }

    const result = await evaluateRange(new GitHubClient(config.botToken), {
        repository: repository(),
        base: config.base,
        head: config.head,
        claPath: config.claPath,
        registryRepository: config.registryRepository,
        exemptLogins: config.exemptLogins,
        exemptCoauthorEmails: config.exemptCoauthorEmails,
    });

    info(
        `Verified ${shortSha(result.revision.base)}..${shortSha(result.revision.head)} ` +
        `against registry revision ${shortSha(result.revision.registry)}.`,
    );

    for (const entry of result.accepted) {
        info(
            entry.via === "trailer"
                ? `@${entry.login}: accepted by trailer in ${shortSha(entry.commit ?? "")}`
                : `@${entry.login}: accepted in the registry`,
        );
    }

    if (!result.ok) {
        for (const problem of result.problems) {
            error(problem);
        }

        process.exitCode = 1;
        return;
    }

    info(`Every contributor of ${config.base}..${config.head} has accepted the CLA.`);
}
