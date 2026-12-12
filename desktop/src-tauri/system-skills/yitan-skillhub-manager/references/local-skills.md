# 本地 Skill 管理

Agent 目录中的 SkillHub 项是投影，SkillHub 托管源才是可编辑资产。不要直接复制、覆盖、移动或递归删除投影与托管目录。

## 查询与发现

```sh
skillhub skill list --json
skillhub skill list --query "<关键词>" --json
skillhub skill show --skill-id "<local-skill-id>" --json
skillhub skill discover --json
skillhub skill discover --agent "<agent-key>" --json
skillhub agent list --json
skillhub agent reconcile --dry-run --json
```

`discover` 只读取已经检测到的 Agent 目录；当前平台没有适配的 Agent 应从结果中省略，目录存在本身不能证明 Agent 已安装。

发现会跳过已核实归属的 SkillHub 投影与 Codex 真实 `.system`，可返回一级分组的 `group` / `entryName`；未知或可疑链接仍给警告，不能批量接管。`agent list` 的 `data.deployments` 若为 null，表示部署快照不可用，派生计数为 0 不证明没有部署。`agent reconcile [--dry-run] [--json]` 返回 generation、devicePolicy 和 rows（assetKey、skillId、agentKey、slot、intent、state、error）；`--dry-run` 只查看，去掉后会改投影，须先说明范围并取得授权，再复核。

`skill list` 的每个 Skill 与 `skill show` 的 `skill` 都返回稳定 Agent key 组成的 `installedAgents`，以及当前平台已适配 Agent key 对应的 `agentStates`：

- `installed`：目标是指向该受管 Skill 的旧版精确链接，或通过 SkillHub marker 与内容摘要验证的当前投影。
- `notInstalled`：该 Agent 的精确投影位置不存在；可能是从未安装，也可能是停用或卸载后的结果，不得臆测历史原因。
- `conflict`：同名位置存在，但不能证明属于这个 Skill；不得当作已安装，也不得直接覆盖。
- `unknown`：无法安全检查状态；保留现场并先排查权限或路径异常。

这些字段只说明 Skill 的投影状态，不证明对应 Agent APP/CLI 已安装；Agent 检测仍以 `skillhub agent list --json` 为准。不要扫描或猜测其他目录来补状态。

本地 `skill list` 不是完整账号云端清单。使用 `skill cloud-list --json` 查看账号条目：`entryId` 是拉取目标，`localSkillId` 为空表示本机尚未下载。本地查不到某条目不等于账号数据丢失。

```sh
skillhub skill cloud-list --json
skillhub skill pull --entry-id "<entry-id>" --json
skillhub skill pull --all --json
skillhub agent policy show --json
skillhub agent policy set --mode library-only --json
skillhub agent policy set --mode default-agents --agent "<agent-key>" --json
```

拉取仅下载缺少的账号资产，不上传本机修改或替换已有工作副本；完整更新用 `sync`。按用户授权选择指定条目或全部，读取本机回执和 `problems`。拉取后按本设备策略对账；策略只补 `unset`，永远保留显式 `disabled`，仅库模式不撤销已有启用。设置策略后先 `agent reconcile --dry-run`，再按授权对账。CLI 无常驻后台同步。

## APP「我的 Skill」与「我的 Agent」

「我的 Skill」分为「库」（Server 无 library 能力时为「受管」）、「合集」、「未托管」。Shift 连续选择，Windows Control / macOS Command 非连续选择；Mac Control-click 保留右键。多选后列表上方显示黑色置顶批量栏：已装 Agent 快捷启停按钮（混合或全关时点击启用，全开时点击停用）、更多 Agent、批量启用/停用，以及按能力提供的标签、共享、删除。合并后的右键入口为「在 Agent 中切换…」。操作前核对数量与逐项计划，分别报告成功、失败、跳过和待确认；不要盲目重复共享或删除。切换筛选会清空列表选择，已开始批次仍按冻结范围执行。

Agent 图标用于筛选，可清空筛选；与搜索等条件取交集，损坏安装仍保留便于修复。检测失败保留最近成功结果，不代表 Agent 未安装。「我的 Agent」是设备期望状态矩阵，区分 enabled / disabled / unset 意图与实际部署结果，设备默认策略不会覆盖手动停用。界面批量功能不代表 CLI 已新增多 Skill 批量参数。

## 账号同步

```sh
skillhub sync status --json
skillhub sync --json
skillhub sync --retry --json
```

`sync status` 只读取当前会话的本机同步记录，不执行上传、下载，也不替代 Server 账号验证。需要联网操作时先按账号文档验证当前账号。`sync` 先尝试统一钥匙同步，再运行与 APP 共用的库引擎；同时读 problems / warnings。`--retry` 请求重试，不能理解为无条件覆盖冲突。它们没有 preflight / apply：先说明当前账号上传、下载与删除传播范围，取得已有或本次明确授权后执行，再查询状态并检查逐项问题。`sync` / `pull` 部分失败返回 `SYNC_INCOMPLETE`、退出 4，保留已完成回执；`syncState: partial`，冲突副本见 `copiesCreated`。旧实例缺少库能力返回 `SERVER_UPGRADE_REQUIRED`、退出 5，不声称上传成功。上传结果、修订回执与正式发布是不同证据。

登录后加入当前账号的 Skill 由 APP 自动上传；APP 未运行时下次启动后上传。游客、其他账号遗留或来源不明的本机文件不会仅因存在而自动加入当前账号，应通过 APP 明确加入。切号时停止原账号任务，重新查询状态，不复用旧条目关联。遇正在同步的冲突先等现有同步结束，不绕开锁或反复启动命令。

## 导入与安装到 Agent

```sh
skillhub skill import preflight --path "<目录或 zip>" --json
skillhub skill import preflight --path "<目录或 zip>" --skill-id "<local-skill-id>" --json
skillhub skill import apply --path "<同一路径>" --plan-digest "<64-hex>" --json

skillhub skill install preflight --skill-id "<local-skill-id>" --agent "<agent-key>" --json
skillhub skill install apply --skill-id "<local-skill-id>" --agent "<agent-key>" --plan-digest "<64-hex>" --json
```

多个 Agent 需要为每个目标重复 `--agent`。如果 preflight 报告真实冲突，先让用户选择；只有用户明确要求替换时，apply 才添加 `--replace-conflicts`。导入 apply 必须重复 preflight 使用的 `--skill-id`（若有）。

用户要求加入或上传到 SkillHub 时，按 `import apply` 结果的 `data.ownership` 回复，不要接着查 `sync status` 或运行 `sync`，也不要把上传数 0 或缺少云端 ID 当作未完成：

- `ownership: "account"`（`cloudUpload: "automatic"`）：任务完成，回复「已加入账号库，APP 会自动上传」；APP 未运行时下次启动后上传。
- `ownership: "local"` 或 `"guest"`（`cloudUpload: "notApplicable"`）：如实告知已导入本机、不会自动上传；游客需先在 APP 登录并加入账号。
- `ownership: "unknown"`（`syncCheckRequired` 为 `null`）：导入已完成但无法确认归属，请用户在 APP 中查看，不要自行运行同步。

仅当用户询问云端状态或其他设备看不到时才排查同步（较旧的自部署 Server 可能不支持账号同步，这时其他设备会看不到）。

## 删除与回收站

```sh
skillhub skill delete preflight --skill-id "<local-skill-id>" --json
skillhub skill delete apply --skill-id "<local-skill-id>" --plan-digest "<64-hex>" --json
skillhub skill trash list --json
skillhub skill trash restore preflight --trash-id "<uuid>" --json
skillhub skill trash restore apply --trash-id "<uuid>" --plan-digest "<64-hex>" --json
```

CLI 删除只把托管 Skill、其受管投影和关联的本机钥匙覆盖文件移入本机回收站，不永久删除。已同步到当前登录账号的 Skill 不能只从这台电脑删除（下次同步会重新下载）：preflight 返回 `accountSynced: true`、`canApply: false` 时不要执行 apply，请用户在 SkillHub APP 使用账号删除入口。账号删除随后传播到其他设备，离线设备下次联网处理，可在设置中的账号回收站恢复；CLI `trash` 管理的是本机回收站，不能代替账号恢复。

账号删除只移除自己的账号副本，不删除作者资产、不自动取消团队共享或下架商店。账号已删除而本机待清理时，先查询状态，不能把它当作账号删除失败而盲目重试。恢复 preflight 会检查所有恢复目标；目标被占用时停止并处理 `CONFLICT`。公开 `trash-id` 是 CLI 返回的 UUID，不能自行从路径推导。部分旧收编备份只能在 APP 恢复。

## 取消 SkillHub 托管

Standalone 与 Desktop 都可使用下列 skill unmanage 命令；Desktop 也可在「管理 Skill」中选择「取消 SkillHub 托管」（旧版菜单名为「交给工具自行管理…」）。对于当前账号同步的 Skill，所选 Agent 获得独立副本，SkillHub 原件仍在账号中并继续同步，不会因此新增账号条目；Agent 里的独立副本此后不跟随 SkillHub 更新。「在所有 Agent 停用」只移除各 Agent 的受管投影，SkillHub 托管源、配置、版本与账号条目都保留。不自行复制目录或删除同步原件。

停用受管投影、安全交回（unmanage）、删除（账号删除或 CLI 本机回收站）、Settings → Local Storage 缓存隔离区是四类操作。交回生成 Agent 独立用户目录，不是删除；缓存清理仅隔离可证明安全的非活动账号缓存，保留钥匙与部署意图，14 天内可恢复，不是账号删除或本机 trash。

```sh
skillhub skill unmanage preflight --skill-id "<local-skill-id>" --agent "<agent-key>" --json
skillhub skill unmanage apply --skill-id "<local-skill-id>" --agent "<agent-key>" --plan-digest "<digest>" --json
```

交回预检先对齐该 Skill 的受管投影，再返回目标和摘要；向用户说明目标后按授权执行同一计划。已同步账号源继续托管同步，未同步源在交回后归档至本机回收站；独立目录不再跟随同步。读取 `handoffCompleted`、`managedSourceRetained` 和 `recovery`；中断时先复核 `handoffs` 完成日志和目标，不盲目重试。

## 启用、停用与卸载投影

```sh
skillhub skill enable preflight --skill-id "<local-skill-id>" --agent "<agent-key>" --json
skillhub skill enable apply --skill-id "<local-skill-id>" --agent "<agent-key>" --plan-digest "<64-hex>" --json
skillhub skill disable preflight --skill-id "<local-skill-id>" --agent "<agent-key>" --json
skillhub skill disable apply --skill-id "<local-skill-id>" --agent "<agent-key>" --plan-digest "<64-hex>" --json
skillhub skill uninstall preflight --skill-id "<local-skill-id>" --json
skillhub skill uninstall apply --skill-id "<local-skill-id>" --plan-digest "<64-hex>" --json
```

`enable` 只针对一个 Agent；若预检明确列出冲突，只有用户确认覆盖后才能在 apply 加 `--replace-conflicts`。`disable` 只移除指定 Agent 的受管投影；`uninstall` 移除该 Skill 的所有受管投影，不删除 SkillHub 托管源。执行后用 `skill show` 复核目标 Agent：启用/安装应为 `installed`，停用应为 `notInstalled`，卸载后所有 Agent 都应为 `notInstalled`；再用 `agent list` 独立复核 Agent 检测状态。

单个 Agent 的启用/停用是低风险操作。用户已明确要求时，预检 `ok: true`、`canApply: true` 且无冲突、无 warnings，可直接把返回的 `planDigest` 原样用于 apply，无需额外确认，执行后照常复核。出现冲突、warnings、涉及多个 Agent 或任何不确定时，先展示计划并取得明确确认。`uninstall` 不属于此例外。

## 变更流程

上述导入、安装、删除和恢复都以 CLI 返回的预检为准：

1. 查询目标与当前状态。
2. 获取预检计划，检查目标 Skill、Agent、来源、冲突、文件范围和可恢复性。
3. 向用户展示计划；覆盖、批量、删除、恢复或来源变化必须取得明确确认。
4. 只执行 CLI 返回的计划标识/摘要；若返回 `PLAN_STALE`，重新预检。
5. 根据操作结果复核；导入成功无需再查询同步状态，其他操作按上面的对应指引复核。

删除普通 Skill 应进入回收站。系统 Manager 不能停用、卸载、删除、Fork 或导入为普通 Skill。

同名、上游和个人修改冲突的判断见 [installation-conflicts.md](installation-conflicts.md)。编辑内容见 [editing-and-versions.md](editing-and-versions.md)。
