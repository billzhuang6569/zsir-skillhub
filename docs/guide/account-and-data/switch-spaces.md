---
title: 在官方与自部署之间切换
description: 切换服务空间时保留原数据并隔离账号、钥匙与同步状态。
sidebar: { order: 1 }
---

1. 在设置中选择一探官方、仅本机或自部署服务器。
2. 自部署先测试地址并完成登录；官方通过系统浏览器登录；仅本机无需账号。
3. 确认切换，待界面加载目标空间后再操作。

空间隔离账号资料、云库身份、同步状态、整理器、个人钥匙与授权。不同服务器使用同一个邮箱，甚至同一个用户 UUID，也不会合并数据或权限。

同一时刻只有一个活动业务账号。已记住的账号可以切回，失效凭据需要重新登录；切换只在本机执行，不会退出另一台设备。切走时摘除旧账号的托管 Agent 入口，切回时按本设备保存的启用意图恢复，原文件与钥匙保留。运行中的 Agent 需要刷新或重启。

每个空间都有独立的账号工作区和 Guest Space。登录不会认领游客 Skills 或合并游客钥匙；使用 `Import Local Skills` 明确选择要导入的内容。钥匙合并与 Agent 启用状态默认关闭，同名内容保留双方。

## local-storage

在 `Settings → Local Storage` 查看总占用、已核验可清缓存和隔离区占用。当前账号显示 `In use`；游客空间始终受保护，可使用 `Import…` 导入当前账号。

`Move to Quarantine` 只移动通过完整目录审计及目标账号在线验证的缓存，保留 14 天恢复期；它不会立即释放磁盘空间。使用 `Restore` 还原，或在再次确认后使用 `Permanently Free` 永久释放。离线、无凭据、云端已删或撤权、本地 `.env`、未推送 Git、未知文件与未回写投影修改都会阻止清理。展开 `Why?` 查看原因，使用 `Switch to Sync` 切换账号后处理。

清理保留部署配置、钥匙、环境覆盖层、整理数据和账号元数据。切回已清缓存的账号时，已启用的内容显示 `Waiting to download`；同步下载后再按原意图恢复 Agent 入口。

## default-agents

在 `Settings → Agents` 设置 `Default Agents · This Device`：`Library only` 只同步内容，`Auto-enable` 在符合条件的首次下载后启用所选已安装 Agent。此策略只属于本设备，不同步到另一台电脑；手动停用的 Skill 不会被后续同步重新打开。`My Agents` 和 Skill 卡片共用同一份部署意图。

CLI 在 APP 未运行时可用 `skillhub server use official`、`skillhub server use local` 或 `skillhub server use https://skills.example.com`；它只切换为目标游客，不登录、不跨空间复制资产。APP 运行时请从设置页切换。`auth status`、`status` 等只读命令不会启动工作区迁移；需要恢复未完成的身份转换时会提示先打开 APP。

实例换地址时用 APP 的身份验证和「改用新地址」流程；不能仅凭相同邮箱或服务器声称的 ID 合并空间。见 [连接说明](../self-host/connect-app.md) 与 [迁移当前范围](migrate-skills.md)。
