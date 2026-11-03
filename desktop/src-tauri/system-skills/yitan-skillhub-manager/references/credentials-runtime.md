# 钥匙与安全运行

钥匙是 API Key、Token 等凭据。输出目录和模型选择等普通配置由 Skill 自己处理。通常只讨论变量名、用途和状态，不主动索取实际值，不读取私有库。用户明确提供值并同意保存时，只通过下方 `env set` 的标准输入代存。不得展示、转述值，或把值写入文件、日志、Skill 内容和 CLI 参数。

## 查看当前需求

```sh
skillhub env status --skill-id "<local-skill-id>" --json
skillhub env status --json
```

`<local-skill-id>` 原样取自 `skillhub skill list --json` 或 `skill show` 的 `id`，不要用显示名或 Server 编号代替。按 `appLocation` 中的 Skill 编号定位到 APP 中该 Skill 的钥匙页签。

只有当前 Skill 内容中确认过的需求才能使用钥匙。自动发现、导入发现、手动记录和运行报错都只是待确认建议；添加一把同名钥匙不能代替补声明。`declaration.state` 分别表示：

| 状态 | 对用户说明 |
| --- | --- |
| `declared` | 已确认需要哪些钥匙，再查看每项状态 |
| `declared_empty` | 作者确认不需要钥匙 |
| `undeclared` | 尚未确认需要哪些钥匙，不能说“不需要钥匙” |
| `invalid` | 需求说明有误，请作者修正 |

每项 `state` 为 `configured` 时说“已配置”；`missing` 时说“未配置，需要填写 N 把钥匙”；`needs_choice` 时说“需要选择用哪把钥匙”；`needs_consent` 时说“待允许，请在 APP 确认”。可以说明候选是“你的钥匙”或“XX 团队的钥匙”，不要把已配置说成“正在使用”，也不代表服务已经验证它有效。

没有选择或使用同意时，请用户在 APP 中选择或允许，不自行挑选，不尝试通过 CLI 绕过。未配置的变量不注入；程序照常启动，其他已配置变量不受影响。已有选择失效时保留原因，不自动换另一把，不自动重试付费任务。状态查看不会替用户保存选择。

`ok: true` 仍须检查 `data.complete`；为 `false` 时，`data.skipped` 中的 Skill 未能查询，不能当成缺钥匙。`VALIDATION_FAILED` / `NOT_FOUND` 是查询失败，报告脱敏原因并引导在 APP 检查，不改读其他目录或凭据文件。

`viaKey` 表示这个声明名由库中另一名字的别名匹配提供；`variant` / `label` 表示当前候选的变体编号与标签（例如“公司”），按返回的准确对象与标签解释，不按名字猜测等价关系。状态查询不证明服务接受凭据。

`env status` 与 `skillhub run` 独立检查：状态失败不代表值丢失，也不能单凭它断言 run 成败；实际运行以程序输出为准。`NOT_FOUND` 既可能是受管目录不存在，也可能是目录存在但缺少 `.skillhub.json`；提示用户在 APP 检查本地 Skill，不改读其他目录。

## 上传或发布前确认

上传、保存发布版本或分享前，核对当前内容的需求说明。没有确认声明，或代码与声明出现变化时，结合发现的变量名询问：

> 这个 Skill 是否需要钥匙？我发现可能需要 FAL_KEY。请确认变量名和用途；实际值可以稍后在 SkillHub 填写，不需要发给我。

已有正确声明不重复询问全部需求；发现新变量只说明“新增需求”，不能说已经使用了某把钥匙。暂不确定时保留未确认状态，不代替用户确认不需要。

用户确认后，只有本人可编辑的 Skill 才补充声明并保存版本：

```sh
skillhub env declare "<local-skill-id>" --key "<KEY>" --description "<用途>" --json
```

旧 `--required` / `--optional` 参数继续兼容，均不阻止缺值运行。确认完全不需要钥匙时，用 `skillhub env declare "<local-skill-id>" --empty --json` 写明确空声明；已有需求时需再次确认全部移除，再加 `--replace`。再次查询状态后继续原上传或发布流程；内容又发生变化时重新核对。上传包只带需求说明，不带实际值。

`NEEDS_AUTHOR_OR_PERSONAL_COPY` 时提供两条指引：“请求作者补充”或“另存为我的 Skill 并补充”。请用户打开该 Skill 的钥匙页，在建议行点击“另存为我的 Skill 并补充”；尚未声明且没有建议时点击“另存为我的 Skill”，再到副本确认需求。请用户阅读说明后亲自确认：副本是自己的 Skill，独立维护，不会自动跟随原版更新、不继承原 Skill 的选择与同意，运行时会直接使用自己的钥匙，不再逐次询问。CLI 和 Manager 不能创建副本，也不能代替用户点击确认；取消、失败或无权复制时保留待处理线索，不能说已配置，不修改团队或商店原版。

## 运行失败怎么处理

| 看到的证据 | 下一步 |
| --- | --- |
| 程序因缺少变量失败，或提示「未配置，未注入」 | 请用户在 APP 该 Skill 的钥匙页添加，再明确继续 |
| `NEEDS_CHOICE` | 请用户选择具体钥匙，不自行选第一把 |
| `<ENV> 待允许，未注入；请在 APP 确认使用` / `NEEDS_CONSENT` | 钥匙已经保存，只缺使用同意；请用户在 APP 允许，不要再次 env set |
| 目标服务明确拒绝当前凭据 | 建议检查、更新或更换当前已选钥匙；不重复创建需求 |
| 网络、超时、限流、额度不足 | 按实际证据说明网络、限流或余额问题，不断言钥匙无效 |
| 未知退出或普通脚本异常 | 报告退出与脱敏证据，保留当前配置，不猜凭据原因 |
| SkillHub 登录或共享权限无法确认 | 登录或联网复核；不能据此断言目标服务拒绝了钥匙 |
| `SOURCE_AMBIGUOUS` | 请在 APP 确定来源或创建个人副本，不合并不同版本的需求 |
| `SOURCE_BASELINE_UNVERIFIED` | 联网后打开该 Skill 详情页一次，再重试；不是要求作者补声明或创建副本 |
| `ENV_CONTENT_CHANGED` | 内容已变化，重新查看新增需求并确认，再明确继续运行 |
| `SERVER_UPGRADE_REQUIRED` | 管理员到当前实例管理的 Server 更新区；普通成员联系管理员，不执行更新 |

发现未声明的缺失变量时，只登记线索：

```sh
skillhub env request --skill-id "<local-skill-id>" --key "<KEY>" --reason "<用途或脱敏原因>" --json
```

重复登记幂等，`alreadyDeclared` 只表示实际内容是否已声明。`--key` 仅允许大写字母、数字和下划线，以大写字母开头；`--reason` 单行且不超过 200 字，不含值或 `KEY=<token>`。这不会读取库中同名值。补声明与填写值是两件事，完成后由用户或 Agent 明确继续。

## 用户明确同意后代存值

只有用户在本次对话里明确提供实际值，并明确同意为指定 Skill 保存时，才使用：

```sh
printf '%s' '<用户明确提供并同意保存的值>' | skillhub env set "<local-skill-id>" --key "<KEY>" --json
```

POSIX Shell 的值用单引号包裹，不用双引号：值中的单引号写成 `'\''`，例如 `a'b` 写成 `'a'\''b'`，避免美元符号、反引号或命令替换被执行。

PowerShell 使用单引号字符串（值中的单引号写成两个单引号）：

Windows PowerShell 5.1 默认以 ASCII 将内容传给原生命令；非 ASCII 值请改用 PowerShell 7，或在 APP 中填写。

```powershell
'<用户明确提供并同意保存的值>' | skillhub env set '<local-skill-id>' --key '<KEY>' --json
```

管道追加的 CRLF 会由 CLI 去掉。不要使用 cmd 的 echo 传值。不得启用命令回显或调试日志，不把值写入临时文件，不通过 `--value` 等参数传值，不读回值，完成后不再提及值；只报告是否保存成功。没有明确同意时，请用户在 APP 该 Skill 的钥匙页添加。会话中的值不是授权读取其他钥匙的依据。

`env set` 创建一把独立的本人钥匙并选给该变量；可编辑 Skill 尚未声明该变量时同时补声明，不能编辑时返回 `NEEDS_AUTHOR_OR_PERSONAL_COPY` 和 APP 定位。不自动建立个人副本、不替用户同意第三方 Skill 使用。云端账号在服务器支持时直接保存到该服务器；仅本机或旧服务器保留本机加密值。缺值或未选择均不阻止程序启动；程序报错后按证据引导，不能擅自重试付费任务。

## 运行入口

只运行用户明确要求、属于此 Skill 的实际程序：

```sh
skillhub run <skill-id> -- <program> [args...]
```

按 Agent 投影生成的固定运行入口执行：macOS 的私有 runtime launcher，Windows 的 `%USERPROFILE%\.skillhub\runtime\bin\skillhub.cmd`。不自行猜路径，不改用其他同名程序。SkillHub 只向目标子进程注入实际声明且已允许的钥匙，不输出 Shell export，不改当前 Shell。直接运行脚本看不到这些变量时，应使用生成的入口，不补读私有存储，不执行 env、printenv 或环境枚举。目标程序输出也不能包含真实值。

`lastRun` 是上次运行诊断，与当前配置状态分开；没有记录时不能制造成功记录。团队共享的钥匙值不能在编辑、复制、快照或发布时复制。CLI 的 `env set` 仅创建本人钥匙并选给指定 Skill；使用同意仍须在 APP 完成。
