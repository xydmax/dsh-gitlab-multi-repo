import type { RepositoryChoice } from "./types.ts"
import { repositorySelectable, sameRepositoryPath } from "./core.ts"

/**
 * Resolve the panel's current repository from the Host inventory.
 *
 * The inventory is the allow-list for switching: an explicit selection becomes
 * current only while the Host still lists it as selectable. Without a
 * selection the session repository's root is the current checkout. When the
 * session cwd is a plain folder, its first nested Git repository is selected
 * instead of leaving the panel on the non-Git folder.
 */
export function resolveRepositoryChoice(
  repositories: readonly RepositoryChoice[] | undefined,
  selected: string | undefined,
): RepositoryChoice | undefined {
  if (!repositories) return undefined
  if (selected !== undefined) {
    const chosen = repositories.find((repo) => sameRepositoryPath(repo.cwd, selected))
    return chosen && repositorySelectable(chosen) ? chosen : undefined
  }
  return repositories.find((repo) => repo.kind === "root" && repositorySelectable(repo))
    ?? repositories.find((repo) => repo.kind === "child" && repositorySelectable(repo))
    ?? repositories.find((repo) => repo.kind === "workspace" && repositorySelectable(repo))
    ?? repositories.find(repositorySelectable)
}

/** The checkout Git operations should use, or `undefined` for a display-only folder. */
export function repositoryCheckout(repo: RepositoryChoice | undefined): string | undefined {
  return repo && repo.kind !== "workspace" ? repo.cwd : undefined
}
