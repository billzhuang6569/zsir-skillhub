# 支持、诊断与反馈

## 找不到 skillhub 命令

先确认用户安装的是 Desktop 还是独立 CLI。Standalone 请用户从其已验证的安装发行说明检查命令目录与 PATH，不能因没有 APP 判定不受支持；公开入口可运行后先 status、server show 与 manager status，按能力执行 manager repair。以下 APP 页面只适用于 distribution=bundled 且 desktopAvailable=true；不要按操作系统、DISPLAY 或进程名分流。

1. 确认 SkillHub APP 已安装，并至少打开过一次；APP 启动时安装随附的 CLI。
2. 请用户打开 APP → Settings（设置）→ Agents，查看 CLI 异常提示并点 Recheck（重新检查）；About（关于）中查看 PATH 提示与 CLI Storage。不要覆盖其他程序占用的同名命令。CLI Storage 只清旧 CLI 组件副本，不清账号 Skill 缓存。
3. 按平台检查 PATH，再新开终端重试：
   - macOS：公开入口是 `~/.local/bin/skillhub`。APP 只在 `~/.zprofile` 为 zsh 加入 `~/.local/bin`；使用 bash、fish 或非登录 Shell 时，请用户自行把 `~/.local/bin` 加入 PATH。
   - Windows：公开入口是 `%USERPROFILE%\.skillhub\runtime\bin\skillhub.cmd`。APP 写入用户 PATH 后，已打开的终端不会自动获得它，需新开终端。
4. 仍不可用时，若公开命令已能运行，可用下列命令打开 APP；否则请用户手动打开 APP 反馈：

   ```sh
   skillhub app open --json
   ```

上述路径只供解释安装与 PATH；不要自行拼接可执行路径、读取私有存储或实现下载安装、bootstrap。

## 诊断

先记录用户看到的具体现象，再使用以下只读命令获取脱敏状态：

```sh
skillhub doctor --json
skillhub status --json
skillhub auth status --refresh --json
skillhub agent list --json
skillhub sync status --json
```

只运行与问题有关的命令；不要自行扫描私有目录。
仅当用户询问云端状态或其他设备看不到时才查询同步状态；导入成功后不需要同步排查。

按层区分问题：

- CLI 不可用或命令缺失：Standalone 按可信发行说明升级并 manager repair；Desktop 才到 APP 检查更新或修复组件。
- `OFFLINE`：Server 不可达，保留账号会话；不要改写为登录失败。
- 鉴权/切号错误：按 [auth-and-account.md](auth-and-account.md) 处理。
- 同名或投影冲突：按 [installation-conflicts.md](installation-conflicts.md) 处理。
- `agent list` 的 `data.deployments` 为 null：部署快照不可用，不能用默认零计数认定没有部署；先看 warnings 和 APP「我的 Agent」，再做 `agent reconcile --dry-run`，不可盲目执行修复。
- `WORKSPACE_IDENTITY_MISMATCH` 或旧 Agent 提示词：刷新/重启 Agent，使用最新生成的 v5 运行行；Agent 不代加 `--current-workspace` 进行身份确认。
- 云端条目尚未下载：本地列表与 APP 账号清单可能暂时不同，先看同步状态和 APP 下载提示；不自行重建同名 Skill。状态来自本机记录，不代表当前网络或 Server 已确认。
- 同步返回问题项：逐项说明已完成、仍失败及待确认的范围。需要手动同步 / 重试时按 [local-skills.md](local-skills.md) 的写入边界执行；遇账号变化先重新验证，正在同步时不要绕锁。
- `env status` 返回 `VALIDATION_FAILED` / `NOT_FOUND`，或 `data.complete` 为 `false`：这是本地 Skill 记录的读取/身份校验失败，不是钥匙缺失。核对 `--skill-id` 是否取自 `skill list` 的 `id`，把 `error.message` 或 `data.skipped` 的脱敏原因转述给用户，由用户在 APP 中检查该 Skill；不要让用户重填 Key，也不要改读其他目录或凭据文件。按 [credentials-runtime.md](credentials-runtime.md) 处理。
- 程序运行时报错缺少某把钥匙（环境变量）：按 [credentials-runtime.md](credentials-runtime.md) 的“运行时发现缺少钥匙”处理——未声明的变量用 `skillhub env request --skill-id "<local-skill-id>" --key "<KEY>" --json` 登记，告诉用户在 APP 中确认并填写，用户确认后再重试；已声明但缺失的变量直接请用户在 APP 中填写或选择来源。不要读取 `.env`、枚举环境或向用户索取值。
- `run` 报“有多个来源可选”：多个团队都提供了该变量，由人在自己可控 TTY 用 env sources/select/consent/grant 选择和授权；不要替用户选择。
- 包校验、权限或不安全会话错误：停止，不通过 Shell 权限或手动文件操作绕过。

诊断摘要可以包含版本、平台、稳定错误码和 Agent 检测状态；不得包含 Token、密码、钥匙值、团队钥匙或私有存储内容。

## Local Storage 与保护中

Settings → Local Storage 管理非活动账号的本机缓存，与 About → CLI Storage、账号回收站和 CLI 本机 trash 不同。清理前用目标身份自己的记住凭据在线复验；离线、撤权/软删、缺索引、环境文件、未同步或未知内容显示保护中，不让用户删目录绕过。安全缓存先进入隔离区，保留 14 天；仅移动可清理的 skills / projections，钥匙、账号元数据与 deployments 保留。Restore（恢复）遇占位保留双方；Permanently Free（永久释放）单独确认。隔离区不等于账号删除，恢复缓存也不等于待下载内容已经落地。

## 提交反馈

CLI 支持经确认的文字反馈：

```sh
skillhub feedback submit preflight --type "<bug|usage|feature|other>" --content "<text>" --json
skillhub feedback submit apply --type "<same-type>" --content "<same-text>" --operation-id "<uuid>" --plan-digest "<64-hex>" --json
skillhub feedback status --operation-id "<uuid>" --json
```

可选的 `--contact "<text>"` 和 `--include-diagnostics` 必须在 preflight/apply 保持完全一致。预检只返回字数、范围、`operationId` 和 `planDigest`，不回显正文或联系方式。向用户展示提交范围并取得明确确认后，再原样使用两个标识执行 apply。

提交响应中断或返回 `OPERATION_OUTCOME_UNKNOWN` 时，先使用同一 `operationId` 查询；不能换新 id 重投。CLI 不支持图片，需要粘贴/拖入附件时打开 APP 反馈窗口。不要直接调用 Server 或自行上传文件。
