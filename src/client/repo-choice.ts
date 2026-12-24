const KEY = "dsh-gitlab-multi-repo.repo-choice.v1"
const LIMIT = 100

interface Entry {
  /** The panel's remount identity: one session working in one folder. */
  scope: string
  selected: string
  at: number
}

function read(): Entry[] {
  try {
    const raw = localStorage.getItem(KEY)
    const parsed = raw ? (JSON.parse(raw) as Entry[]) : []
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry?.scope === "string" && typeof entry?.selected === "string") : []
  } catch {
    return []
  }
}

function write(entries: Entry[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(entries.slice(-LIMIT)))
  } catch {
    // Ignore.
  }
}

/**
 * The repository choice is remembered per session-in-a-folder: switching to
 * another session in the same multi-repo folder restores that session's own
 * last explicitly chosen repository instead of a shared one. The Host
 * inventory remains the allow-list; a remembered selection the inventory no
 * longer lists is dropped by the panel as before. Entries are tiny and
 * trimmed to {@link LIMIT} most-recently-used ones, so the store stays a few
 * kilobytes at most.
 */
export function rememberRepoChoice(scope: string, selected: string | undefined) {
  const entries = read().filter((entry) => entry.scope !== scope)
  if (selected === undefined) {
    write(entries)
    return
  }
  write([...entries, { scope, selected, at: Date.now() }])
}

export function repoChoiceFor(scope: string): string | undefined {
  return read().find((entry) => entry.scope === scope)?.selected
}
