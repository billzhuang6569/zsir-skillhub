# Marketplace

不要直接请求 Server 或下载包；全部通过公开 CLI 获取、校验和安装。

仅本机、一探官方、自部署三种空间都可由用户主动访问官方匿名目录；私服 token 绝不发往官方目录。目录访问不等于登录、账号同步或数据迁移。

## 搜索与查看

```sh
skillhub marketplace search --query "<关键词>" --json
skillhub marketplace search --category "<分类>" --label "<标签>" --agent "<agent-key>" --sort latest --page 1 --page-size 20 --json
skillhub marketplace show "<server-skill-uuid>" --json
```

- 搜索支持 `--query`、`--category`、`--label`、`--agent`、`--sort latest|downloads`、`--page` 和 `--page-size`；只传实际需要的过滤条件。
- 根据关键词、作者和兼容 Agent 展示候选，避免仅凭同名自动选择。
- 公开搜索和查看可以在 Guest 状态使用；若 CLI 返回需要账号，以其错误码为准。
- 安装前展示 Server 当前批准的版本、来源、兼容性和本地冲突；不要虚构历史版本选择能力。

## 安装与更新

```sh
skillhub marketplace updates --json
skillhub marketplace install "<server-skill-uuid>" --preflight --json
skillhub marketplace install "<server-skill-uuid>" --apply --plan-digest "<64-hex>" --json
```

1. Marketplace 浏览、更新列表和安装都可在 Guest 状态使用。`updates` 将本地固定版本/包哈希与 Server 当前批准包比较；只有 `canUpdate: true` 才进入返回的安装预检命令。
2. 若存在同名、个人修改、来源变化或版本回退，同时按 [installation-conflicts.md](installation-conflicts.md) 处理。
3. 向用户展示预检，并在需要覆盖/冲突决策时取得明确确认。
4. 使用预检返回的计划标识执行，不能把搜索结果中的 URL 当成可信安装源。
5. 执行后重新查询本地版本和投影状态。

下载包只有在 Server/Desktop 安全校验和哈希验证通过后才能安装。失败时保留原安装和个人修改；不要手动解压、替换或重试来源不明的包。

`install` 先把固定包放入当前工作区，后续 Agent 部署受设备默认策略和手动启停意图影响；不能仅凭下载成功声称全部 Agent 可用。包核验不等于投稿、审核或上架。

已有 Marketplace Skill 有本地修改、缺少旧版包哈希或来源不一致时，更新必须停止并保留本地内容。安全更新使用 `marketplace install` 的预检/apply 流程，原固定包进入可恢复备份后才替换。本版不支持指定非当前的 Marketplace 历史包。

## 独立 Catalog 身份与投稿

`skillhub catalog status --json` 只查看官方商店身份，不能当成当前实例登录。由人在可信终端执行 `skillhub catalog login --device` 或 `--no-browser`（本机有浏览器时可省略），再 status 确认。`skillhub catalog logout --json` 只清除商店身份；普通 auth logout 不退出独立商店。自部署 private instance token 绝不发往官方目录。官方空间的作者与 Catalog 用户必须一致；自部署的实例账号与 Catalog 账号分别核验。

```sh
skillhub marketplace submit preflight --skill-id "<source-skill-uuid>" --version-id "<version-uuid>" --client-operation-id "<operation-uuid>" --json
skillhub marketplace submit apply --skill-id "<source-skill-uuid>" --version-id "<version-uuid>" --client-operation-id "<operation-uuid>" --plan-digest "<64-hex>" --json
skillhub marketplace submit status --skill-id "<source-skill-uuid>" --version-id "<version-uuid>" --client-operation-id "<operation-uuid>" --json
skillhub marketplace withdraw preflight --submission-id "<submission-uuid>" --client-operation-id "<operation-uuid>" --json
skillhub marketplace withdraw apply --submission-id "<submission-uuid>" --client-operation-id "<operation-uuid>" --plan-digest "<64-hex>" --json
skillhub marketplace withdraw status --submission-id "<submission-uuid>" --client-operation-id "<operation-uuid>" --json
skillhub marketplace unpublish preflight --skill-id "<official-skill-uuid>" --client-operation-id "<operation-uuid>" --json
skillhub marketplace unpublish apply --skill-id "<official-skill-uuid>" --client-operation-id "<operation-uuid>" --plan-digest "<64-hex>" --json
skillhub marketplace unpublish status --skill-id "<official-skill-uuid>" --client-operation-id "<operation-uuid>" --json
```

投稿可加 `--note <text>`，预检与 apply 必须一致。先 `skill publish` 得到正式版本回执；投稿预检展示来源、Catalog 用户、版本、包摘要，确认后仅发送该固定版本。自部署经 catalog_publish 校验 ZIP 并扫描压缩内容，不转发实例凭据。返回 submitted / under_review 仅代表待审核，approved 且活动 listing 才代表上架；withdraw 只撤销待审稿，unpublish 只下架 listing，已有用户副本保留。发布新版先正式发布新版本，再用新操作 UUID 投稿。

结果未知先以同一操作 ID 查询 status；自部署尚无回执时，只能使用相同原计划 apply 恢复服务端幂等投稿，不能换 UUID。官方投稿无操作回执接口时先读回作者稿件，不能盲投。服务端缺少受限商店接口时停止并提示升级，不改用实例 token、管理员钥匙或直接 HTTP。切换 Catalog 用户后原用户投稿记录不可复用。
