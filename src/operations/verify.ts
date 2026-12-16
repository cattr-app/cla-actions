import { Config } from "../config";
import { parseClaVersion, sha256 } from "../cla";
import { applyClaims, classifyActors } from "../contributors";
import { GitHubClient } from "../github";
import { fetchRangeCommits, findTrailerAcceptance } from "../range";
import {
    acceptancePath,
    agreementDir,
    readJson,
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
    accepted: Array<{ login: string; via: "registry" | "trailer"; commit?: string }>;
    problems: string[];
}

/**
 * Checks that every human contributor of the commits in `base..head` has accepted the CLA in effect
 * at `head`: through a registry acceptance, or through the acceptance trailer of a commit they signed.
 *
 * It only reads. Any lookup failure raises, and anything that cannot be confirmed is a problem, so a
 * contributor is never passed by default.
 */
export async function evaluateRange(
    github: GitHubClient,
    input: VerifyInput,
): Promise<VerifyResult> {
    const problems: string[] = [];
    const accepted: VerifyResult["accepted"] = [];
    const source = await github.getRepository(input.repository);

    // `head` is a commit that is already part of the protected history, so its CLA is trusted.
    const cla = await github.getFile(input.repository, input.claPath, input.head);

    if (cla === null) {
        return {
            ok: false,
            version: null,
            accepted,
            problems: [`${input.claPath} does not exist at ${shortSha(input.head)}`],
        };
    }

    const version = parseClaVersion(cla);
    const digest = sha256(cla);
    const metadata = await readJson<AgreementMetadata>(
        github,
        input.registryRepository,
        `${agreementDir(source.id, version)}/metadata.json`,
    );

    if (!metadata || !validateAgreement(metadata, source.id, version, digest)) {
        return {
            ok: false,
            version,
            accepted,
            problems: [`CLA version ${version} does not match its registered snapshot`],
        };
    }

    const commits = await fetchRangeCommits(github, input.repository, input.base, input.head);
    const raw = await classifyActors(
        github,
        commits.flatMap(commit => commit.actors),
        input.exemptLogins,
        input.exemptCoauthorEmails,
    );
    const contributors = await applyClaims(github, input.registryRepository, source.id, raw);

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
        const record = await readJson<AcceptanceRecord>(
            github,
            input.registryRepository,
            acceptancePath(contributor.githubUserId, source.id, version),
        );

        if (record) {
            if (validateAcceptance(record, contributor.githubUserId, source.id, version, digest)) {
                accepted.push({ login: contributor.githubLogin, via: "registry" });
            } else {
                problems.push(
                    `The registry acceptance of @${contributor.githubLogin} is inconsistent with CLA version ${version}`,
                );
            }

            continue;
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

    return { ok: problems.length === 0, version, accepted, problems };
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
