import type { Remote } from "../shared/types"
import type { createGitLab } from "./gitlab"
import type { createGitHub } from "./github"

type GitLab = ReturnType<typeof createGitLab>
type GitHub = ReturnType<typeof createGitHub>
/** The rest of the plugin (including the agent tools) consumes the GitLab-informed shape. */
export type Forge = GitLab

/**
 * Keeps the existing GitLab adapter untouched and adds GitHub beside it. Every call is routed from the checkout's
 * remembered remote, so two repositories in one session can use different hosting platforms without sharing tokens
 * or sending one platform's API requests to the other.
 */
export function createForge(gitlab: GitLab, github: GitHub): Forge {
  const remotes = new Map<string, Remote>()
  const current: { value?: Remote } = {}

  const rememberRemote = (remote: Remote) => {
    if (remote.provider === "github") github.rememberRemote(remote)
    else gitlab.rememberRemote(remote)
    current.value = remote
    remotes.set(remote.path, remote)
  }

  const repoRemote = (repo: string): Remote | undefined => {
    const known = remotes.get(repo) ?? gitlab.remoteOf(repo) ?? github.remoteOf(repo)
    if (known) return known
    const active = current.value
    if (active?.path === repo) return active
    // Never guess a provider from `owner/repo`: a two-segment path can be a GitHub repository or a top-level
    // GitLab group/project. A repository becomes routable only after its own remote has been seen.
    return undefined
  }

  const pick = (name: string, args: any[]): "gitlab" | "github" => {
    switch (name) {
      case "rememberRemote":
        return "gitlab"
      case "remoteOf":
        return "gitlab"
      case "viewer":
      case "meta":
      case "changes":
      case "searchAny":
        return args[0]?.provider === "github" ? "github" : "gitlab"
      case "mrs":
      case "branchMrs":
        return args[1]?.provider === "github" ? "github" : "gitlab"
      case "createIssue":
        return args[0]?.remote?.provider === "github" ? "github" : "gitlab"
      case "inbox":
      case "markRead":
      case "checkin":
        return current.value?.provider === "github" ? "github" : "gitlab"
      case "addComment":
      case "deleteComment":
      case "itemsInfo":
      case "editPeople":
      case "closeItem":
      case "reopenItem":
      case "viewerName":
        return repoRemote(String(args[0] ?? ""))?.provider === "github" ? "github" : "gitlab"
      default: {
        const first = args[0]
        if (first && typeof first === "object" && typeof first.repo === "string") {
          return repoRemote(first.repo)?.provider === "github" ? "github" : "gitlab"
        }
        return "gitlab"
      }
    }
  }

  const forge: Record<string, any> = {}
  for (const name of Object.keys(gitlab)) {
    if (name === "raw") continue
    forge[name] = (...args: any[]) => {
      if (name === "rememberRemote") return rememberRemote(args[0] as Remote)
      if (name === "remoteOf") return repoRemote(String(args[0]))
      const impl: Record<string, any> = pick(name, args) === "github" ? github : gitlab
      const method = impl[name]
      if (typeof method !== "function") throw new Error(`${name} is not supported for GitHub repositories yet.`)
      return method.apply(impl, args)
    }
  }
  forge.raw = gitlab.raw
  return forge as unknown as Forge
}
