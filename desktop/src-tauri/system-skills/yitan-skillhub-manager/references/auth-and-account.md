# 账号与鉴权

Desktop 随包 CLI 与 APP 共用当前账号；Standalone 沿用同一渠道会话并独立完成登录。先读取 status 的 distribution/capabilities/desktopAvailable 与 server show，不能按操作系统或 DISPLAY 猜模式。已登录时不要重复登录；未登录时由人在自己的可信终端运行 `skillhub auth login`。不向 Agent 提供密码、Token、授权 URL 或确认代码。

方案 D 的两条路径不同：切服务器进入目标空间游客；`skillhub auth accounts` 列出本空间记住账号，`skillhub auth switch <account-id>` 用目标账号自己的凭据复验实例与 `/me`，成功才提交身份与部署切换，失败保留原会话。不能借当前账号身份查询目标账号。

官方默认本机 PKCE 浏览器登录；SSH 人类终端用 `skillhub auth login --no-browser`，按提示建立两侧回环转发。`skillhub auth login --device` 需门户 public CLI client 与 Server 白名单已启用，代码与可信验证地址只显示在人类终端。自部署支持 `--email <email>`、无回显密码，受控管道需显式 `--password-stdin`；绝不使用明文密码参数。`--ephemeral`（或 `SKILLHUB_AUTH_EPHEMERAL=1`）只在登录进程中验证且不持久化，退出后不供后续命令复用。

`skillhub auth logout` 只退出本机、清当前可复用凭据并恢复游客；`--all-devices` 才请求远端全设备吊销，失败不得声称成功。`skillhub auth import-guest --preflight` 列候选；用户明确选择后才 `--apply`，可用 `--skill-id <id>`、`--no-agent-enablement`、`--merge-keys` 改默认选项；`--keep` 保留游客资产。登录不表示同意导入。

登录不自动认领游客内容。访客导入弹窗的候选 Skills 与 Agent 启用状态默认勾选，钥匙默认不合并；用户可改变选择，原件保留恢复副本，钥匙不覆盖目标同名值、不继承游客自动授权。同身份续期不摘挂投影；离线保留原会话。账号的源、投影与设备意图物理隔离，系统 Manager 跨账号保留。

`skillhub server show [--json]` 只读当前空间（不做在线验证），JSON 信封的 `data` 包含 profile、origin、spaceId、generation、signedIn、pending 和 serverValidated。`skillhub server use <url|official|local>` 仅在 APP 未运行时可用；成功返回 `data.profile/origin/spaceId`；APP 持锁时返回 `CONFLICT`、退出码 4，并在 `nextActions` 提示「请在 APP 设置页切换」。切换会保留原数据，但目标为游客，再由人类终端登录；CLI 不做实例初始化，也不迁移数据。两个实例即使用户 UUID 相同也不共用账号数据。

规范命令语法是 `skillhub auth status [--refresh] [--json]`；方括号表示 `--refresh` 与 `--json` 可选，不要把方括号原样传给 Shell。

## 三种空间与仅本机空间

先读取当前空间的 `profile`，不要从登录状态猜空间：

```sh
skillhub server show --json
```

`profile` 为 `local`（仅本机）、`official`（一探官方）或 `selfhost`（自部署）。`local` 不连接业务服务器。本地 Skill 的查询、导入、Agent 投影、版本、`env status` 和 `run` 可用；运行仍须满足该 Skill 的钥匙与授权要求。

`profile` 为 `local` 时，`skill analyze`、`team` 全部子命令、`sync`（包括 `--retry`、`status`）和 `feedback submit` 返回 `SPACE_UNSUPPORTED`、退出码 2，不发起网络请求；反馈在 preflight 阶段就拒绝。按下方标准说法解释，不要当作故障上报或重试。`auth status --refresh` 仍成功返回 guest，`data.profile` 为 `local`、`data.serverValidated` 为 `false`，不做在线验证。

Marketplace 安装走官方目录的免登录链路，不要求当前空间账号；仍需联网并按预检/apply 流程执行。不能把它解释成账号同步。

标准说法：

> 当前是仅本机空间，团队与账号同步需先运行 skillhub server use official 或指定自部署地址，再由人在可信终端登录。Desktop 模式也可在设置 → 服务与账号中连接。

连接服务器与登录账号是两步，切换空间不迁移数据。

## 查询当前账号

快速查看本机会话状态：

```sh
skillhub auth status --json
```

当回答“我登录的是谁”或执行任何账号型操作时，必须向 Server 验证：

```sh
skillhub auth status --refresh --json
```

读取 `account.state`、`account.verified` 和 `data.serverValidated` 判断验证状态。只使用响应中的公开账号字段，例如 `id`、`email`、`displayName`、`avatarUrl` 和 `marketplaceRole`。本地存在会话但未经 Server 验证，只能描述为未验证；不能断言在线登录有效。

## 状态处理

- `guest`：提示用户在可信终端运行 `skillhub auth login` 或在 APP 登录，然后重新查询；其他账号型命令可返回 `AUTH_REQUIRED`。
- `unverified`：若任务需要账号，使用 `--refresh`；不要把它当作已验证。
- `sync_pending` / `AUTH_SYNC_PENDING`：APP 正在切换或同步账号；等待 APP 完成后重新查询，不能使用旧会话。
- `offline` / `OFFLINE`：保留当前会话，仅暂停网络任务；不得声称用户已退出。
- `expired` / `AUTH_EXPIRED`：提示用户在可信终端运行 `skillhub auth login` 或回到 APP 重新登录。
- `invalid`：结合 `AUTH_IDENTITY_MISMATCH` 或 `AUTH_SESSION_UNSAFE` 报告原因，保留原数据，由人修复权限或通过 CLI 重新登录；不读私有凭据。
- `unknown`：不要猜测账号；报告安全错误，用 auth status、server show、doctor 查询，Standalone 不要求 APP。
- `ACCOUNT_CHANGED`：丢弃本次结果，重新查询账号并让用户确认是否继续。

账号型命令期间发生切号时，旧账号结果不能写入本地、不能归入新账号，也不能作为成功结果展示。

官方商店是独立身份：`skillhub catalog login [--device | --no-browser] [--json]`、`skillhub catalog status [--json]`、`skillhub catalog logout [--json]`。仅使用官方门户交换得到的受限 Catalog 会话；不复制当前实例 token。普通本机退出与服务器切换保留商店身份，用户要退出商店时另行 catalog logout。
