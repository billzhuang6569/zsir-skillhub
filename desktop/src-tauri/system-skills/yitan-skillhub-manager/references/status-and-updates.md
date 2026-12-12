# 版本与更新

区分以下版本，不能把它们合并为一个模糊的“SkillHub 版本”：APP、CLI、Manager Skill、CLI JSON 协议、Server 能力和当前平台最新 APP。

Manager 版本是随当前程序嵌入的系统组件标识，不是用户 Skill 的历史版本链；完整性修复由 APP 或 `manager repair` 执行。不要因为组件版本带前缀就改用户投影或自行重编号。

## 登录前安装与修复

```text
skillhub manager status [--json]
skillhub manager install [--agent <key> ...] [--preflight | --apply] [--json]
skillhub manager repair [--preflight | --apply] [--json]
```

默认预检。install 无 --agent 时只安装系统源；预检的 availableAgents 列出真实检测且根目录已确认的可选目标。只有用户明确选择的 Agent 才创建 skills 目录。repair 恢复已有安装意图和可证明归属的链接，不覆盖同名用户文件、目录或外部链接。冲突返回 CONFLICT，先报告给用户，不自行删除。

`status` 的 distribution 区分 standalone / bundled，capabilities 列出本机可执行能力（auth、manager、sync、keys、team-push、marketplace-publish 等），desktopAvailable 表示本机可用的桌面证据，managerInstallation 给出 Manager 版本、归属、完整性和投影目标。严格按这些字段分流，不根据操作系统、DISPLAY 或进程名猜测；本机能力不等于 Server 能力已核验。独立构建与桌面使用同一渠道状态；新版组件不允许被认识版本护栏的较旧程序降级。历史旧程序不识别此协议，必须升级后再共同维护入口。

## 查询

- CLI 自身版本始终可用：`skillhub --version`。
- 使用 `skillhub status --json` 查询 APP/CLI 版本、CLI 协议、平台/架构和 Manager Skill 完整性。该命令不验证 Server 账号。
- 使用 `skillhub update check --json` 查询当前平台是否存在 APP 更新。

如果本机旧版本没有对应命令，只能在已安装 APP 的更新界面检查；不要直接拼接更新 API 或下载地址。

## 更新边界

团队 Skill 的版本由作者逐团队推送，作者保存正式版本不会自动改变团队。`skillhub team updates` 与 GUI 按团队版本 ID 和本机 `sourceVersionId` 判断；旧 Server 没有版本 ID 时回退到已获取版本号。R10c 的「团队共享」门户提供 Updates（更新）筛选，头像右上角更新圆点、合并高亮版本号与 Iris 更新按钮提示成员获取新版。本机有修改时默认另存「〈名称〉（我的修改）」再更新；复制继承头像和 AI 资料，已安装的 Agent 自动刷新。取消共享后显示「团队已停止共享 · 本机副本保留」，停止提示更新，团队钥匙不可用。

APP 更新、Manager 完整性修复和团队成员内容更新是三个流程。`status` 的 appVersion / cliVersion 来自当前二进制包，不能证明 APP 已安装；managerSkill 的 installed / valid / expectedVersion / installedVersion / problems 才描述系统组件状态，不等于团队版本。

- CLI 和 Manager Skill 与 APP 同包发布，没有独立 CLI 更新通道。
- `update check` 只返回是否可用、当前版本，以及有更新时的最新版本、说明和发布时间；它不返回下载 URL 或签名。
- 检查更新是只读操作；CLI 本版不执行下载安装或重启，必须交给 APP 并由用户确认。
- Server 不可达时报告离线，不把“无法检查”解释为“已经是最新版”。
- 更新后重新运行版本/账号查询，确认 APP、CLI、Manager Skill 和协议组合相容。
