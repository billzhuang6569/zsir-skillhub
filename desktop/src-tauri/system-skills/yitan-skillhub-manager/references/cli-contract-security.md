# CLI 契约与安全边界

## 能力发现

- `skillhub --help` 和各命令族 `--help` 是本机已安装版本的能力事实源。
- 先运行 status 与 server show，严格按 distribution/capabilities/desktopAvailable 分流。文档提到但 help 未列出的命令视为尚未开放；Standalone 说明升级要求或能力缺口，Desktop 才提供 APP 可用入口，不拼接私有命令。
- 控制面命令默认输出 JSON 信封，`--json` 可省略；显式传入仍兼容。`server show` 与 `server use` 也使用同一信封；`--help` 和 `--version` 保持纯文本。用法错误的 `nextActions` 提供对应的 `--help` 命令。
- `run ... -- <program> [args...]` 由 Rust 直接启动目标进程并传播其退出码，不返回控制面 JSON，也不输出钥匙值。
- `env status` 与 `env request` 只处理变量名和状态元数据；`env request` 登记待确认需求。`env set` 由人在自己可控终端无回显输入，创建本人钥匙并选择；Agent 不经手明文，没有读取值或绕过使用同意的命令。禁止向对话或命令行参数粘贴明文钥匙值。
- `env sources` / `env consent` 查看脱敏来源和许可；`env select` / `env grant` / `env revoke` 必须由人在自己可控 TTY 阅读范围并输入本次随机确认码，没有 `--yes` 或非交互代签。已有钥匙更新使用 `env set --key-id`，同样须二次确认；外部凭据提供器可以通过 `--stdin` 或 Unix `--value-fd` 送值，但不能授予运行许可。

## JSON

schema v1 使用稳定字段判断结果：`schemaVersion: 1`、`ok`、`command`、`account`、`data`、`warnings`、`nextActions` 和失败时的 `error.code`。不要解析中文/英文消息文本来决定下一步。

常见错误处理：

- `AUTH_REQUIRED`、`AUTH_EXPIRED`：停止账号型操作并按账号文档处理。
- `SPACE_UNSUPPORTED`：当前是仅本机空间，不支持该账号功能；引导用户到 APP 设置 → 服务与账号连接一探官方或自部署服务器，不作为故障重试或上报。
- `AUTH_SYNC_PENDING`：等待 APP 完成账号同步，再重新查询。
- `ACCOUNT_CHANGED`、`AUTH_IDENTITY_MISMATCH`：丢弃结果，重新验证，不能换用旧账号资料。
- `OFFLINE`：可继续不依赖 Server 的纯本地查询；不自动清会话。
- `CONFLICT`：保留双方内容，向用户展示冲突，不能静默覆盖。
- `PLAN_STALE`：状态已变化，重新查询和预检，不能继续使用旧 `planDigest`。
- `VALIDATION_FAILED`、`NOT_FOUND`：检查参数或当前对象；不得根据消息文本猜测另一个目标。对状态类查询（如 `env status`）这表示查询本身失败，不能把它解释成“资源缺失”或“钥匙缺失”。
- 成功响应中若 `data.complete` 为 `false`，说明只读清单有被省略的记录，`data.skipped` 列出目录名与脱敏原因；不要把部分清单当作完整结果。
- `PERMISSION_DENIED`、`AUTH_SESSION_UNSAFE`：说明限制，不尝试提升权限或猜路径。
- `OPERATION_OUTCOME_UNKNOWN`：先用对应只读命令或 APP 复核真实状态；不自动重试写入。
- `INTERNAL_ERROR`：停止并报告脱敏错误；不要绕过 CLI。
- `NEEDS_AUTHOR_OR_PERSONAL_COPY`：请作者补声明或由用户在 APP 确认独立个人副本。
- `SERVER_UPGRADE_REQUIRED`：按当前实例能力提示管理员升级，不猜接口。
- `ENV_CONTENT_CHANGED`：重新核对内容与钥匙需求，不能沿用旧同意。

退出码：`0` 成功，`1` 内部错误或结果未知，`2` 用法/校验或空间不支持，`3` 鉴权，`4` 冲突或计划失效，`5` 离线。始终同时检查 JSON 的 `ok` 和 `error.code`。

作者发布、团队推送和投稿使用原 planDigest 与 clientOperationId；结果未知先查询对应 status。团队接口用 expectedVersionId 比较更新，本机记录防止跨进程重复推送；自部署投稿用服务端幂等 ID 恢复。新命令的 OPERATION_OUTCOME_UNKNOWN 退出 5；不修改已有命令 schema v1 字段或退出码。Catalog 身份独立，私服 token 绝不发到官方目录。

这些是常规映射，不是每个 handler 的保证：旧 Server 不支持库同步时返回 `SERVER_UPGRADE_REQUIRED` / 5；`sync` / `skill pull` 部分失败为 `SYNC_INCOMPLETE` / 4，`data` 保留已完成回执，必须检查 `problems` / `warnings`；`keys` 的失败当前为 `VALIDATION_FAILED` / 1。v5 来源 guard 失败（如 `WORKSPACE_IDENTITY_MISMATCH`）可能仅有 stderr、退出 4，没有 JSON 信封；不要将其当作空成功。`run` 传播子进程退出码，不能用此表解释任意程序错误。

`env set` 还允许受限动态码：`KEY_NEEDS_ONLINE`、`KEY_NETWORK_ERROR`、`KEY_SERVICE_UNAVAILABLE`、`KEY_ACCESS_DENIED`、`KEY_DELETED`、`KEY_REVOKED`、`KEY_SELECTION_INVALID`、`KEY_OPERATION_CONFLICT`、`KEY_REVISION_CONFLICT`、`KEY_CACHE_CHANGED`、`KEY_AUTHORIZATION_INVALID`、`KEY_SNAPSHOT_REJECTED`、`KEY_REVISION_ROLLBACK`、`KEY_MIGRATION_REQUIRED`、`KEY_INSTANCE_CHANGED`、`KEY_SKILL_IDENTITY_INVALID`、`KEY_SKILL_SYNC_REQUIRED`、`VAULT_KEY_MISSING`、`VAULT_KEY_INSECURE`、`VAULT_KEY_IO`、`VAULT_UNREADABLE`、`INPUT_CANCELLED`、`UNAUTHORIZED`、`ENV_UNDECLARED`、`ENV_CONTENT_CHANGED`、`ENV_DECLARATION_INVALID`、`SERVER_UPGRADE_REQUIRED`、`SOURCE_BASELINE_UNVERIFIED`、`SOURCE_AMBIGUOUS`。只解释脱敏状态，未知码不尝试读库恢复。统一钥匙行内 reasonCode（例如 `KEY_NEEDS_CHOICE`、`KEY_NEEDS_ONLINE`、`MISSING_KEY`）不等于顶层失败；未配置、未选、未同意的变量可跳过，程序仍启动。

`keys` 的 generations / rotate-data-key / reset-cloud / export-data-key / restore / recovery-delete 仅供人类维护，完整参数与恢复边界见 [credentials-runtime.md](credentials-runtime.md)。`keys restore` 产生明文目录，Agent 不代执行、不读内容、不接收恢复口令。

人类终端入口还可返回 `HUMAN_TTY_REQUIRED`（须本人交互确认）、`INPUT_FD_INVALID`（提供器 FD 不可读或指向 TTY）、`INPUT_FD_UNSUPPORTED`（当前平台使用提供器 stdin）与 `KEY_OPERATION_FAILED`（脱敏通用失败，重新查看状态）。这些错误不授权改读私有库或构造 TTY 代签。CLI 单次许可消耗、撤销或会话变化后，`run` 返回 `NEEDS_CONSENT`，不再注入。

## 本地身份

`skill list` / `skill show` 返回的 `id` 是受管目录名，也是所有 `--skill-id` / `--local-skill-id` 参数唯一接受的值。对单个本地 Skill 的查询，`NOT_FOUND` 表示该目录不存在或目录存在但缺少 `.skillhub.json`。`.skillhub.json` 内的 `id` 是稳定本地身份（通常是 UUID），`serverId` 是云端资产编号，`name` 是 Agent 投影名；它们可以合法地互不相同，不能互相替代，也不能用来推断账号或团队授权。

## 永久禁止

- 除 Agent 投影中由 SkillHub 自动生成并固定的受控 Runtime 启动行外，不拼接或调用私有可执行路径、私有 Runtime 文件或未公开 Server API。
- 不向命令传 `--token`、`--user-id` 或用户密码。
- 不输出、总结或推断 JWT、钥匙值和团队钥匙；`env set` 输入由人自己完成，不生成含明文字面量的 Shell 或 PowerShell 示例。
- 不以直接文件操作绕过 SkillHub 托管、投影、版本、包校验或回收站。
- 不把成功退出码等同于业务已生效；状态变更后用只读命令复核（导入例外：按结果字段回复，见 local-skills.md）。
- 不修改、Fork、分享、停用或删除 `yitan-skillhub-manager`。
