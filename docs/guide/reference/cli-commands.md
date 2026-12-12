---
title: CLI 命令参考
description: 当前 skillhub 命令的参数、预检执行方式与退出码。
sidebar: { order: 4 }
---

来源：桌面 `desktop/src-tauri/src/main.rs` 与独立二进制共用 `desktop/src-tauri/crates/skillhub-core/src/lib.rs` 的帮助分派、`cli_*.rs` 的 usage 与解析器；同步和运行分别见 `library_sync/mod.rs`、`runtime_env.rs`。尖括号是待替换参数，方括号是可选项，不要原样执行。

控制面命令默认向 stdout 输出同一 JSON 信封，省略 `--json` 与显式传入的结果相同。`--help` 与 `--version` 保持纯文本；用法错误的 `nextActions` 给出对应的帮助命令。

## 状态和空间

```text
skillhub --help
skillhub --version
skillhub status [--json]
skillhub doctor [--json]
skillhub auth status [--refresh] [--json]
skillhub agent list [--json]
skillhub agent reconcile [--dry-run] [--json]
skillhub agent policy show [--json]
skillhub agent policy set --mode library-only|default-agents [--agent <key> ...] [--json]
skillhub app open [--json]
skillhub update check [--json]
skillhub server show [--json]
skillhub server use <url|official|local> [--json]
```

`server show` 的档案字段位于 `data`；`server use` 成功返回 `data.profile/origin/spaceId`，APP 运行时返回 `CONFLICT` 和退出码 4，操作提示位于 `nextActions`。

`server show` 只读本机活动档案，不做在线验证。`server use` 仅在 APP 未运行时切换为目标游客，不登录或迁移；随后运行 `auth login`。`update check` 只检查，安装更新由 APP 确认。

CLI 支持 Desktop 随包与 Standalone 独立模式，两者共用渠道工作区。Linux 签名安装流程见[安装说明](../getting-started/linux-cli-install.md)。`status` 保持 schema v1，增加 `distribution`（standalone / bundled）、`capabilities`（本机可执行能力）、`desktopAvailable` 和 `managerInstallation`（版本、安装归属、完整性与投影）。先 status 与 server show，再严格按这些字段分流，不按操作系统、DISPLAY 或进程名猜测；本机能力不保证 Server 支持。Standalone 登录、同步、钥匙、团队和商店操作无需 APP。`app open` 仅打开/聚焦，不承诺导航页面。`agent reconcile --dry-run` 查看设备期望与实际部署；去掉 `--dry-run` 会改投影，执行前核对范围。`agent list` 的部署快照为 null 时，零计数不代表无部署。

## 作者正式发布、团队推送与官方商店

```text
skillhub catalog --help
skillhub catalog login [--device | --no-browser] [--json]
skillhub catalog status [--json]
skillhub catalog logout [--json]
skillhub skill publish <preflight|apply|status> --local-skill-id <id> --client-operation-id <uuid> [--plan-digest <64hex>] [--json]
skillhub team push <preflight|apply|status> --skill-id <uuid> --team-id <uuid> --version-id <uuid> --package-sha256 <64hex> --client-operation-id <uuid> [--merged-proposal-id <uuid> ...] [--plan-digest <64hex>] [--json]
skillhub marketplace submit <preflight|apply|status> --skill-id <uuid> --version-id <uuid> --client-operation-id <uuid> [--note <text>] [--plan-digest <64hex>] [--json]
skillhub marketplace withdraw <preflight|apply|status> --submission-id <uuid> --client-operation-id <uuid> [--plan-digest <64hex>] [--json]
skillhub marketplace unpublish <preflight|apply|status> --skill-id <uuid> --client-operation-id <uuid> [--plan-digest <64hex>] [--json]
```

先 preflight 展示并确认范围，再 apply（此阶段必须传 planDigest，其他阶段禁止传）。调用方为每个意图生成 clientOperationId，重试保留原 UUID 与原计划；本地记录按来源和账号隔离。skill publish 要求已保存且无修改的作者本机版本，冻结包后建立或创建正式 Server 版本；回执给出 versionId/packageSha256。team push 只推进指定已共享团队，用 expectedVersionId 比较更新；重复 apply 先读回，不重复通知。merged-proposal-id 兼容开放变更建议，成员修改仍由成员更新时明确选择保留或覆盖。旧服务端缺少正式版本接口时停止并提示升级。

Catalog 身份独立，登录、来源选择与钥匙授权由人在可信终端执行，严禁 Agent 接触明文钥匙或代签。官方投稿要求 Catalog 账号与官方作者一致；自部署投稿只发送确认过的内容包和 Catalog 身份，private instance token 绝不送到官方目录。submit 返回待审核不等于已上架；withdraw 撤待审稿，unpublish 下架活动 listing；新版先正式发布，再新建投稿。结果未知先 status，自部署尚无回执可用原操作 UUID 与原计划恢复服务端幂等投稿；官方接口无幂等回执时只能先读回稿件，不能盲重投。普通 auth logout 保留独立 Catalog 身份，catalog logout 单独退出商店。

`agent policy` 读取或设置本设备的默认部署策略，不上传到 Server。`library-only` 不接受 Agent 列表；`default-agents` 至少指定一个当前平台支持的 Agent key。设置后先用 `agent reconcile --dry-run` 查看，再执行 `agent reconcile`。策略仅补全未设置的意图，始终保留显式 `disabled`；改回 `library-only` 不会撤销已有启用意图。未检测到或目录未确认的 Agent 不创建投影。

## 登录与账号

```text
skillhub auth login [--device | --no-browser] [--ephemeral] [--json]
skillhub auth login --email <email> [--password-stdin] [--ephemeral] [--json]
skillhub auth status [--refresh] [--json]
skillhub auth logout [--all-devices] [--json]
skillhub auth accounts [--json]
skillhub auth switch <account-id> [--json]
skillhub auth import-guest --preflight [--json]
skillhub auth import-guest --apply [--skill-id <id> ...] [--no-agent-enablement] [--merge-keys] [--json]
skillhub auth import-guest --keep [--json]
```

官方空间默认打开本机浏览器，通过回环 PKCE 登录。SSH 可用 `--no-browser`：在自己的终端按提示建立回环端口转发，再打开授权 URL。无转发容器使用 `--device`，在另一台可信设备打开门户、核对短码并确认。URL 和短码只显示在人类终端，不进入 JSON。Ctrl-C 停止等待；门户侧尚未完成的设备授权等待自身过期。

Device Flow 需要管理员先为独立 public client 开启设备授权与 API audience，并在 Server 配置 `YITAN_OIDC_DEVICE_ALLOWED_AZP`。CLI 设备流默认 client 为 `skillhub-cli`，可用 `SKILLHUB_PORTAL_CLI_CLIENT_ID` 指定；未配置或旧 Server 不能承诺支持，改用 PKCE / SSH 转发。`SKILLHUB_PORTAL_DEVICE_AUTHORIZATION_ENDPOINT` 可指定同一可信门户 realm 内的设备授权端点。

自部署先 `server use <url>` 验证并固定实例身份，再运行 `auth login` 输入邮箱与无回显密码；自动化受控管道必须显式使用 `--email` 和 `--password-stdin`。没有明文密码参数。实例身份改变或发生重定向时拒绝传递凭据。

登录和切号不自动导入访客资料。先查看 `import-guest --preflight`；`--apply` 默认选全部候选 Skills、保留 Agent 启用状态、不合并钥匙。可逐个指定 `--skill-id`，或 `--keep` 保留访客资料。账号切换使用 `accounts` 返回的完整 ID，切回前在线验证同一实例和账号。

`auth logout` 只清当前空间本机会话与该账号可复用凭据，并摘除旧账号受管投影；其他设备继续登录。`--all-devices` 才请求当前 Server 吊销全部设备会话，远端失败会明确返回错误。`status --refresh` 在线复验并在剩余期限不足一半或 30 天时续期；网络故障保留原会话，401 降级游客。

持久模式面向单用户私有主机或持久卷，目录需 0700、凭据文件需 0600，保留原 UID 与数据钥匙；不安全链接、权限或丢失钥匙会停止操作。`--ephemeral`（或 `SKILLHUB_AUTH_EPHEMERAL=1`）只在登录进程内验证会话，不保存登录、记住账号或改动持久身份；本次命令结束即丢弃，后续命令不会继承该临时登录。

## 系统 Manager

```text
skillhub manager status [--json]
skillhub manager install [--agent <key> ...] [--preflight | --apply] [--json]
skillhub manager repair [--preflight | --apply] [--json]
```

未登录也能安装。默认只预检；先查看 `availableAgents`，按用户选择添加一个或多个 `--agent`，再执行 `--apply`。没有 `--agent` 时仅安装随二进制嵌入的系统源。repair 只修复已有安装和可证明归属的投影；同名用户文件、目录和外部链接保留并返回冲突。安装意图持久化，重启后下一次 apply 先恢复未完成操作。持久卷需保留同一 UID、HOME 和渠道工作区。版本护栏适用于识别该协议的程序，历史旧版本需升级后再共同维护入口。

## 本机 Skill

```text
skillhub skill list [--query <text>] [--json]
skillhub skill show --skill-id <id> [--json]
skillhub skill discover [--agent <key>] [--json]
skillhub skill import preflight --path <path> [--skill-id <id>] [--json]
skillhub skill import apply --path <path> [--skill-id <id>] --plan-digest <digest> [--replace-conflicts] [--json]
skillhub skill install preflight --skill-id <id> --agent <key> [--agent <key> ...] [--json]
skillhub skill install apply --skill-id <id> --agent <key> [--agent <key> ...] --plan-digest <digest> [--replace-conflicts] [--json]
skillhub skill enable preflight --skill-id <id> --agent <key> [--json]
skillhub skill enable apply --skill-id <id> --agent <key> --plan-digest <digest> [--replace-conflicts] [--json]
skillhub skill disable preflight --skill-id <id> --agent <key> [--json]
skillhub skill disable apply --skill-id <id> --agent <key> --plan-digest <digest> [--json]
skillhub skill uninstall preflight --skill-id <id> [--json]
skillhub skill uninstall apply --skill-id <id> --plan-digest <digest> [--json]
skillhub skill history --skill-id <id> [--json]
skillhub skill diff --skill-id <id> --working [--json]
skillhub skill diff --skill-id <id> --from <hash> --to <hash> [--json]
skillhub skill snapshot --skill-id <id> (--message <text> | --title <标题> [--feature <内容>] [--improve <内容>] [--fix <内容>]) [--version <0.1.1>] [--json]
skillhub skill restore-version preflight --skill-id <id> --hash <40hex> [--receipt-id <uuid>] [--json]
skillhub skill restore-version apply --skill-id <id> --hash <40hex> [--receipt-id <uuid>] --plan-digest <digest> [--json]
skillhub skill delete preflight --skill-id <id> [--json]
skillhub skill delete apply --skill-id <id> --plan-digest <digest> [--json]
skillhub skill unmanage preflight --skill-id <id> --agent <key> [--agent <key> ...] [--json]
skillhub skill unmanage apply --skill-id <id> --agent <key> [--agent <key> ...] --plan-digest <digest> [--json]
skillhub skill trash list [--json]
skillhub skill trash restore preflight --trash-id <id> [--json]
skillhub skill trash restore apply --trash-id <id> --plan-digest <digest> [--json]
skillhub skill prepare-edit (--skill-id <id> | --skill-path <SKILL.md>) [--json]
skillhub skill finish-edit <session-id> [--title <标题>] [--feature <内容>] [--improve <内容>] [--fix <内容>] [--json]
skillhub skill analyze <local-skill-id> --preflight [--json]
skillhub skill analyze <local-skill-id> --apply --plan-digest <digest> [--json]
```

`--replace-conflicts` 不是默认选项，只有核对预检冲突后才使用。`prepare-edit` 返回工作副本与完成命令，只编辑该副本。已加入账号的条目删除需在 APP 使用账号删除入口。

`finish-edit` 内容变化时标题与至少一项改进必填，无变化可省略；结构化 snapshot 同样至少一项改进。标题 1–10 字，每项最多 40 字、总共最多 8 项，分类选项可重复。本机 Git 保存、账号修订回执、作者正式版本和逐团队推送是不同证据。账号历史管理与正式发布按 APP 当前入口完成，不猜未列出的 CLI。

`disable` 停用受管投影；`unmanage` 把文件交回所选 Agent 的独立用户目录；`delete` 把本机内容移入回收站。交回预检会先对齐该 Skill 的受管投影，再返回目标和 `planDigest`；apply 必须使用同一 Skill、Agent 列表与摘要，文件或目标变化后重新预检。已有用户文件或无法证明归属的链接不会被覆盖。已同步到当前账号的托管源保留并继续同步；未同步源在交回后归档至本机回收站，`data.recovery` 返回恢复位置。完成记录保存在本机 `handoffs` 日志，独立目录后续不参与同步。

## 商店与团队

```text
skillhub marketplace search [--query <text>] [--category <category>] [--label <label>] [--agent <agent>] [--sort latest|downloads] [--page <n>] [--page-size <n>] [--json]
skillhub marketplace show <skill-id> [--json]
skillhub marketplace updates [--json]
skillhub marketplace install <server-skill-id> --preflight [--json]
skillhub marketplace install <server-skill-id> --apply --plan-digest <digest> [--json]
skillhub team list [--json]
skillhub team skills <team-id> [--json]
skillhub team show <skill-id> [--json]
skillhub team updates [--json]
skillhub team install <server-skill-id> --preflight [--team-id <uuid>] [--preserve-local|--overwrite-local] [--json]
skillhub team install <server-skill-id> --apply --plan-digest <digest> [--team-id <uuid>] [--preserve-local|--overwrite-local] [--json]
skillhub team share preflight --local-skill-id <id> --team-id <uuid> [--json]
skillhub team share apply --local-skill-id <id> --team-id <uuid> --plan-digest <64hex> [--json]
skillhub team share status --local-skill-id <id> --team-id <uuid> [--json]
skillhub team unshare preflight --local-skill-id <id> --team-id <uuid> [--json]
skillhub team unshare apply --local-skill-id <id> --team-id <uuid> --plan-digest <64hex> [--json]
```

商店、团队 install 将固定包放入当前工作区，Agent 部署受设备策略与手动启停意图影响；指定 Agent 可另用 `skill install`，随后核验实际状态。团队操作要求当前空间登录与相应权限。团队有本机修改时须先选择保留或覆盖，并在预检与执行保持相同选项和 team ID，两个修改选项不能同传。分享回执不等于正式版本或向既有共享团队推送；推送仍走 APP。三种空间都可主动访问官方匿名目录，私服 token 不发往官方目录；包核验不等于投稿，投稿、撤回和下架仍走界面。

## 钥匙、同步与运行

```text
skillhub env status [--skill-id <local-skill-id>] [--json]
skillhub env request --skill-id <local-skill-id> --key <KEY> [--reason <text>] [--json]
skillhub env request --skill-id <local-skill-id> --key <KEY> [--reason <text>] --workspace-scope <scope> --asset-id <asset> [--json]
skillhub env request --skill-id <local-skill-id> --key <KEY> [--reason <text>] --current-workspace [--json]
skillhub env declare <local-skill-id> (--key <KEY> [--required|--optional] [--description <text>] | --empty [--replace]) [--json]
skillhub env set <local-skill-id> --key <KEY> [--note <text>] [--json]
skillhub env set <local-skill-id> --key <KEY> [--key-id <keyId>] [--stdin | --value-fd <fd>] [--note <text>] [--json]
skillhub env sources --skill-id <id> --key <KEY> [--json]
skillhub env select --skill-id <id> --key <KEY> --key-id <keyId> [--json]
skillhub env consent --skill-id <id> --key <KEY> [--json]
skillhub env grant --skill-id <id> --key <KEY> --key-id <keyId> --permission <once|always> [--json]
skillhub env revoke --skill-id <id> --key <KEY> --key-id <keyId> [--json]
skillhub sync [--retry] [--json]
skillhub sync status [--json]
skillhub skill cloud-list [--json]
skillhub skill pull (--entry-id <id> [--entry-id <id> ...] | --all) [--json]
skillhub run <skill-id> -- <program> [args...]
skillhub run <skill-id> --workspace-scope <scope> --asset-id <asset> -- <program> [args...]
skillhub run <skill-id> --current-workspace -- <program> [args...]
```

钥匙命令不输出值，成功回执带 `valuesExposed: false`。`env declare` 只写已确认需求；`--required` / `--optional` 兼容参数不阻断缺值运行。`env set` 首填由人在自己可控终端直接运行并无回显输入，不经 Agent 对话、命令行参数、明文字面量管道或临时文件传值；没有 `--value`。非交互输入必须由外部凭据提供器连接 `--stdin`，或 Unix 上编号至少为 3 的 `--value-fd`；Windows 使用 `--stdin`。Ctrl-C 取消输入并恢复终端回显。未指定 `--key-id` 时创建本人钥匙并选给该变量；指定时只更新准确的本人钥匙，必须先在 TTY 二次确认，已共享的更新会影响使用者。更新与创建均不代替第三方使用同意。

`env sources` 仅列当前声明的候选编号、个人或团队来源、备注和范围；`env consent` 查看待允许状态及本机 CLI 许可。`env select`、`env grant`、`env revoke` 必须由人在自己可控 TTY 阅读范围并输入本次随机确认码，不支持 `--yes`、非交互同意或 Agent 代签。`--permission once` 十分钟内只允许一次注入；`always` 可重复运行直到撤销或会话变化。许可绑定当前空间、稳定 Skill 身份、准确 keyId 和会话；切号再切回也须重新授权。撤销或单次许可已消耗时，运行返回待允许错误。没有 CLI 许可记录的缺失、未选或未同意项沿用跳过变量的行为。

运行仍使用投影生成的 `workspace-scope` / `asset-id` 绑定，并只向目标子进程注入。共享钥匙每次运行在线复验，离线、撤权或原选择失效时不注入，也不换成其他同名钥匙。本机空间可离线使用本人钥匙；旧自部署实例缺少 `keys.unified.v1` 时保留已有本机及旧团队路径，统一共享能力明确提示需要升级，不伪造完整云端清单。

管理命令用公开 PATH 的 `skillhub`；运行使用投影生成的 `yitan-skillhub-runtime` 固定入口。v5 的 `--workspace-scope` / `--asset-id` 由投影生成，不能自行猜；旧 Agent 跨号提示来源不匹配时刷新/重启。`--current-workspace` 仅供人明确确认当前工作区，Agent 不代加。

同样的来源 guard 也保护 `env request`：保留投影生成的绑定，显式当前工作区确认仅由人完成，不能绕过当前身份、资产与钥匙许可。

`sync status` 是本机记录，`sync` 才触发引擎：先尝试统一钥匙同步，再执行库上传、下载及账号删除传播，须读 problems / warnings；仅本机空间不支持账号同步。本机导入成功不等于云端上传或正式版本已发布，按实际归属和回执说明。

空主机登录后先运行 `skill cloud-list`，从 `data.entries` 选择 `entryId`；`localSkillId` 为空表示尚未下载到当前工作区。用 `skill pull --entry-id <id>` 拉取指定资产，或 `--all` 拉取全部可下载资产。拉取不上传本机修改、不替换已有工作副本，已有文件的双向更新由 `sync` 执行。拉取后按本设备默认策略部署并对账，回执包含本机 Skill id、修订与下载结果；没有默认 Agent 时仅入库。CLI 按需运行，没有后台常驻进程。

库操作按当前实例能力协商；旧自部署 Server 缺少 `skills.library-sync.v1` 时返回 `SERVER_UPGRADE_REQUIRED`、退出 5，不上传。离线返回 `OFFLINE`、退出 5，保留会话；账号切换返回 `ACCOUNT_CHANGED`、退出 3 并停止旧账号写入。`sync` / `pull` 局部失败返回 `SYNC_INCOMPLETE`、退出 4，仍保留 `data` 中的已完成回执与逐项 `problems`；`syncState` 为 `partial`。完整完成时为 `complete`；冲突副本数量见 `copiesCreated`，不得把它理解为覆盖了个人修改。查询 `sync status` 后按原因处理，再执行 `sync --retry` 或重试拉取。

## 钥匙恢复（仅人类维护）

```text
skillhub keys generations [--json]
skillhub keys rotate-data-key --confirm [--json]
skillhub keys reset-cloud --confirm [--json]
skillhub keys export-data-key --destination <绝对路径> [--generation <代号>] --passphrase-stdin [--json]
skillhub keys restore --backup <路径> --confirm [--generation <代号>] [--key-file <文件> --passphrase-stdin] [--json]
skillhub keys recovery-delete --path <恢复目录> --confirm [--json]
```

这些是高影响工具，Agent 不代执行。换代保留旧材料与密文；重置云缓存不删除云端钥匙。导出口令加密文件仅接受受控 stdin，直接交互 TTY 会拒绝；人应使用自己的无回显输入设施，不把口令写进命令或对话。`keys restore` 产生含明文钥匙的恢复目录，不自动导入当前库；处理后按返回完整路径执行 `recovery-delete`，保留原备份，禁止通配删除。

仅本机空间（`profile: local`）下，`team`、`sync`（含 `--retry` 和 `status`）、`feedback submit`、`skill analyze` 返回 `SPACE_UNSUPPORTED`，退出码为 2，不发起网络请求。反馈在 preflight 阶段就拒绝；`nextActions` 引导你到 APP 设置 → 服务与账号连接一探官方或自部署服务器。`auth status --refresh` 仍成功返回 guest，`data.profile` 为 `local`、`data.serverValidated` 为 `false`。

## 反馈

```text
skillhub feedback submit preflight --type <bug|usage|feature|other> --content <text> [--contact <text>] [--include-diagnostics] [--json]
skillhub feedback submit apply --type <bug|usage|feature|other> --content <text> [--contact <text>] [--include-diagnostics] --operation-id <uuid> --plan-digest <64hex> [--json]
skillhub feedback status --operation-id <uuid> [--json]
```

先审阅提交内容与诊断范围。响应不确定时用 operation ID 查询结果，不能直接重新下发。

## 返回和退出码

JSON 命令包含 `schemaVersion: 1`、`ok`、`command`、`account`、`data`、`warnings`、`nextActions`，失败可含 `error`。不要只看终端有没有文字；同时检查退出码与 `ok`。部分清单的 `complete: false` 与 `skipped` 不能当作空结果。

| 退出码 | 常规 CLI 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 内部错误 |
| 2 | 参数错误或空间不支持（`SPACE_UNSUPPORTED`） |
| 3 | 账号或授权错误 |
| 4 | 冲突、计划失效或忙碌 |
| 5 | 网络错误 |

`skillhub run` 还涉及被启动程序自身的退出状态，不能把任意子进程退出码都按这张表解释。运行失败的钥匙错误见 [钥匙指南](../guides/keys.md)。

v5 来源 guard 可只写 stderr 并退出 4（如 `WORKSPACE_IDENTITY_MISMATCH`），不保证 JSON。`keys` 错误当前为 `VALIDATION_FAILED` / 1；旧 Server 不支持同步时可为 `NOT_FOUND` / 5，须结合具体命令和错误解释。
