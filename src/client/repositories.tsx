import { useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { repositorySelectable, sameRepositoryPath } from "../shared/core"
import type { RepositoryChoice } from "../shared/types"
import { errorText, useRepositories } from "./api"
import { t } from "./i18n"
import { Icon, IconButton, Spinner } from "./ui"

/**
 * The chosen submodule is only a view target; it is not the session's working directory.
 */
export function useRepositorySelection(sessionId: string, cwd: string) {
  const key = JSON.stringify([sessionId, cwd])
  const [choice, setChoice] = useState<{ key: string; cwd?: string }>()
  const selected = choice?.key === key ? choice.cwd : undefined
  return {
    selected,
    select: (directory: string | undefined) => setChoice({ key, cwd: directory }),
  }
}

export interface RepositorySwitcherProps {
  sessionId: string
  cwd: string
  current?: RepositoryChoice
  canSwitch: boolean
  recovery?: boolean
  onSelect: (directory: string | undefined) => void
  onRefresh: () => void
}

export function RepositorySwitcher(props: RepositorySwitcherProps) {
  const repositories = useRepositories(props.cwd, props.sessionId)
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ top: 0, left: 0, width: 260 })
  const openTrigger = useRef<HTMLButtonElement>(null)
  const openedWithMouse = useRef(false)

  const close = (restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) trigger.current?.focus()
  }

  const dismiss = () => {
    setOpen(false)
    if (!openedWithMouse.current) openTrigger.current = trigger.current
    trigger.current?.focus({ preventScroll: true })
    openedWithMouse.current = true
  }

  useLayoutEffect(() => {
    if (!open) return
    const bounds = trigger.current?.getBoundingClientRect()
    const nativeWidth = trigger.current?.offsetWidth ?? 0
    const width = Math.max(240, Math.min(window.innerWidth - 16, Math.max(nativeWidth, 260)))
    if (bounds) setPosition({ top: bounds.bottom + 4, left: Math.max(8, Math.min(window.innerWidth - width - 8, bounds.left)), width })
    const escape = (event: KeyboardEvent) => {
      event.stopPropagation()
      close(true)
    }
    const outside = (event: MouseEvent) => {
      const target = event.target as Node
      if (trigger.current?.contains(target) || list.current?.contains(target)) return
      close()
    }
    const clamp = () => close()
    const scroll = (event: Event) => {
      const target = event.target
      // Scrolling inside the repository list is navigation, not a reason to dismiss it.
      if (target instanceof Node && list.current?.contains(target)) return
      close()
    }
    const released = (event: KeyboardEvent) => {
      if (event.key === "Tab" && list.current?.contains(document.activeElement)) dismiss()
    }
    document.addEventListener("keydown", escape, true)
    document.addEventListener("keydown", released)
    document.addEventListener("mousedown", outside)
    document.addEventListener("click", outside)
    window.addEventListener("resize", clamp)
    window.addEventListener("scroll", scroll, true)
    return () => {
      document.removeEventListener("keydown", escape, true)
      document.removeEventListener("keydown", released)
      document.removeEventListener("mousedown", outside)
      document.removeEventListener("click", outside)
      window.removeEventListener("resize", clamp)
      window.removeEventListener("scroll", scroll, true)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const triggerBounds = trigger.current?.getBoundingClientRect()
    if (triggerBounds) setPosition({ top: triggerBounds.bottom + 4, left: Math.max(8, Math.min(window.innerWidth - 268, triggerBounds.left)), width: Math.max(240, Math.min(window.innerWidth - 16, Math.max(trigger.current?.offsetWidth ?? 0, 260))) })
    list.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')?.scrollIntoView({ block: "nearest" })
    if (!openedWithMouse.current) list.current?.focus({ preventScroll: true })
  }, [open])

  const pick = (repo: RepositoryChoice) => {
    close(true)
    openedWithMouse.current = true
    // Pass an explicit directory even for the session root: `undefined` means
    // "automatic choice", which would pick the first nested checkout for a
    // non-Git session folder and make switching back appear ignored.
    props.onSelect(repo.kind === "workspace" || sameRepositoryPath(repo.cwd, props.cwd) ? props.cwd : repo.cwd)
  }
  const label = props.current?.name ?? (repositories.isLoading ? t("Loading repositories…") : t("Repository"))
  const localRepositories = repositories.data?.filter((repo) => repo.origin !== "environment") ?? []
  const environmentRepositories = repositories.data?.filter((repo) => repo.origin === "environment") ?? []
  const workspaceInventory = localRepositories.some((repo) => repo.kind === "workspace")
  const hasRepository = repositories.data?.some((repo) => repo.kind !== "workspace") ?? false
  const unavailable = props.current?.unavailable
  const disabled = !props.canSwitch || !!unavailable
  const row = (repo: RepositoryChoice) => (
    <button
      key={repo.cwd}
      type="button"
      className="glp-menu-item glp-repository-option"
      role="menuitemradio"
      aria-checked={sameRepositoryPath(props.current?.cwd ?? props.cwd, repo.cwd)}
      data-selected={sameRepositoryPath(props.current?.cwd ?? props.cwd, repo.cwd) ? "" : undefined}
      title={repo.root}
      disabled={!repositorySelectable(repo)}
      onClick={() => { if (props.canSwitch && repositorySelectable(repo)) pick(repo) }}
    >
      <span className="glp-repository-option-icon">
        <Icon name={repo.kind === "submodule" || repo.kind === "child" ? "gitlab" : "folder"} size={12} />
      </span>
      <span className="glp-col" style={{ flex: 1, gap: 1 }}>
        <span className="glp-repository-option-label glp-ellipsis" title={repo.name} style={{ fontSize: 12 }}>{repo.name}</span>
        {repo.kind === "submodule"
          ? <span className="glp-faint" style={{ fontSize: 10.5 }}>{repo.unavailable ? t("Submodule unavailable") : repo.missing ? t("Submodule not checked out") : t("Git submodule")}</span>
          : repo.kind === "child"
            ? <span className="glp-faint" style={{ fontSize: 10.5 }}>{repo.origin === "environment" ? t("Git repository in an environment directory") : t("Git repository in subfolder")}</span>
            : repo.kind === "workspace"
              ? <span className="glp-faint" style={{ fontSize: 10.5 }}>{repo.origin === "environment" ? t("Environment directory") : t("Workspace folder")}</span>
              : null}
      </span>
      {sameRepositoryPath(props.current?.cwd ?? props.cwd, repo.cwd) && props.canSwitch ? <Icon name="check" size={12} style={{ flex: "none", marginTop: 2 }} /> : null}
    </button>
  )
  return (
    <>
      <div className="glp-repo glp-row">
        <button
          ref={trigger}
          data-recovery={props.recovery ? "" : undefined}
          type="button"
          className="glp-branch-button glp-repo-button"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t("Select repository")}
          title={disabled ? label : `${t("Select repository")} · ${props.current?.root ?? props.cwd}`}
          disabled={disabled}
          data-disabled={disabled ? "" : undefined}
          onMouseDown={(event) => {
            if (disabled) return
            if (event.button === 0) {
              openedWithMouse.current = !open
              openTrigger.current = trigger.current
              return
            }
            if (!open) props.onRefresh()
            setOpen(!open)
          }}
          onClick={() => {
            if (disabled) return
            if (openTrigger.current !== trigger.current && !open) props.onRefresh()
            setOpen(!open)
          }}
        >
          <Icon name="folder" size={13} />
          <span className="glp-ellipsis">{label}</span>
          <Icon name="chevron-down" size={11} className="glp-faint" />
        </button>
      </div>
      {open
        ? createPortal(
            <div className="glp-portal">
              <button type="button" tabIndex={-1} aria-label={t("Close")} className="glp-repository-dismiss" style={{ position: "fixed", inset: 0, border: 0, padding: 0, background: "transparent" }} onMouseDown={(event) => { if (event.button === 0) close() }} />
              {position.top > 0 ? <div
                ref={list}
                className="glp-menu glp-repository-list"
                role="menu"
                aria-label={t("Select repository")}
                tabIndex={-1}
                style={{ position: "fixed", pointerEvents: "auto", ...position }}
                onKeyDown={(event) => {
                  const items = [...(list.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ?? [])]
                  const index = items.findIndex((item) => item === document.activeElement)
                  let next: number | undefined
                  if (event.key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % items.length
                  else if (event.key === "ArrowUp") next = index <= 0 ? items.length - 1 : index - 1
                  else if (event.key === "Home") next = 0
                  else if (event.key === "End") next = items.length - 1
                  else if (event.key === "Tab") close()
                  if (next !== undefined && items[next]) {
                    event.preventDefault()
                    items[next].focus()
                  }
                }}
              >
                <div role="group" aria-label={t("Repository")}>
                  <div className="glp-picker-group">{workspaceInventory ? t("Repositories in this folder") : t("Current repository")}</div>
                  {localRepositories.map(row)}
                  {environmentRepositories.length > 0 ? <div className="glp-picker-group">{t("Environment directories")}</div> : null}
                  {environmentRepositories.map(row)}
                  {repositories.isLoading ? <div className="glp-empty glp-repository-option" data-inline style={{ padding: 12, gap: 6 }}><Spinner />{t("Loading repositories…")}</div> : null}
                  {!repositories.isLoading && repositories.error ? <div className="glp-alert" data-tone="error"><span>{errorText(repositories.error)}</span><IconButton icon="refresh" label={t("Refresh")} onClick={() => void repositories.refetch()} /></div> : null}
                  {!repositories.isLoading && !repositories.error && !hasRepository ? <div className="glp-faint" style={{ padding: 10 }}>{t("No repositories found.")}</div> : null}
                </div>
              </div> : null}
            </div>,
            document.body,
          )
        : null}
    </>
  )
}
