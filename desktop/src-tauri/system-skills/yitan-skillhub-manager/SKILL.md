---
name: yitan-skillhub-manager
description: 使用 SkillHub 桌面随包或 Standalone 独立 CLI 管理账号、本地与团队 Skill、官方商店投稿、Agent 投影、版本、同步、钥匙授权和安全运行。用户要求查询、安装、导入、修改、恢复、分享、发布、更新或排查 SkillHub 管理的 Skill 时使用。
---

# SkillHub Manager

本 Skill 正式支持双模式：Desktop 随包模式与 Standalone 独立 CLI 模式，共用同一渠道工作区。**开始先运行 `skillhub status --json` 与 `skillhub server show --json`**；严格按 `distribution`、`capabilities`、`desktopAvailable` 和 `managerInstallation` 分流，禁止靠操作系统、DISPLAY、窗口或进程名猜测。`capabilities` 是本机可执行命令能力，服务端是否支持仍由具体命令在线核验。

`distribution: standalone` 时走纯 CLI：登录前先 `skillhub manager install --preflight`，按用户选择 `--agent <key> --apply`；`manager repair --preflight` / `--apply` 修复已有安装。不选 Agent 时只安装系统源和独立运行入口。官方安装器拥有的公共入口原样保留；未知同名文件返回冲突。不要要求打开未安装的 APP。`distribution: bundled` 且 `desktopAvailable: true` 时，可以按对应 reference 使用桌面入口。能力缺失时说明需要升级当前分发的 CLI，不能猜测命令。两种模式安装与修复都先展示范围，按用户授权执行；它们不使用 planDigest。

登录、商店身份与钥匙操作交给人在自己的可信终端完成，不在 Agent 对话提供密码、Token、确认代码或明文钥匙。严禁 Agent 接触明文钥匙或代签授权；不能创建 pseudo-TTY 冒充人类同意。

方案 D 将每个空间、实例和账号的 Skill 源与投影放入物理隔离工作区；游客工作区独立，登录不自动认领。切号会安全摘挂账号投影，系统 Manager 跨账号保留。不要根据同名 Skill 或相同用户 UUID 推断跨实例所有权。

只调用当前用户命令搜索路径中的入口：

```sh
skillhub
```

不要拼接私有可执行路径，不读取 SkillHub 私有存储，不直接调用 Server，不接收或输出 Token。若找不到 `skillhub`，按 [references/support-troubleshooting.md](references/support-troubleshooting.md) 排查；不要实现下载安装或 bootstrap 流程。

两类入口分工：**管理命令**（查询、导入、安装、分享、`env status` 等）一律使用上面公开 PATH 中的 `skillhub`。**运行用户授权的 Skill 程序**时，原样使用 Agent 投影中自动生成的 `yitan-skillhub-runtime` 运行入口及 v5 来源绑定参数（见 [references/credentials-runtime.md](references/credentials-runtime.md)）。这是唯一的受控例外：启动行由 SkillHub 写入并维护，不是自行猜测或拼接的私有路径。没有启动行时先 `manager repair --preflight`、`agent reconcile --dry-run`，按诊断处理；Standalone 不回跳 APP。

## 开始任务

1. 根据用户意图只读取下方相关 reference。
2. 运行 `skillhub --help` 或对应命令族的 `--help`，确认本机版本实际开放的命令和参数；不得猜测未列出的接口。`skill`、`marketplace`、`team`、`env`、`app`、`update`、`sync`、`feedback`、`server`、`auth`、`agent`、`keys`、`status`、`doctor` 和 `run` 均提供对应 `--help`。
3. 需要当前账号或任何团队、分析、分享能力时，先用 `skillhub server show --json` 确认空间；`local` 按账号 reference 处理，服务器空间再运行：

   ```sh
   skillhub auth status --refresh --json
   ```

4. 控制面命令默认输出 JSON 信封，`--json` 可省略；显式传入仍兼容。`--help` 保持纯文本。以 CLI JSON 的 `ok`、`data`、`warnings`、`nextActions` 和稳定错误码为准，不根据本地路径、旧结果或自然语言错误猜测状态。

若本机未开放所需命令，先报告能力缺口；只有 Desktop 模式且 APP 可用时才提供对应界面路径。Standalone 提示升级或保留任务，不要求 APP；不要用 Shell、私有路径或直接 HTTP 绕过。下文各 reference 的 APP 页面说明仅适用于 Desktop 模式。

## 当前公开范围

- 空间与服务器：`skillhub server show [--json]` 只读；`skillhub server use <url|official|local>` 仅 APP 未运行时可用，随后由人在终端运行 `skillhub auth login`。
- 只读：组件状态、诊断、账号验证、Agent 列表、本地 Skill 列表/详情/发现/历史/diff、钥匙（环境变量）缺失状态、Marketplace 和团队浏览与更新列表、团队分享状态、APP 更新检查和反馈状态。
- 本地写入：导入、投影安装/启用/停用/卸载、快照、恢复指定历史版本、移入回收站、从回收站恢复、安全编辑会话，以及用 `skillhub env request` 登记运行时发现缺少的钥匙名（只写变量名，不写值）。
- 钥匙首填：由人在自己可控终端运行 `skillhub env set` 无回显输入，Agent 只提供不含值的命令和解释脱敏回执，不经手明文，不代替使用同意。
- 账号型操作：分析本人 Skill、团队分享/取消分享会写入 Server；Marketplace/团队安装获取并校验当前固定版本包，然后写入本地。
- 账号同步：`skill cloud-list` 查询云库、`skill pull` 拉取账号条目，`sync` / `sync --retry` 按需同步，可能上传更改、下载内容或处理账号删除。Standalone 没有后台 APP 调度，获授权后主动同步并读回；仅当用户询问云端状态或其他设备看不到时，使用 `sync status` 排查。设备默认投影用 `agent policy`，交回独立目录用 `skill unmanage`。
- APP 动作：打开或聚焦已安装的 SkillHub。
- 反馈：CLI 可经确认提交文字、联系方式和列明的脱敏诊断；图片附件仍必须回到 APP。
- 团队动作：`skill publish` 冻结并发布作者正式版本，`team share` / `team unshare` 管理共享，`team push` 显式推进指定团队；分别预检、确认、执行和读回，不互相替代。
- 商店投稿：独立 `catalog login/status/logout`，`marketplace submit/withdraw/unpublish` 预检、确认、执行与状态查询。自部署投稿仅发送经确认的正式版本包和 Catalog 身份，私服 token 绝不发送给官方目录。
- 本版仍未开放 CLI：下载/安装 APP 更新、反馈图片、指定非当前 Marketplace/团队历史包。已有钥匙值更新用 env set --key-id，来源选择与授权均由人类 TTY 确认，见钥匙 reference。

## 修改规则

- 查询、搜索、状态和诊断可以直接执行。
- 导入、投影安装/启停/卸载、删除、回收站恢复、历史版本恢复、Marketplace/团队安装、分析、团队分享/取消分享和反馈提交必须先获取 CLI 预检结果，向用户说明真实目标、影响范围、冲突与可恢复性。
- 除下述低风险操作外，取得用户对该计划的明确确认后，才可把 CLI 返回的 `planDigest` 原样交给对应 apply；`PLAN_STALE` 时重新预检，不能自动放宽范围。只有预检明确列出冲突且用户选择替换时才可使用 `--replace-conflicts`。
- 低风险操作：单个 Agent 的 `skill enable` / `skill disable`、`env request`。用户已明确要求启用或停用时，预检 `ok: true`、可执行且无冲突、无 warnings，可直接用返回的 `planDigest` 执行 apply，再查询复核；有冲突、warnings、多个 Agent 或任何不确定时，回到上述确认流程。
- `env request` 没有 preflight / apply / planDigest；只登记变量名、幂等。用户已明确要求时可直接执行，再用 `env status` 复核。首填值、来源选择与使用同意由人在自己可控终端通过 `env set/sources/select/consent/grant/revoke` 完成；Desktop 也可使用 APP。
- 上传、发布或分享前按 [钥匙指引](references/credentials-runtime.md) 核对当前需求；只询问变量名和用途，不主动索取值。用户确认后才用 `env declare` 补声明；需要个人副本时，引导用户在 APP 该 Skill 的钥匙页点击「另存为我的 Skill 并补充」并确认，不能替用户决定。
- `snapshot` 是追加式本地版本记录，仅在用户明确要求保存当前版本时执行；它没有 apply 或 `planDigest`。
- 命令结果不确定时停止并查询状态；不要自动重复外部写入。
- 手动同步没有 preflight / apply / planDigest；先说明当前账号及上传、下载、删除同步的影响，在用户已授权此范围后执行。只读状态查询不代表 Server 实时确认，重试前先检查同步报告。
- 不显示、转述或推断钥匙值、团队钥匙、Token 和私有会话内容。禁止让用户向对话或命令行参数粘贴明文钥匙值；详见钥匙指引。`keys` 恢复工具仅由人类维护，不由 Agent 代执行。

## 按任务读取

- 空间与服务器（仅本机 / 一探官方 / 自部署）：读 [references/auth-and-account.md](references/auth-and-account.md)。
- 登录继承、当前账号、过期或切号：读 [references/auth-and-account.md](references/auth-and-account.md)。
- APP/CLI/Manager 版本和更新检查：读 [references/status-and-updates.md](references/status-and-updates.md)。
- 打开或聚焦 APP：读 [references/app-control.md](references/app-control.md)。
- 本地发现、导入、投影安装、删除与回收站：读 [references/local-skills.md](references/local-skills.md)。
- 用户询问云端状态或其他设备看不到时，读 [references/local-skills.md](references/local-skills.md) 和 [references/support-troubleshooting.md](references/support-troubleshooting.md) 排查同步。
- 同名、来源或版本冲突：同时读 [references/installation-conflicts.md](references/installation-conflicts.md)。
- 修改、diff、快照和历史恢复：读 [references/editing-and-versions.md](references/editing-and-versions.md)。
- Marketplace 搜索、安装与更新：读 [references/marketplace.md](references/marketplace.md)。
- 团队查询、安装、更新、分享与取消分享：读 [references/team-skills.md](references/team-skills.md)。
- 分析 Skill 或处理旧 Profile：读 [references/analysis.md](references/analysis.md)。
- 钥匙状态、团队授权、安全运行，或程序因缺少某把钥匙（环境变量）失败：读 [references/credentials-runtime.md](references/credentials-runtime.md)。
- CLI 或 Agent 投影故障（检测不到、投影缺失或占用、安装后不可用、运行环境异常）：同时读 [references/support-troubleshooting.md](references/support-troubleshooting.md)、[references/local-skills.md](references/local-skills.md) 和 [references/credentials-runtime.md](references/credentials-runtime.md)。
- 健康检查、故障诊断或提交反馈：读 [references/support-troubleshooting.md](references/support-troubleshooting.md)。
- 解释 JSON、错误码或安全边界：读 [references/cli-contract-security.md](references/cli-contract-security.md)。

本 Skill 是只读系统组件。不要修改、Fork、分享、停用或删除它。
