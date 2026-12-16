const crypto = require("crypto");

const VERSION_PATTERN = /cattr-cla-version:\s*([0-9]+)/g;

export function parseClaVersion(content: string): number {
    const matches = [...content.matchAll(VERSION_PATTERN)];

    if (matches.length !== 1) {
        throw new Error("CLA.md must contain exactly one cattr-cla-version marker");
    }

    const version = Number(matches[0][1]);

    if (!Number.isSafeInteger(version) || version < 1) {
        throw new Error("cattr-cla-version must be a positive integer");
    }

    return version;
}

const ACCEPTANCE_TRAILER = /^Cattr-CLA:[ \t]+([0-9]+)[ \t]+sha256:([0-9a-f]{64})[ \t]*$/;

export interface TrailerAcceptance {
    version: number;
    sha256: string;
}

/**
 * Reads the CLA acceptance trailer of a commit message:
 *
 *   Cattr-CLA: <version> sha256:<digest of the CLA text>
 *
 * Only the final paragraph of the message (the trailer block) is considered. Anything other than exactly
 * one well-formed trailer line yields null, so a malformed or repeated trailer is never an acceptance.
 */
export function parseAcceptanceTrailer(message: string): TrailerAcceptance | null {
    const paragraphs = message.replace(/\r\n?/g, "\n").trimEnd().split(/\n[ \t]*\n/);
    const block = paragraphs[paragraphs.length - 1] ?? "";
    const lines = block.split("\n").filter(line => line.startsWith("Cattr-CLA:"));

    if (lines.length !== 1) {
        return null;
    }

    const match = ACCEPTANCE_TRAILER.exec(lines[0]);

    if (!match) {
        return null;
    }

    const version = Number(match[1]);

    if (!Number.isSafeInteger(version) || version < 1) {
        return null;
    }

    return { version, sha256: match[2] };
}

export function sha256(content: string): string {
    return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

export function identityKey(name: string, email: string): string {
    const hash = crypto.createHash("sha256");
    hash.update(name, "utf8");
    hash.update(Buffer.from("\0", "utf8"));
    hash.update(email, "utf8");
    return hash.digest("hex");
}

interface ClaSourceReader {
    getFile(
        repository: string,
        path: string,
        ref?: string,
    ): Promise<string | null>;
    getCommit(
        repository: string,
        ref: string,
    ): Promise<{ sha: string; committedAt: string }>;
}

interface ClaPullRequestBase {
    baseSha: string;
    baseRef: string;
}

export interface EffectiveCla {
    content: string;
    sourceSha: string;
    sourceUrl: string;
}

export async function resolveEffectiveCla(
    github: ClaSourceReader,
    repository: string,
    claPath: string,
    pr: ClaPullRequestBase,
): Promise<EffectiveCla | null> {
    let sourceSha = pr.baseSha;
    let content = await github.getFile(repository, claPath, sourceSha);

    if (content === null) {
        const currentBase = await github.getCommit(repository, pr.baseRef);
        sourceSha = currentBase.sha;
        content = await github.getFile(repository, claPath, sourceSha);
    }

    if (content === null) {
        return null;
    }

    return {
        content,
        sourceSha,
        sourceUrl: `https://github.com/${repository}/blob/${sourceSha}/${claPath}`,
    };
}
