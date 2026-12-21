import { parseAcceptanceTrailer } from "./cla";
import { Actor } from "./contributors";
import { GitHubClient } from "./github";

export interface CommitSignature {
    valid: boolean;
    signerId: number | null;
    wasSignedByGitHub: boolean;
}

export interface RangeCommit {
    oid: string;
    message: string;
    /** The primary Git author first, then the `Co-authored-by` identities. */
    actors: Actor[];
    primaryAuthorId: number | null;
    signature: CommitSignature | null;
}

interface RangeCommitResponse {
    repository: {
        object: {
            oid: string;
            message: string;
            authors: {
                nodes: Array<{
                    name: string | null;
                    email: string | null;
                    user: { login: string; databaseId: number | null } | null;
                }>;
                pageInfo: { hasNextPage: boolean };
            };
            signature: {
                isValid: boolean;
                state: string;
                wasSignedByGitHub: boolean;
                signer: { databaseId: number | null } | null;
            } | null;
        } | null;
    };
}

const RANGE_COMMIT_QUERY = `
query(
  $owner: String!
  $name: String!
  $oid: GitObjectID!
) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        oid
        message
        authors(first: 100) {
          nodes {
            name
            email
            user {
              login
              databaseId
            }
          }
          pageInfo {
            hasNextPage
          }
        }
        signature {
          isValid
          state
          wasSignedByGitHub
          signer {
            databaseId
          }
        }
      }
    }
  }
}
`;

/**
 * Loads the commits that `head` has and `base` does not. Merge commits are skipped: they carry no
 * authored change of their own, the commits they bring in are listed separately.
 */
export async function fetchRangeCommits(
    github: GitHubClient,
    repository: string,
    base: string,
    head: string,
): Promise<RangeCommit[]> {
    const separator = repository.indexOf("/");

    if (separator <= 0 || separator === repository.length - 1) {
        throw new Error(`Invalid repository name: ${repository}`);
    }

    const owner = repository.slice(0, separator);
    const name = repository.slice(separator + 1);
    const listed = await github.compareCommits(repository, base, head);
    const commits: RangeCommit[] = [];

    for (const entry of listed) {
        if (entry.parentCount > 1) {
            continue;
        }

        const page = await github.graphql<RangeCommitResponse>(RANGE_COMMIT_QUERY, {
            owner,
            name,
            oid: entry.sha,
        });
        const object = page.repository.object;

        if (!object) {
            throw new Error(`Commit ${entry.sha} could not be queried`);
        }

        if (object.authors.pageInfo.hasNextPage) {
            // Never judge a commit by a truncated author list.
            throw new Error(`Commit ${entry.sha} has more than 100 authors`);
        }

        const signature = object.signature;

        commits.push({
            oid: object.oid,
            message: object.message,
            // GitHub guarantees that the primary Git author is first.
            actors: object.authors.nodes.map((node, index) => ({
                commit: object.oid,
                name: String(node?.name ?? ""),
                email: String(node?.email ?? ""),
                // A login without the account ID that GitHub observed cannot be tied to one account, so the
                // author stays unresolved instead of being looked up by a login that may have changed hands.
                login: node?.user?.login && node.user.databaseId != null ? String(node.user.login) : null,
                userId: node?.user?.databaseId ?? null,
                isCoauthor: index > 0,
            })),
            primaryAuthorId: object.authors.nodes[0]?.user?.databaseId ?? null,
            signature: signature
                ? {
                    valid: signature.isValid && signature.state === "VALID",
                    signerId: signature.signer?.databaseId ?? null,
                    wasSignedByGitHub: signature.wasSignedByGitHub,
                }
                : null,
        });
    }

    return commits;
}

/**
 * Finds a commit in which `userId` accepted the effective CLA with the acceptance trailer.
 *
 * The trailer is only the contributor's own statement when the commit proves it was made by them:
 * they are the primary author, GitHub verifies the signature, and the signer is that same account.
 * A signature made by someone else (a maintainer who rebased or applied the commit) or by GitHub
 * itself (a web merge) says nothing about the author, so it never counts. Co-authors cannot accept
 * through a commit they did not sign.
 */
export function findTrailerAcceptance(
    commits: RangeCommit[],
    userId: number,
    version: number,
    digest: string,
): RangeCommit | null {
    for (const commit of commits) {
        const signature = commit.signature;

        if (
            commit.primaryAuthorId !== userId ||
            !signature ||
            !signature.valid ||
            signature.wasSignedByGitHub ||
            signature.signerId !== userId
        ) {
            continue;
        }

        const trailer = parseAcceptanceTrailer(commit.message);

        if (trailer && trailer.version === version && trailer.sha256 === digest) {
            return commit;
        }
    }

    return null;
}
