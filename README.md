# dsh-gitlab-multi-repo（Git 多仓工作台）

面向 DeepSeek Harness 的 Git / GitHub / GitLab 侧边栏插件，可在当前 Git 仓库及已检出的 Git 子模块之间切换。插件按所选仓库的 remote 自动识别托管平台：GitHub 仓库显示 PR、Issues 与 Actions，GitLab 仓库显示 MR、议题与流水线。

> **非官方衍生版**：本项目基于 [caimc21069065-prog/dsh-gitlab-panel](https://github.com/caimc21069065-prog/dsh-gitlab-panel) 的 0.1.0 版本（commit `e3e41e4087d5ef9a831ec60025d74f0d23e5a00b`）修改而来。上游项目是 [neriousy/opencode-github-panel](https://github.com/neriousy/opencode-github-panel) 的 GitLab 改编版。原项目与本衍生项目均按 MIT License 发布，完整版权声明见 [LICENSE](LICENSE)。
>
> 包名为 `dsh-gitlab-multi-repo`，内部路由、工具前缀、命令与状态目录统一使用 `gitlab-multi-repo` / `gitlab_multi_repo_*`。

## 相对上游的主要改动

- **顶栏仓库选择器**：点击顶栏项目/仓库名称，选择本仓库或已检出的 Git 子模块。
  显式列出子模块相对路径；未检出或不可用条目标为禁用。
- **会话级仓库记忆**：每个会话记住自己上次在面板里选择的仓库，切换会话后自动恢复，
  同一目录下的多个会话可以各用各的仓库；未手动选过的会话仍从默认仓库开始。
  记忆存在浏览器本地、按最近使用最多保留 100 条，被记住的仓库失效时自动回落。
- **自动识别 GitHub / GitLab**：`github.com` 识别为 GitHub，其余远程按 GitLab 处理；页面文案、MR/PR、议题、流水线/Actions、搜索和常用写操作随仓库切换。自建 GitHub Enterprise 可通过 `githubHost` 配置。
- 如果当前会话目录本身不是 Git 仓库，仓库选择器会扫描该目录的直接子文件夹，列出其中的 Git 仓库供切换。只扫描一层，跳过隐藏目录和 `node_modules`。
- 所选仓库确定变更、历史、分支操作、GitLab 项目与 Agent 操作的本地上下文。
  **不改会话 cwd，不切换工作区，不执行 submodule init/update**；切换会话或会话目录后，
  各会话恢复自己上次选择的仓库，未选择过的回到默认仓库。
- 子模块操作在自己的检出目录执行 `git`，分支切换/提交不会操作父仓库。GitLab 数据读取
  所选子模块自己的 remote；父仓库的 GitLab 数据仍可在原版面板中查看。
- 使用独立后端路由 `/gitlab-multi-repo`、独立服务端状态与独立的 Agent 工具名 `gitlab_multi_repo_*`，可与原版 `dsh-gitlab-panel` 同时安装。
- 适配 DSH `0.3.0-rc.2`：修复仓库路径比较、仓库切换状态与下拉菜单交互。
- 分支栏提供独立的「拉取自…」入口，可搜索远程分支并直接 `git pull <remote> <branch>` 到当前分支；远程分支菜单也支持合并到当前分支或变基。
- 分支栏的「获取」按钮执行 `git fetch --all --prune`（当前仓库的全部 remote），操作期间按钮原地转圈。
- **设置里的账号管理（按主机）+ 缺凭据提示**：DSH 设置 → Git 多仓工作台（或面板菜单 → 设置）的
  「账号与 Token」按主机列出，可分别保存 / 移除每个 GitLab、GitHub 实例的 Token
  （`GITLAB_TOKEN_<HOST>` / `GITHUB_TOKEN_<HOST>`，github.com 用 `GITHUB_TOKEN`，另有
  `GITLAB_TOKEN` 全局兜底），显示当前生效来源（已保存掩码 / 环境变量 / glab、gh CLI 登录 / 全局兜底），
  也可手动添加主机。Token 存在 DSH 凭据存储，不写入插件配置，保存后立即生效，无需重启。
  GitLab 未配置 Token（`glab` 未登录、401、Token 无效）时，面板与创建 MR 弹窗会显示配置指引，
  不再出现裸的 `Unauthenticated.`；GitHub/GitLab 限流错误带等待时间与 Token 引导。
- 不注册与上游相同的快捷键默认值；可通过右侧边栏 `+` 指南、命令面板或斜杠命令打开。

---

## 安装

### 从本地源码（链接安装）

```bash
cd /path/to/dsh-gitlab-multi-repo
npm install
npm run build            # 生成 lib/index.js 与 lib/client.js
dsh plugin --profile <profile> add /path/to/dsh-gitlab-multi-repo
dsh --profile <profile> --dump-config   # 应出现 "# == dsh-gitlab-multi-repo" 层
dsh --profile <profile>
```

如果 profile 还没有 Web 应用层，先用官方 Web 模板创建：

```bash
dsh --profile demo --from-default-profile web --dump-config
dsh plugin --profile demo add /path/to/dsh-gitlab-multi-repo
dsh --profile demo --no-open
```

### 临时 overlay（不安装到 profile）

```yaml
# cordis.patch.yml
- insert:
    - id: gitlab-multi-repo
      name: 'dsh-gitlab-multi-repo'   # 或包的绝对路径
```

```bash
dsh web --patch /absolute/path/to/dsh-gitlab-multi-repo/cordis.patch.yml
```

### 安装要求

- DSH `0.3.0-rc.2`（`engines.dsh` 范围为 `>=0.3.0-rc.2 <0.4.0`）
- 构建需要 Node.js 22+
- `git` 在宿主机的 `PATH` 中
- GitLab：`glab` 已登录（推荐，见下文「多 GitLab 实例」）或 `GITLAB_TOKEN`。自托管 GitLab
  按仓库 remote 自动识别，`GITLAB_API_BASE`/`GITLAB_URL` 仅在 remote 无法解析时兜底。

---

## 配置

所有配置都可以通过环境变量或插件行 `config` 提供。Token 只留在宿主机，不会发到浏览器。

| 配置 | 环境变量 | 说明 |
|---|---|---|
| `host` | `GITLAB_HOST` | GitLab 主机名，例如 `gitlab.com`、`gitlab.example.com` |
| `apiBase` | `GITLAB_API_BASE` / `GITLAB_URL` | API 根地址，例如 `https://gitlab.example.com`；已含 `/api/v4` 也可 |
| `project` | `GITLAB_PROJECT` | 项目路径 `group/subgroup/project`；默认从 `origin` 等 remote 解析 |
| `token` | `GITLAB_TOKEN` / `GITLAB_PRIVATE_TOKEN` / `GLAB_TOKEN` | Personal Access Token（`api` scope） |
| `tokenEnv` | — | 存放 Token 的环境变量名 |
| `provider` | — | `auto`（默认）按 remote 自动识别；`github` / `gitlab` 可强制指定 |
| `githubHost` | `GITHUB_HOST` | 自建 GitHub Enterprise 主机名；`github.com` 无需配置 |
| `githubApiBase` | `GITHUB_API_URL` | GitHub API 根地址，例如 `https://api.github.com` 或 `https://github.example.com/api/v3` |
| `githubToken` | `GITHUB_TOKEN` / `GH_TOKEN` | GitHub Token；也支持 `gh auth token` 读取 `gh` 已登录的凭据 |
| `githubTokenEnv` | — | 存放 GitHub Token 的环境变量名 |
| `defaultBranch` | — | 当无法读取 `refs/remotes/<remote>/HEAD` 时的默认分支 |

GitLab Token 解析顺序（按 remote 的 host）：插件 config → `tokenEnv` → 主机专属凭据
`GITLAB_TOKEN_<HOST>`（DSH 凭据存储或环境变量）→ 该主机的 glab 登录 → 全局 `GITLAB_TOKEN`
（凭据存储或环境变量）→ `GITLAB_PRIVATE_TOKEN` → `GLAB_TOKEN` → `glab-cli/config.yml`（Windows 在
`%LOCALAPPDATA%\glab-cli\config.yml` 或 `%APPDATA%\glab-cli\config.yml`）。没有 Token 时会尝试调用
`glab api`（需要 glab 已登录）。

**多 GitLab 实例（gitlab.com、自建等）可同时使用，无需手动切换**：面板按每个仓库自己的
remote 自动确定 GitLab 实例和 API 地址，自建 GitLab 开箱即用，`host`/`apiBase` 仅在
remote 无法解析时兜底。凭据也按主机逐个解析，可以：

```bash
glab auth login --hostname gitlab.com
glab auth login --hostname gitlab.example.com   # 自建实例，换成你的地址
```

也可以在 **设置 → Git 多仓工作台 →「账号与 Token」** 里给每个主机单独保存一条 Token
（`GITLAB_TOKEN_GITLAB_HZLINKS_NET`、`GITLAB_TOKEN_GITLAB_COM`…）。

`GITLAB_TOKEN` 现在是**全局兜底**：某个主机既没有主机专属凭据、也没有 glab 登录时才会用到它，
所以不会再压过各实例自己的登录。多实例场景可以放心把它留空或设为通用 token。

GitHub Token 解析顺序（按 host）：插件 config → `tokenEnv` → 主机专属 `GITHUB_TOKEN_<HOST>`
（GHE 主机；`github.com` 直接用 `GITHUB_TOKEN`）→ `GITHUB_TOKEN` → `GH_TOKEN` → `gh auth token`。
公开 GitHub 仓库可以匿名只读；评论、评审、合并、重跑等写操作需要 Token。匿名请求受共享 IP 的
GitHub API 速率限制，遇到限流时请配置 Token。

**在设置里管理账号**：DSH 设置 → Git 多仓工作台（或面板菜单 → 设置）的「账号与 Token」按主机列出
GitHub（github.com、GHE 主机）与 GitLab（gitlab.com、自建实例…）。每行显示当前生效来源
（已保存的掩码值 / 环境变量 / glab、gh CLI 登录 / 全局兜底），点「设置 Token / 更换 Token」才展开
输入框（框下方有「去创建 Token」，会打开该实例的创建页面并预填权限：GitLab `api`；GitHub
`repo`、`read:org`），保存后自动收起；已保存的 Token 可单独移除。每行还有「删除主机」：把该主机
从列表移除（同时删掉它已保存的 Token）；自动发现的主机（remote / glab 登录）会被记住隐藏，
重新「添加主机」即可恢复。列表按 Connectors 页的样式排布：主机 / 类型 / 授权方式 / 状态 / 操作。
「添加 GitLab 主机 / 添加 GitHub 主机」可提前给还没遇到过的实例保存 Token。已记住的主机列表存在浏览器 localStorage。
全局兜底 `GITLAB_TOKEN` 折叠在 GitLab 分组底部的「高级」里，默认收起。Token 存进 DSH 凭据存储
（`.credentials.yaml` 的 `GITLAB_TOKEN_<HOST>` /
`GITHUB_TOKEN_<HOST>` 等 refs；全局兜底 `GITLAB_TOKEN` 单独一行），不写入插件配置；保存后立即生效
（会清掉 provider 缓存的 token），无需重启。GitLab Token 需 `api` 权限；CLI 登录
（`gh auth login` / `glab auth login`）照常可用。

自动识别的优先级是当前检出的 remote（`origin` 优先）：`github.com` 或配置的 `githubHost` 走 GitHub
provider，其他 remote 走 GitLab provider。两个 provider 的请求、缓存和 Token 相互独立，不会把 GitHub
请求发到 GitLab API（或反过来）。

```yaml
# cordis.patch.yml 示例
- id: gitlab-multi-repo
  name: dsh-gitlab-multi-repo
  config:
    host: gitlab.example.com
    apiBase: https://gitlab.example.com
    defaultBranch: main
```

```yaml
# GitHub Enterprise 示例
- id: gitlab-multi-repo
  name: dsh-gitlab-multi-repo
  config:
    githubHost: github.example.com
    githubApiBase: https://github.example.com/api/v3
    githubTokenEnv: GITHUB_TOKEN
```

---

## 使用

打开方式：

- 右侧边栏 `+` → 指南页中的 **Git 多仓工作台**；
- 会话标题栏的分支 chip（这是本插件自己的标签入口）；
- 命令面板的 `gitlab-multi-repo`，或输入框的 `/gitlab-multi-repo` 斜杠命令；
- 原版插件的快捷键 `⌘⇧G`/`Ctrl+Shift+G` 保持归原版使用，本插件不覆盖它。

### 顶栏与仓库

顶栏显示项目、四个页签（变更、历史、MRs、议题），右侧依次为活动、收件箱和更多菜单。
分支栏的「获取」执行 `git fetch --all --prune`；更多菜单含刷新、流水线、收件箱、Agent 活动、
在 GitLab 打开、新建议题、常用回复、会话头 chip 开关和设置。

点击顶栏的仓库名称，可在父仓库和已检出的子模块间切换（未检出或无法访问的条目会标为不可用）。
分支、变更、历史及对应的 Git 操作作用于所选仓库，GitLab 数据使用该仓库自己的远程配置；
仅切换面板目标，不改变会话目录或切换整个会话的工作区。每个会话记住自己上次选择的仓库：
切回该会话即恢复，无需重选；未手动选过的会话仍从默认仓库开始。
当会话目录不是 Git 仓库时，同一选择器会列出该目录下直接包含 `.git` 的子文件夹；选择其中一个后即可查看该仓库的变更、历史和分支，并可随时切回其他子文件夹中的仓库。

对于 GitHub 仓库，面板自动切换为 GitHub 术语与端点：PR（`#N`）、Issues、Actions 工作流运行（列表、作业、日志、重跑、取消）、PR 详情、文件 diff、评审线程、评论、评审、标签/负责人、合并、收件箱（GitHub Notifications）以及对应的 Agent 只读/写操作。GitHub 远端不可用或未配置凭据时仍可使用本地 Git 功能（变更、历史、分支、提交、拉取、推送）。

GitHub 与 GitLab 的模型并不完全一一对应：GitHub 的审批、必须检查、分支保护与合并队列由 GitHub 自身策略决定；GitHub 不能单独取消一个 Actions 作业，只能取消整个工作流运行；切换 PR 草稿状态、解析/取消解析评审线程需要 Token（GitHub GraphQL API）；跨仓库的 GitHub Notifications 只展示当前仓库的条目。没有 GitHub 等价能力或权限时，面板显示 GitHub 返回的错误或隐藏对应按钮。

### 分支栏

- 分支选择器：搜索、最近分支、有 MR 的分支、本地/远程分支，带 ahead/behind、MR、最后一次提交；
  可检出、合并到当前、变基、推送、删除、打开工作树会话。
- 「拉取自…」按钮：搜索远程分支并直接拉取到当前分支；远程分支行的菜单也支持拉取、合并到当前分支、变基到此分支。
- 拉取 ↓（当前分支 upstream）/ 推送 ↑ / 发布 / 获取；更多菜单含新建分支、新建标签、创建 MR、强制推送
  （`--force-with-lease`）、stash/pop、清理分支。
- 合并、rebase、`git am`、cherry-pick、revert 进行中时显示 Continue / Abort。
- 当前分支 MR strip：状态、流水线、评审、下一步；没有 MR 时显示 ahead 数和“创建合并请求”。
  下一步按当前状态给出：未推送 → Push；草稿 → 标记为就绪；可合并 → 合并；已合并 → 收尾
  （切回默认分支、拉取、删除已合并分支；若本会话在关联工作树中，则移除该工作树再删分支，
  并清除“开始工作”记下的议题关联）。
  分支若关联议题（`123-...`、`fix/123` 或“开始工作”记录），显示议题链接与标题；合并把它关闭后
  显示“已由本次合并关闭”。

### 变更

- 冲突 / 已暂存 / 未暂存 / 未跟踪文件，按文件展开内联 diff；逐个或全部 stage/unstage/discard。
- 提交框：Commit、Commit all、Commit & push、Amend（`⌘⏎`）；修补已推送提交前确认。
- 未推送提交列表：Push、撤销上次提交（不会重写已发布历史）。
- 支持 stash 数量与 pop。

### 历史

- 提交图（泳道、合并曲线、分支/远程/标签徽章），范围：当前分支 / 本地分支 / 全部。
- 点击提交查看正文、文件列表与 diff；操作：检出、从此处新建分支、cherry-pick、revert、
  打标签、复制哈希、在 GitLab 打开。

### 标签

- 顶栏「更多」或分支栏「更多」→「新建标签…」，也可在「历史」中展开提交后点击「在此提交打标签…」。
- 填写标签名和目标提交（默认 HEAD），说明留空则创建轻量标签，填写说明则创建 annotated tag。
- 可勾选同时推送到当前仓库的远端；这是本地 Git 操作，GitHub 和 GitLab 仓库都通用。

### MRs / 议题

- 预设搜索：分配给我、待我评审、我创建的、全部未打开、草稿、最近合并（议题：未分配、最近关闭）。
- 搜索语法支持 `is:open/closed/merged`、`label:`、`author:@me`、`assignee:@me`、
  `reviewer:@me`、`milestone:`、`no:assignee`、`sort:created-desc` 等；输入 `/` 显示限定符、
  标签/成员/里程碑自动补全；筛选与排序菜单、可移除的条件 chips、已保存搜索。
- 每页 30 条、滚动加载；舒适/紧凑行；已读状态标记。（列表未做虚拟化，翻很多页后 DOM 会持续增长。）
- 键盘：`↑↓`/`j k` 移动、`Enter` 打开、`/` 搜索、`x` 选择、`⌘A` 全选、`Esc` 清空。
- 多选批量：关闭（原因 + 可选评论）、Label、Assign、Comment、Reopen、询问 Agent、
  Agent 分诊；批量写入走 Agent 队列，速率受限、显示进度、可撤销。
- 行菜单：打开、引用到对话、询问 Agent、复制链接/引用、在 GitLab 打开、关闭/重开、
  开始工作、检出、Agent 预评审。

### 议题 / MR 详情

- 独立侧栏标签（刷新后仍能恢复目标），状态、标签、负责人、里程碑、描述、评论与评论框。
- 关闭/重开、编辑（标题、正文、标签、负责人、评审人、里程碑、草稿）、复制链接、在 GitLab 打开、
  引用到对话。评论框支持 `⌘⏎` 发布。
- 未合并的 MR 在评论框旁提供“提交评审”菜单：批准 / 请求修改 / 仅评论。GitLab 不会记录 MR 作者
  本人的结论，此时两个结论项被禁用并给出说明。
- MR 额外有：
  - **文件**：变更列表、全部折叠、Viewed、内联 diff、行号点击创建评审评论。
  - **检查**：失败作业优先，作业日志（ANSI 清理）、重试/取消流水线与作业、跳转 GitLab。
  - 评审线程：内联代码片段、回复、解决/取消解决。
  - 评审草稿：Agent 或用户创建，可编辑/删除评论、修改摘要与结论，提交或丢弃；
    head 有新提交时会提示，可强制提交并把失效行评论并入摘要。
  - 合并对话框：Squash、删除源分支。
  - 签出 MR、Agent 预评审、开始工作。

### CI 流水线

- 按当前分支或全部列出流水线；点击打开独立流水线标签，按阶段显示作业、失败优先、
  日志与重试/取消。

### 收件箱

- GitLab Todos，按项目分组；点击条目打开对应议题/MR 并标记 todo 完成；全部标为已读。
- 另外聚合“待我评审”“分配给我”“我创建的”。

### Agent 活动

- 按会话展示提议/已批准/运行中/完成/失败/跳过/撤销的操作，按批次分组。
- 批准、编辑、跳过、取回、撤销、重试、自动执行；支持键盘 `j/k y n e u o a`。
- Triage 会话显示进度条、已审核/已批准/已跳过/等待中。
- 用户自己的批量操作与 Agent 在 shell 中执行的 `glab issue|mr ...` 写入也会记录在这里。

### Agent 工具

宿主侧注册以下工具（无需手工启用）：

| 工具 | 作用 |
|---|---|
| `gitlab_multi_repo_search` | 搜索议题与 MR，返回紧凑列表与总数 |
| `gitlab_multi_repo_view` | 读取单个议题/MR，含最新评论与流水线 |
| `gitlab_multi_repo_comment` | 提议评论（可批量） |
| `gitlab_multi_repo_close` | 提议关闭（completed / not_planned / duplicate） |
| `gitlab_multi_repo_reopen` | 提议重新打开 |
| `gitlab_multi_repo_label` | 提议增删标签 |
| `gitlab_multi_repo_assign` | 提议分配/取消分配 |
| `gitlab_multi_repo_actions` | 查看本会话操作；`wait: true` 等待用户决定 |
| `gitlab_multi_repo_diff` | 读取 MR diff，带 LEFT/RIGHT 行号与可评论范围 |
| `gitlab_multi_repo_review` | 起草评审（摘要、结论、内联评论），不直接发布 |

写入默认进入**按会话的审批队列**，用户在面板中批准、编辑或跳过；可在活动页开启
**自动执行**。批准后逐条执行（约 1 秒一条，遇 429 退避重试），并记录撤销信息。

> GitLab 的议题用 `#N`、合并请求用 `!N`，编号空间独立。写工具接受 `kind: "issue" | "mr"`，
> 批量操作与 triage 提示词会自动带上它，避免同号误操作。

### 开始工作 / Triage / 预评审

- **开始工作**：为议题创建分支（默认 `123-slug`，从最新默认分支或当前 HEAD），
  选择“新工作树”或“当前检出”；然后在新会话中带上议题上下文启动 Agent。
- **Triage with agent**：输入规则、选择常用回复与批大小；新会话按批处理，Agent 只提议，
  用户在活动页按批批准/跳过，Agent 会读到用户的修改与跳过偏好。
- **预评审**：为 MR 启动会话，Agent 用 `gitlab_multi_repo_diff` 读 diff、`gitlab_multi_repo_review`
  写草稿；用户在文件页编辑并提交。

### 会话中的引用

- 会话里的 `#123`、`!123`、`group/project#123`、`group/project!123` 会显示可点击下划线，
  悬停显示状态卡，点击在侧栏打开；`⌘`/`Ctrl` 点击保持原链接行为。
- GitLab URL（issue/MR/commit/pipeline）点击也会转到面板内标签。
- 会话头 chip 显示分支、未提交标记和 MR；输入框下方的 “GitLab · N” pill 显示审批数量，
  点击打开 Agent 活动。

### 设置

- 面板菜单 → 设置：账号与 Token 管理（保存/移除 GitHub、GitLab Token，显示来源与掩码）、连接状态、会话头 chip、紧凑行、折叠长内容、语言（自动/EN/中文）。
- DSH 设置页的 Git 多仓工作台卡片同样有「账号与 Token」管理，还可直接打开面板。

---

## 开发

```bash
npm install
npm run dev        # esbuild watch：lib/index.js + lib/client.js
npm run typecheck
npm test           # 共享解析、diff、引用、搜索、图布局、清理逻辑
npm run mock       # 本地 GitLab API mock（127.0.0.1:4199）
```

用 mock 做端到端开发：

```bash
node scripts/mock-gitlab.mjs
# 让一个 git 仓库的 origin 指向 https://gitlab.example.com/test/project.git
GITLAB_API_BASE=http://127.0.0.1:4199 GITLAB_PROJECT=test/project GITLAB_TOKEN=mock \
  dsh --profile <profile>
```

客户端 bundle 由 esbuild 生成 `lib/client.js`，遵循 DSH 的 CJS 工厂包装：

```js
window.__ModuleLoader__.load({ id: "dsh-gitlab-multi-repo", factory: (require) => { ... } })
```

React 与 `react-dom/client` 来自 DSH 模块表（external），`@tanstack/react-query`
与业务代码打进 bundle；样式以 `<style data-plugin="dsh-gitlab-multi-repo">` 注入，
不依赖构建期 CSS 处理。插件卸载时路由、监听、样式、事件流与工具都会清理。

### 结构

```
src/shared/   类型、Git 解析、diff、引用、图布局、清理候选、搜索语法
src/host/     宿主插件：git 进程、GitHub/GitLab provider、路由分发、SSE/HTTP 路由、存储、Agent 队列与工具
src/client/   浏览器插件：侧栏标签、面板、搜索、详情、CI、收件箱、活动、评审、样式
scripts/      构建与 GitLab mock
tests/        共享逻辑单测
```

宿主 API：`POST /gitlab-multi-repo/api`（JSON `{method, params}`）与
`GET /gitlab-multi-repo/events`（SSE）。路由注册在 DSH `webServer`，由 WebServer 的
认证准入保护。队列、关闭原因、评审草稿持久化在 `$DSH_HOME/gitlab-multi-repo/state.json`。

---

## 与 GitHub 原项目的映射

| opencode-github-panel | 本插件 |
|---|---|
| GitHub PR | GitLab Merge Request (`!N`) |
| Issue | GitLab Issue (`#N`) |
| `gh` CLI | GitLab REST v4 + `glab` 配置/CLI 兜底 |
| GitHub Actions | GitLab Pipelines / Jobs |
| review decision | GitLab approvals |
| notifications | GitLab Todos |
| `gh` shell 记录 | `glab` shell 记录 |
| GitHub search 语法 | 兼容子集，映射到 GitLab 列表参数 |
| OpenCode 主进程/服务端 RPC | DSH 宿主 HTTP + SSE |
| Solid 面板 | React 侧栏标签 |
| GitHub 提及 | `#` / `!` 引用 + GitLab 链接 |

GitLab 没有关闭原因、review decision 的完全等价字段：关闭原因会保存在本地状态中，
duplicate 会以评论链接到保留的议题；approvals 用批准/取消批准与评论表达“请求修改”。

## 已知限制

- 同一时间面板面向一个项目的检出；同一 GitHub 主机或 GitLab 主机的其他项目可从收件箱打开，
  跨主机项目需切到对应仓库或完成对应 provider 配置后再打开。
- GitLab 的 issue/MR 编号独立，Agent 工具需要时可传 `kind`；未传时先查 MR 再查 issue。
- GitHub 的 PR/Issue 共用编号空间，`kind` 未传时先查 PR 再查 Issue。GitHub 的 `cancelRun`
  取消整个工作流运行；单个 job 只能重跑，不能单独取消。GitHub Actions 日志接口返回 ZIP，
  插件在宿主机解压后显示。
- GitHub 草稿状态切换、评审线程的已解决状态与解析操作使用 GraphQL，需要 Token；没有 Token 时
  公开仓库仍可浏览 PR、评论、diff 和 Actions，但相关写入会提示登录。
- GitHub Enterprise 需要设置 `githubHost`（以及必要时的 `githubApiBase`）；`github.com` 和常规
  GitLab 自建实例按 remote 主机自动识别。强制 `provider` 会覆盖自动判断。
- 客户端界面文案/引用符号以当前活动面板所选仓库的 provider 为准；同时保留多个不同平台的主面板/详情标签时，
  文案可能跟随最近切换的仓库。API 请求仍按各自仓库的 remote provider 路由，不会把 GitHub 请求发到 GitLab。
- 收件箱（GitHub Notifications / GitLab Todos）当前以最近一次记住的仓库为准；同时在多个会话中操作不同平台时，
  建议先切到目标仓库再标记已读，避免把通知标记操作发到另一平台。
- 会话头 chip 与输入框 pill 依赖 DSH 的会话已进入对话界面（空白会话的 Hero 页不渲染这些 slot）。

## 致谢

- 功能设计与行为参考 [neriousy/opencode-github-panel](https://github.com/neriousy/opencode-github-panel)（MIT）。
- 插件框架与 Web Client：[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)。
