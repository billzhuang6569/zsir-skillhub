---
title: Linux 命令行安装与卸载
description: 普通用户安装、升级、回滚和卸载独立 GNU Linux CLI。
sidebar: { order: 5 }
---

## 安装前

支持 GNU Linux x86_64 / aarch64，二进制要求 glibc 2.17 或更新版本。安装脚本另需 Python 3.8+ 与 OpenSSL 3+；安装后二进制不依赖 Python、Node 或 OpenSSL。Alpine / musl 暂不支持。

先从可信发行渠道取得并验证 `install-cli.sh`，并通过独立可信渠道预置 Ed25519 公钥 PEM 和公钥版本。不要从同一次未经验证的下载中同时信任安装器、公钥和签名。发行管理员需提供真实 manifest 地址和公钥；下列地址及尖括号内容都是占位符，不能直接执行。此页面描述安装工具的操作，不表示正式签名下载渠道已经上线。

## 安装和升级

不需要 root。在终端替换占位符后运行：

```sh
sh ./install-cli.sh \
  --manifest https://skills.example.com/cli/<版本目录>/manifest.json \
  --public-key <已独立验证的公钥PEM文件> \
  --public-key-version <可信公钥版本>
```

默认二进制保存在 `~/.local/share/skillhub-cli/versions/`，入口是 `~/.local/bin/skillhub`。需要时自行把 `~/.local/bin` 加入 PATH，或直接用完整路径运行。脚本不修改 shell 配置。通过 `--install-dir <私有安装目录> --bin-dir <命令目录>` 自定义路径；以后升级、回滚、卸载都传入相同路径。

升级运行同一个命令并指定新 manifest，可显式加 `--upgrade`（要求已有受管安装）。脚本先验证 manifest 签名、架构、glibc、下载长度、摘要、二进制签名和可执行性，再原子切换。签名损坏、错架构、下载断网或校验中断时，当前版本保持可用。默认拒绝降级；确需安装旧版本时加 `--allow-downgrade`。预览渠道需显式加 `--channel preview`。

登录前即可运行 `skillhub manager install --preflight`，选择已检测 Agent 后执行 `skillhub manager install --agent <agent-key> --apply`。不指定 Agent 时只安装系统 Manager 源码与独立运行入口。`manager repair --apply` 可重复修复。Standalone 识别指向当前独立 CLI 的入口，保留安装器拥有的 symlink 与原子切换链，仅维护系统 Manager、Agent 投影及 `yitan-skillhub-runtime`；第三方同名文件仍会阻止覆盖。升级后再次 repair 可更新嵌入 Manager。卸载安装器仍保留这些位于用户数据区的内容。

## 回滚

恢复上一次安装且仍保留在本机的版本，无需网络和公钥参数：

```sh
sh ./install-cli.sh --rollback
```

回滚会保留历史最高版本记录，随后下载旧发行版本仍需显式允许降级。若升级在切换阶段异常退出，下次运行安装器会先恢复事务。

## 卸载

```sh
sh ./install-cli.sh --uninstall
```

只删除本安装器拥有的二进制、许可证、入口与安装记录。保留 `~/.skillhub` 下的技能库、钥匙、空间配置与工作区数据，也不改动其他程序维护的入口或系统 Skill。安装目录中保留空根和并发锁文件。发现用户改写的入口或文件时停止卸载，保留内容供人工检查。

只有确定不再需要全部本机 SkillHub 数据时，才同时传入两个确认开关：

```sh
sh ./install-cli.sh --uninstall --purge-data --confirm-purge-data
```

此操作会永久删除当前用户的 `~/.skillhub`。请先备份需要的技能、钥匙和工作区。
