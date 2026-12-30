import { existsSync, realpathSync } from "node:fs"
import { readdir, readFile, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { arg, batched, pathspec, run, type Log } from "./exec.ts"
import { BRANCH_FORMAT, LOG_FORMAT, FIELD, parseBranches, parseLog, parseRemote, parseStatus, parseSubmodules, parseWorktrees, sameRepositoryPath } from "../shared/core.ts"
import type { Branch, Commit, CommitDetails, CreateTagResult, MergeRequests, Operation, Overview, PrDefaults, Remote, RepositoryChoice, StashEntry } from "../shared/types.ts"

const FACTS_TTL = 60_000
const OPEN_MRS_TTL = 2 * 60_000
const TIMEOUT = 5 * 60_000
const MAX_OUTPUT = 64 * 1024 * 1024

export interface GitDeps {
  log: Log
  emitChanged: (event: { cwd: string; remote?: boolean; pulls?: boolean }) => void
  /** Remote overrides from config/environment. */
  host?: string
  project?: string
  apiBase?: string
  /** "auto" (the default) chooses by the remote host; an explicit value overrides detection. */
  provider?: "auto" | "gitlab" | "github"
  /** Self-hosted GitHub Enterprise hostname (public github.com is always auto-detected). */
  githubHost?: string
  /** GitHub API base, e.g. a GitHub Enterprise or test endpoint. */
  githubApiBase?: string
  defaultBranch?: string
}

export interface GitFacts {
  root: string
  gitDir: string
  common: string
  /** The main checkout of this repository, which is `root` unless the session works in a linked worktree. */
  mainRoot: string
  remote: Remote | null
  defaultBranch: string | null
}

export function createGit(deps: GitDeps) {
  const queued = new Map<string, Promise<unknown>>()
  const facts = new Map<string, { at: number; value: Promise<unknown> }>()
  const openMrs = new Map<string, { at: number; value: Promise<MergeRequests> }>()

  const git = (cwd: string, args: readonly string[], signal?: AbortSignal) => run("git", args, cwd, { signal, timeout: TIMEOUT })
  const probe = (cwd: string, args: readonly string[], signal?: AbortSignal) =>
    run("git", args, cwd, { signal, quiet: true, timeout: TIMEOUT }).catch(() => "")

  /**
   * The physical long-path spelling of a directory. Windows may hand the session
   * a short-name (8.3) spelling that `git rev-parse` does not echo back, so the
   * plain comparison alone would reject real checkouts.
   */
  const physicalPath = (dir: string) => {
    try {
      return realpathSync.native(dir)
    } catch {
      return dir
    }
  }

  const fact = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    const known = facts.get(key)
    if (known && Date.now() - known.at < FACTS_TTL) return known.value as Promise<T>
    const value = read()
    facts.set(key, { at: Date.now(), value })
    void value.catch(() => facts.delete(key))
    return value
  }

  const readRemote = async (cwd: string): Promise<Remote | null> => {
    const names = (await probe(cwd, ["remote"])).split("\n").filter(Boolean)
    const ordered = [...names.filter((name) => name === "origin"), ...names.filter((name) => name !== "origin")]
    for (const name of ordered) {
      const url = await probe(cwd, ["remote", "get-url", name])
      const forced = deps.provider === "github" || deps.provider === "gitlab" ? deps.provider : undefined
      const detected = parseRemote(name, url, {
        ...(forced ? { provider: forced } : {}),
        ...(deps.githubHost ? { githubHost: deps.githubHost } : {}),
      })
      if (detected?.provider === "github") {
        return deps.githubApiBase ? { ...detected, apiBase: deps.githubApiBase.replace(/\/$/, "") } : detected
      }
      const parsed = parseRemote(name, url, {
        ...(forced ? { provider: forced } : {}),
        ...(deps.host ? { host: deps.host } : {}),
        ...(deps.project ? { project: deps.project } : {}),
        ...(deps.apiBase ? { apiBase: deps.apiBase } : {}),
      })
      if (parsed) return parsed
    }
    if ((deps.apiBase || deps.project) && deps.provider !== "github") {
      return parseRemote("configured", `https://configured/${deps.project ?? "unknown/project"}.git`, {
        ...(deps.host ? { host: deps.host } : {}),
        ...(deps.project ? { project: deps.project } : {}),
        ...(deps.apiBase ? { apiBase: deps.apiBase } : {}),
      }) ?? null
    }
    return null
  }

  const remote = (cwd: string) => fact(`remote:${cwd}`, () => readRemote(cwd))

  const readDefaultBranch = async (cwd: string, remoteName: string | undefined): Promise<string | null> => {
    if (remoteName) {
      const symbolic = (await probe(cwd, ["symbolic-ref", "--short", `refs/remotes/${remoteName}/HEAD`])).trim()
      if (symbolic) return symbolic.slice(remoteName.length + 1)
    }
    const local = (await probe(cwd, ["branch", "--list", "main", "master", "--format=%(refname:short)"]))
      .split("\n")
      .filter(Boolean)
    return local.includes("main") ? "main" : (local[0] ?? null)
  }

  const defaultBranch = (cwd: string, remoteName: string | undefined) =>
    fact(`default:${cwd}:${remoteName ?? ""}`, async () => deps.defaultBranch || readDefaultBranch(cwd, remoteName))

  const operation = (gitDir: string): Operation => {
    if (existsSync(join(gitDir, "rebase-apply", "applying"))) return "am"
    if (existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))) return "rebase"
    if (existsSync(join(gitDir, "MERGE_HEAD"))) return "merge"
    if (existsSync(join(gitDir, "CHERRY_PICK_HEAD"))) return "cherry-pick"
    if (existsSync(join(gitDir, "REVERT_HEAD"))) return "revert"
    return null
  }

  const currentBranch = async (cwd: string) => (await git(cwd, ["branch", "--show-current"])).trim()

  const baseRef = async (cwd: string) => {
    const remoteName = (await remote(cwd))?.name ?? "origin"
    const name = await defaultBranch(cwd, remoteName)
    if (!name) return null
    const tracked = (await probe(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remoteName}/${name}`])).trim()
    return { name, ref: tracked ? `${remoteName}/${name}` : name }
  }

  const mutate = <T>(cwd: string, work: () => Promise<T>, remoteChange = false) => {
    facts.clear()
    const next = (queued.get(cwd) ?? Promise.resolve()).then(work, work)
    const settled = next.catch(() => undefined)
    queued.set(cwd, settled)
    void settled.then(() => {
      if (queued.get(cwd) === settled) queued.delete(cwd)
    })
    return next.finally(() => {
      if (remoteChange) openMrs.clear()
      deps.emitChanged({ cwd, remote: remoteChange })
    })
  }

  const write = (cwd: string, args: readonly string[], remoteChange = false) => mutate(cwd, () => git(cwd, args), remoteChange)

  /** Accepts only `stash@{N}` so a stray client value can never name another ref. */
  const stashRef = (ref: unknown) => {
    const value = String(ref ?? "stash@{0}")
    if (!/^stash@\{\d+\}$/.test(value)) throw new Error(`"${value}" is not a stash reference.`)
    return value
  }

  const factsOf = async (cwd: string): Promise<GitFacts | null> => {
    const top = (await probe(cwd, ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"])).trim().split(/\r?\n/)
    const [root, gitDir, common] = top
    if (!root || !gitDir) return null
    const shared = !common ? gitDir : isAbsolute(common) ? common : join(cwd, common)
    return {
      root,
      gitDir,
      common: shared,
      // A linked worktree keeps the shared dir under the main checkout's `.git`, so its parent is that checkout.
      mainRoot: basename(shared) === ".git" ? dirname(shared) : root,
      remote: await remote(cwd),
      defaultBranch: await defaultBranch(cwd, (await remote(cwd))?.name),
    }
  }

  /**
   * A non-Git workspace is still useful as a folder of checkouts: list the
   * workspace itself plus Git repositories directly inside it. Keep this
   * shallow and skip dependency folders so opening a large workspace stays quick.
   */
  const workspaceRepositories = async (cwd: string): Promise<RepositoryChoice[]> => {
    const workspace = resolve(cwd)
    const choices: RepositoryChoice[] = [{ cwd: workspace, name: basename(workspace) || workspace, root: workspace, kind: "workspace" }]
    let entries
    try {
      entries = await readdir(workspace, { withFileTypes: true })
    } catch {
      return choices
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name.startsWith(".")) continue
      const candidate = join(workspace, entry.name)
      if (!existsSync(join(candidate, ".git"))) continue
      const top = (await probe(candidate, ["rev-parse", "--show-toplevel"])).trim()
      if (!top) continue
      if (!sameRepositoryPath(top, candidate) && !sameRepositoryPath(top, physicalPath(candidate))) continue
      choices.push({ cwd: top, name: entry.name, root: top, kind: "child" })
    }
    return [choices[0], ...choices.slice(1).sort((a, b) => a.name.localeCompare(b.name))]
  }

  /** The session directory's own inventory: root repository plus submodules, or the folder of checkouts it is. */
  const sessionRepositories = async (cwd: string): Promise<RepositoryChoice[]> => {
    const found = await factsOf(cwd)
    if (!found) return workspaceRepositories(cwd)
    const root = await realpath(found.root).catch(() => resolve(found.root))
    const rootChoice: RepositoryChoice = { cwd: found.root, name: basename(found.root), root: found.root, kind: "root" }
    const output = await probe(found.root, ["config", "--file", ".gitmodules", "--null", "--get-regexp", "^submodule\\..*\\..*$"])
    const shared = join(await realpath(parentOf(found.common)).catch(() => parentOf(found.common)), "modules")
    const modules: RepositoryChoice[] = []
    for (const entry of parseSubmodules(output.trim())) {
      const path = resolve(found.root, entry.path)
      const inside = relative(found.root, path)
      if (!inside || isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)) continue
      // Stage/working-tree facts, not `.gitmodules` alone: stale declarations and bare gitlinks are not mounted checkouts.
      const gitlink = (await probe(found.root, ["ls-files", "--stage", "-z", "--", pathspec(entry.path)])).split(" ")[0] === "160000"
      if (gitlink) modules.push({ cwd: path, name: entry.path, root: path, kind: "submodule" })
    }
    const choices = await Promise.all(modules.map(async (choice): Promise<RepositoryChoice> => {
      const submodule = await git(choice.cwd, ["rev-parse", "--show-toplevel", "--git-common-dir"]).then((output) => output.trim().split(/\r?\n/), () => [])
      const [top, common] = submodule
      if (!top || !common) return { ...choice, missing: true }
      const subRoot = await realpath(top).catch(() => resolve(top))
      if (subRoot === root || subRoot === resolve(found.root)) return { ...choice, missing: true }
      const actualCommon = isAbsolute(common) ? common : join(choice.cwd, common)
      if (!isAbsolute(relative(shared, actualCommon)) && existsSync(join(actualCommon, "commondir"))
        && !existsSync(join(found.common, "modules"))) {
        return { ...choice, unavailable: "This linked worktree's submodule has no runnable gitfile. Open its registered checkout or the parent repository for this submodule." }
      }
      return choice
    }))
    return [rootChoice, ...choices]
  }

  /**
   * The repository inventory the panel may switch between. `cwd` is the session
   * directory; `extras` are additional environment directories (DSH 0.4
   * workspaces may list several), each contributing itself when it is a
   * checkout or its direct subfolder repositories otherwise. Duplicates across
   * directories collapse; without `extras` this is the session directory's
   * inventory alone.
   */
  const repositories = async (cwd: string, extras?: readonly string[]): Promise<RepositoryChoice[]> => {
    const choices = await sessionRepositories(cwd)
    if (!extras?.length) return choices
    const merged: RepositoryChoice[] = []
    const seen: string[] = []
    const push = (choice: RepositoryChoice) => {
      if (seen.some((path) => sameRepositoryPath(path, choice.cwd))) return
      seen.push(choice.cwd)
      merged.push(choice)
    }
    choices.forEach(push)
    const cwdPhysical = physicalPath(cwd)
    for (const extra of extras) {
      if (!extra || !existsSync(resolve(extra))) continue
      if (sameRepositoryPath(extra, cwd) || sameRepositoryPath(physicalPath(extra), cwdPhysical)) continue
      const found = await factsOf(extra)
      if (found) {
        // An environment directory that is itself a checkout contributes that repository.
        push({ cwd: found.root, name: basename(found.root), root: found.root, kind: "child", origin: "environment" })
      } else {
        for (const choice of await workspaceRepositories(extra)) push({ ...choice, origin: "environment" })
      }
    }
    return merged
  }

  const ensurePushed = async (cwd: string) => {
    const status = parseStatus(await git(cwd, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=no"]))
    const branch = status.branch.branch
    if (!branch) throw new Error("Check out a branch before creating a merge request.")
    const upstreamRemote = (await probe(cwd, ["config", "--get", `branch.${branch}.remote`])).trim()
    if (status.branch.upstream && status.branch.upstream === `${upstreamRemote}/${branch}`) {
      if (status.branch.ahead > 0) await git(cwd, ["push", upstreamRemote, `HEAD:refs/heads/${branch}`])
      return branch
    }
    const repo = await remote(cwd)
    await git(cwd, ["push", "-u", repo?.name ?? "origin", `HEAD:refs/heads/${branch}`])
    return branch
  }

  const readOpenMrs = async (cwd: string, fetchMrs: (remote: Remote) => Promise<MergeRequests>): Promise<MergeRequests> => {
    if (!await factsOf(cwd)) throw new Error("This repository is not available. Reopen its parent repository and select another checkout.")
    const repo = await remote(cwd)
    if (!repo) return { error: "No GitLab remote found for this repository.", items: [] }
    const key = `${repo.apiBase}/${repo.path}`
    const known = openMrs.get(key)
    if (known && Date.now() - known.at < OPEN_MRS_TTL) return known.value
    const value = fetchMrs(repo)
    openMrs.set(key, { at: Date.now(), value })
    void value.then((result) => { if (result.error) openMrs.delete(key) }, () => openMrs.delete(key))
    return value
  }

  return {
    git,
    probe,
    repositories,
    remote,
    defaultBranch,
    baseRef,
    currentBranch,
    ensurePushed,
    factsOf,
    readOpenMrs,
    facts,
    openMrs,
    mutate,
    write,
    operation,

    overview: async ({ cwd }: { cwd: string }, signal?: AbortSignal): Promise<Overview | null> => {
      const found = await factsOf(cwd)
      if (!found || !existsSync(found.gitDir)) return null
      const [status, stashes] = await Promise.all([
        // Without --untracked-files=all, `git status` collapses a wholly untracked
        // directory into a single `dir/` entry; list its files individually so the
        // changes panel can show and diff each one.
        git(cwd, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], signal),
        readFile(join(found.common, "logs", "refs", "stash"), "utf8").then((text) => text.split("\n").filter(Boolean).length, () => 0),
      ])
      const parsed = parseStatus(status)
      return {
        root: found.root,
        worktreeRoot: found.mainRoot,
        name: basename(found.root),
        branch: parsed.branch.branch,
        head: parsed.branch.head,
        upstream: parsed.branch.upstream,
        ahead: parsed.branch.ahead,
        behind: parsed.branch.behind,
        remote: found.remote,
        defaultBranch: found.defaultBranch,
        operation: operation(found.gitDir),
        stashes,
        files: parsed.files,
        gitlab: null,
      }
    },

    log: async ({ cwd, limit, scope }: { cwd: string; limit: number; scope: "current" | "local" | "all" }, signal?: AbortSignal): Promise<Commit[]> => {
      const args = ["log", "--topo-order", "--decorate=full", "--no-show-signature", `--format=${LOG_FORMAT}`, `-n${Math.max(1, Math.floor(limit) || 1)}`]
      const refs = async (): Promise<string[]> => {
        if (scope === "current") return ["HEAD"]
        if (scope === "all") return ["--branches", "--remotes", "--tags", "HEAD"]
        // A branch's configured upstream can point at a remote-tracking ref that
        // no longer exists (for example after a pruned fetch). Never pass those
        // stale names to `git log`: one missing ref makes git fail the whole
        // history query, which would look like a repository with no commits.
        const named = (await probe(cwd, ["for-each-ref", "--format=%(refname)", "refs/remotes"], signal))
          .split("\n")
          .filter(Boolean)
        const existing = new Set(named)
        const upstreams = (await probe(cwd, ["for-each-ref", "--format=%(upstream)", "refs/heads"], signal))
          .split("\n")
          .filter((ref, index, all) => ref.startsWith("refs/remotes/")
            && all.indexOf(ref) === index
            && ref !== "refs/remotes" && ref !== "refs/remotes/"
            && existing.has(ref))
        return ["--branches", "--tags", "HEAD", ...upstreams]
      }
      return parseLog(await git(cwd, [...args, ...(await refs()), "--"], signal))
    },

    show: async ({ cwd, hash }: { cwd: string; hash: string }, signal?: AbortSignal): Promise<CommitDetails> => {
      const [meta, files] = await Promise.all([
        git(cwd, ["show", "-s", "--no-show-signature", `--format=%H%x1f%an%x1f%ae%x1f%at%x1f%B`, arg(hash), "--"], signal),
        git(cwd, ["show", "--format=", "--no-show-signature", "--no-color", "--no-ext-diff", "--name-status", "-z", "-M", "-m", "--first-parent", arg(hash), "--"], signal),
      ])
      const [full, author, email, date, ...body] = meta.split(FIELD)
      const tokens = files.split("\0").filter(Boolean)
      const changed: { status: string; path: string }[] = []
      for (let i = 0; i < tokens.length; i++) {
        const status = tokens[i] ?? ""
        const renamed = status.startsWith("R") || status.startsWith("C")
        const path = renamed ? tokens[i + 2] : tokens[i + 1]
        i += renamed ? 2 : 1
        if (path) changed.push({ status: status[0] ?? "M", path })
      }
      return { hash: full ?? hash, author: author ?? "", email: email ?? "", date: Number(date ?? 0), body: body.join(FIELD).trim(), files: changed }
    },

    branches: async ({ cwd }: { cwd: string }, signal?: AbortSignal): Promise<Branch[]> => {
      const [refs, worktrees] = await Promise.all([
        git(cwd, ["for-each-ref", "--sort=-committerdate", `--format=${BRANCH_FORMAT}`, "refs/heads", "refs/remotes"], signal),
        probe(cwd, ["worktree", "list", "--porcelain"], signal),
      ])
      return parseBranches(refs, parseWorktrees(worktrees))
    },

    mergedBranches: async ({ cwd }: { cwd: string }, signal?: AbortSignal) => {
      const base = await baseRef(cwd)
      if (!base) return []
      const output = await git(cwd, ["for-each-ref", `--merged=${base.ref}`, "--format=%(refname:short)", "refs/heads"], signal)
      return output.split("\n").filter(Boolean)
    },

    outgoing: async ({ cwd }: { cwd: string }, signal?: AbortSignal) => {
      const [remotes, base] = await Promise.all([probe(cwd, ["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes"], signal), baseRef(cwd)])
      const unpushed = remotes.trim()
        ? parseLog(await probe(cwd, ["log", "--decorate=full", "--no-show-signature", `--format=${LOG_FORMAT}`, "-n50", "HEAD", "--not", "--remotes", "--"], signal))
        : []
      const ahead = base ? Number((await probe(cwd, ["rev-list", "--count", `${base.ref}..HEAD`, "--"], signal)).trim()) || 0 : 0
      return { unpushed, base: base?.name ?? null, ahead }
    },

    diff: async ({ cwd, path, staged, untracked, commit }: { cwd: string; path: string; staged: boolean; untracked: boolean; commit?: string }, signal?: AbortSignal) => {
      // A commit diff compares the commit against its first parent (or the
      // empty tree for a root commit), never against the working tree.
      if (commit) {
        return git(cwd, ["-c", "core.quotePath=false", "show", "--format=", "--no-color", "--no-ext-diff", "--find-renames", "--first-parent", arg(commit), "--", pathspec(path)], signal)
      }
      if (untracked) {
        const files = path.endsWith("/")
          ? (await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--", pathspec(path)], signal)).split("\0").filter(Boolean)
          : [path]
        const diffs = await Promise.all(
          files.slice(0, 20).map((file) =>
            run("git", ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", file], cwd, {
              signal,
              ok: (code) => code <= 1,
              timeout: TIMEOUT,
            }).catch(() => ""),
          ),
        )
        return diffs.join("") + (files.length > 20 ? `\n… ${files.length - 20} more files\n` : "")
      }
      return git(cwd, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", ...(staged ? ["--cached"] : []), "--", pathspec(path)], signal)
    },

    mrDefaults: async ({ cwd, base }: { cwd: string; base: string }): Promise<PrDefaults> => {
      const remoteName = (await remote(cwd))?.name ?? "origin"
      const range = (await probe(cwd, ["rev-parse", "--verify", "--quiet", `${remoteName}/${arg(base)}`])).trim()
        ? `${remoteName}/${base}..HEAD`
        : `${base}..HEAD`
      const subjects = (await probe(cwd, ["log", "--reverse", "--no-show-signature", "--format=%s", range, "--"])).split("\n").filter(Boolean)
      const branch = await currentBranch(cwd)
      const title = subjects.length === 1 ? (subjects[0] ?? branch) : branch.replace(/^[^/]+\//, "").replace(/[-_]+/g, " ")
      const template = await templateAt((await probe(cwd, ["rev-parse", "--show-toplevel"])).trim())
      return {
        title: title.charAt(0).toUpperCase() + title.slice(1),
        body: subjects.length > 1 ? subjects.map((subject) => `- ${subject}`).join("\n") : "",
        ...(template ? { template } : {}),
      }
    },

    stage: async ({ cwd, paths }: { cwd: string; paths: readonly string[] }) =>
      paths.length === 0 ? "" : mutate(cwd, () => batched(paths.map(pathspec)).reduce<Promise<string>>((previous, batch) => previous.then(() => git(cwd, ["add", "-A", "--", ...batch])), Promise.resolve(""))),
    unstage: async ({ cwd, paths }: { cwd: string; paths: readonly string[] }) =>
      paths.length === 0
        ? ""
        : mutate(cwd, async () => {
            const hasHead = !!(await probe(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])).trim()
            return batched(paths.map(pathspec)).reduce<Promise<string>>(
              (previous, batch) => previous.then(() => git(cwd, hasHead ? ["restore", "--staged", "--", ...batch] : ["rm", "--cached", "-r", "-q", "--", ...batch])),
              Promise.resolve(""),
            )
          }),
    discard: ({ cwd, tracked, untracked }: { cwd: string; tracked: readonly string[]; untracked: readonly string[] }) =>
      mutate(cwd, async () => {
        if (tracked.length > 0) await batched(tracked.map(pathspec)).reduce<Promise<string>>((previous, batch) => previous.then(() => git(cwd, ["restore", "--worktree", "--", ...batch])), Promise.resolve(""))
        if (untracked.length > 0) await batched(untracked.map(pathspec)).reduce<Promise<string>>((previous, batch) => previous.then(() => git(cwd, ["clean", "-fdq", "--", ...batch])), Promise.resolve(""))
        return ""
      }),
    commit: ({ cwd, message, amend, all }: { cwd: string; message: string; amend: boolean; all: boolean }) =>
      mutate(cwd, async () => {
        if (all) await git(cwd, ["add", "-A"])
        if (amend && !message) return git(cwd, ["commit", "--amend", "--no-edit"])
        return git(cwd, ["commit", "-m", message, ...(amend ? ["--amend"] : [])])
      }),
    checkout: async ({ cwd, ref, track }: { cwd: string; ref: string; track: string | null }) =>
      write(cwd, track ? ["switch", "-c", arg(ref), "--track", arg(track)] : ["switch", arg(ref)], true).catch((error: unknown) => {
        if (error instanceof Error && /a branch is expected|invalid reference/i.test(error.message)) return write(cwd, ["switch", "--detach", ref], true)
        throw error
      }),
    createBranch: ({ cwd, name, start, checkout }: { cwd: string; name: string; start: string | null; checkout: boolean }) =>
      write(cwd, [...(checkout ? ["switch", "-c"] : ["branch"]), arg(name), ...(start ? ["--no-track", arg(start)] : [])]),
    createTag: ({ cwd, name, message, target, push }: { cwd: string; name: string; message?: string; target?: string | null; push?: boolean }): Promise<CreateTagResult> =>
      mutate(cwd, async () => {
        const tag = name.trim()
        if (!tag) throw new Error("Tag name is required.")
        arg(tag)
        const valid = await git(cwd, ["check-ref-format", `refs/tags/${tag}`]).then(() => true, () => false)
        if (!valid) throw new Error(`"${tag}" is not a valid tag name.`)
        if ((await probe(cwd, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`])).trim()) {
          throw new Error(`Tag "${tag}" already exists.`)
        }
        const selector = target?.trim() || "HEAD"
        const sha = (await git(cwd, ["rev-parse", "--verify", `${arg(selector)}^{commit}`]).catch(() => {
          throw new Error(`Cannot tag "${selector}": it is not a commit.`)
        })).trim()
        const annotation = (message ?? "").trim()
        await git(cwd, annotation ? ["tag", "-a", arg(tag), "-m", annotation, sha] : ["tag", arg(tag), sha])
        let pushed = false
        let pushError: string | undefined
        if (push) {
          const repo = await remote(cwd)
          const remoteName = repo?.name ?? "origin"
          try {
            await git(cwd, ["push", arg(remoteName), `refs/tags/${tag}`])
            pushed = true
          } catch (error) {
            pushError = error instanceof Error ? error.message : String(error)
          }
        }
        return { name: tag, sha, pushed, ...(pushError ? { pushError } : {}) }
      }, !!push),
    deleteBranch: ({ cwd, name, force }: { cwd: string; name: string; force: boolean }) => write(cwd, ["branch", force ? "-D" : "-d", arg(name)]),
    deleteBranches: ({ cwd, names, force }: { cwd: string; names: readonly string[]; force: boolean }) =>
      mutate(cwd, () =>
        names.reduce<Promise<{ name: string; error: string | null }[]>>(async (previous, name) => {
          const done = await previous
          const error = await git(cwd, ["branch", force ? "-D" : "-d", arg(name)]).then(() => null, (failure: unknown) => (failure instanceof Error ? failure.message : String(failure)))
          return [...done, { name, error }]
        }, Promise.resolve([])),
      ),
    undoCommit: ({ cwd }: { cwd: string }) =>
      mutate(cwd, async () => {
        const gitDir = (await git(cwd, ["rev-parse", "--absolute-git-dir"])).trim()
        if (operation(gitDir)) throw new Error("Finish or abort the operation in progress first.")
        const parents = (await git(cwd, ["rev-list", "--parents", "-n1", "HEAD", "--"])).trim().split(" ").slice(1)
        if (parents.length === 0) throw new Error("The first commit of a repository cannot be undone here.")
        if (parents.length > 1) throw new Error("A merge commit cannot be undone here.")
        if ((await probe(cwd, ["branch", "-r", "--contains", "HEAD"])).trim()) throw new Error("The last commit is already on a remote; undoing it would rewrite published history.")
        return git(cwd, ["reset", "--soft", "HEAD~1"])
      }),
    deleteRemoteBranch: ({ cwd, remote: remoteName, name }: { cwd: string; remote: string; name: string }) => write(cwd, ["push", arg(remoteName), "--delete", arg(name)], true),
    merge: ({ cwd, ref }: { cwd: string; ref: string }) => write(cwd, ["merge", "--no-edit", arg(ref)]),
    rebase: ({ cwd, ref }: { cwd: string; ref: string }) => write(cwd, ["rebase", arg(ref)]),
    cherryPick: ({ cwd, hash }: { cwd: string; hash: string }) => write(cwd, ["cherry-pick", arg(hash)]),
    revert: ({ cwd, hash }: { cwd: string; hash: string }) => write(cwd, ["revert", "--no-edit", arg(hash)]),
    abort: ({ cwd }: { cwd: string }) =>
      mutate(cwd, async () => {
        const gitDir = (await git(cwd, ["rev-parse", "--absolute-git-dir"])).trim()
        const op = operation(gitDir)
        if (!op) return ""
        return git(cwd, [op, "--abort"])
      }),
    continue: ({ cwd }: { cwd: string }) =>
      mutate(cwd, async () => {
        const gitDir = (await git(cwd, ["rev-parse", "--absolute-git-dir"])).trim()
        const op = operation(gitDir)
        if (!op) return ""
        if (op === "merge") return git(cwd, ["commit", "--no-edit"])
        return git(cwd, [op, "--continue"])
      }),
    fetch: ({ cwd }: { cwd: string }) => write(cwd, ["fetch", "--all", "--prune"], true),
    pull: ({ cwd }: { cwd: string }) => write(cwd, ["pull"], true),
    pullFrom: ({ cwd, remote, branch }: { cwd: string; remote: string; branch: string }) =>
      write(cwd, ["pull", arg(remote), arg(branch)], true),
    push: ({ cwd, force }: { cwd: string; force: boolean }) =>
      mutate(cwd, async () => {
        const upstream = await probe(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
        if (upstream.trim()) return git(cwd, ["push", ...(force ? ["--force-with-lease"] : [])])
        const repo = await remote(cwd)
        return git(cwd, ["push", "-u", repo?.name ?? "origin", "HEAD", ...(force ? ["--force-with-lease"] : [])])
      }, true),
    pushBranch: ({ cwd, name }: { cwd: string; name: string }) =>
      mutate(cwd, async () => {
        const repo = await remote(cwd)
        return git(cwd, ["push", "-u", repo?.name ?? "origin", arg(name)])
      }, true),
    stash: ({ cwd, message }: { cwd: string; message?: string }) => {
      const note = (message ?? "").trim()
      return write(cwd, ["stash", "push", "--include-untracked", ...(note ? ["-m", note] : [])])
    },
    stashList: async ({ cwd }: { cwd: string }): Promise<StashEntry[]> => {
      // %gd = reflog selector (stash@{0}), %gs = the stash's reflog subject ("WIP on main: …" or "On main: <user message>").
      const output = await probe(cwd, ["stash", "list", "--format=%gd%x1f%H%x1f%gs%x1f%at"])
      return output.split("\n").filter(Boolean).map((line) => {
        const [ref, hash, subject, date] = line.split(FIELD)
        const info = /^(?:WIP on|On) ([^:]+): (.*)$/.exec(subject ?? "")
        return { ref, hash, branch: info?.[1] ?? "", message: info?.[2] ?? subject ?? "", date: Number(date) }
      })
    },
    stashShow: async ({ cwd, ref }: { cwd: string; ref: string }) => {
      const target = stashRef(ref)
      // Older git does not know --include-untracked on `stash show`; fall back to the tracked-only patch.
      return git(cwd, ["stash", "show", "-p", "--include-untracked", "--no-color", target])
        .catch(() => git(cwd, ["stash", "show", "-p", "--no-color", target]))
    },
    // async so an invalid ref rejects instead of throwing synchronously out of the method call.
    stashApply: async ({ cwd, ref }: { cwd: string; ref: string }) => write(cwd, ["stash", "apply", stashRef(ref)]),
    stashPop: async ({ cwd, ref }: { cwd: string; ref?: string }) => write(cwd, ["stash", "pop", ...(ref ? [stashRef(ref)] : [])]),
    stashDrop: async ({ cwd, ref }: { cwd: string; ref: string }) => write(cwd, ["stash", "drop", stashRef(ref)]),

    worktreeAdd: ({ cwd, branch, base }: { cwd: string; branch: string; base: string }) =>
      mutate(cwd, async () => {
        const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim()
        if (!root) throw new Error("This directory is not a git work tree.")
        const safe = branch.replace(/[^\w.-]+/g, "-")
        let path = join(join(root, ".."), `${basename(root)}-${safe}`)
        let suffix = 2
        while (existsSync(path)) path = join(join(root, ".."), `${basename(root)}-${safe}-${suffix++}`)
        // An existing branch is attached rather than recreated; git still refuses one another work tree holds.
        const known = await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${arg(branch)}`]).then((out) => out.trim() !== "", () => false)
        await git(cwd, known ? ["worktree", "add", path, arg(branch)] : ["worktree", "add", "-b", arg(branch), path, arg(base)])
        return { path }
      }, true),

    worktreeRemove: async ({ cwd, path, force }: { cwd: string; path: string; force: boolean }) => {
      const found = await factsOf(cwd)
      if (!found) throw new Error("This directory is not a git work tree.")
      if (found.mainRoot === path) throw new Error("The main checkout cannot be removed as a worktree.")
      // Queued and announced against the main checkout: git refuses to remove the tree it runs from, and the folder
      // this call was addressed to stops existing, so nothing may watch it afterwards.
      return mutate(found.mainRoot, () => git(found.mainRoot, ["worktree", "remove", ...(force ? ["--force"] : []), arg(path)]), true)
    },

    checkoutMrs: ({ cwd, mr, provider }: { cwd: string; mr: MergeRequestForCheckout; provider?: "gitlab" | "github" }) =>
      mutate(cwd, async () => {
        const remoteName = (await remote(cwd))?.name ?? "origin"
        const ref = provider === "github" ? `pull/${mr.number}/head` : `merge-requests/${mr.number}/head`
        const local = provider === "github" ? `pr-${mr.number}` : `mr-${mr.number}`
        try {
          await git(cwd, ["fetch", remoteName, `${ref}:refs/heads/${local}`])
          return await git(cwd, ["switch", local])
        } catch {
          await git(cwd, ["fetch", remoteName, `${mr.head}:refs/remotes/${remoteName}/${mr.head}`])
          return git(cwd, ["switch", "-c", arg(mr.head), "--track", `${remoteName}/${mr.head}`])
        }
      }, true),
  }
}

function parentOf(path: string) {
  return dirname(resolve(path))
}

export interface MergeRequestForCheckout {
  number: number
  head: string
}

export type Git = ReturnType<typeof createGit>

/** The merge request template GitLab and the panel look for. */
async function templateAt(root: string) {
  if (!root) return undefined
  const dirs = await Promise.all(
    [join(root, ".gitlab", "merge_request_templates"), join(root, ".gitlab"), join(root, ".github"), root, join(root, "docs")].map(async (dir) => ({
      dir,
      names: await readdir(dir).catch(() => [] as string[]),
    })),
  )
  const named = (wanted: string) => dirs.flatMap((entry) => entry.names.filter((name) => name.toLowerCase() === wanted).map((name) => join(entry.dir, name)))
  const folder = join(root, ".gitlab", "merge_request_templates")
  const inFolder = (await readdir(folder).catch(() => [] as string[])).filter((name) => name.toLowerCase().endsWith(".md")).sort().map((name) => join(folder, name))
  const path = named("merge_request_template.md")[0] ?? named("pull_request_template.md")[0] ?? inFolder[0]
  if (!path) return undefined
  const text = await readFile(path, "utf8").catch(() => undefined)
  return text?.trim() ? text.slice(0, 20_000) : undefined
}
