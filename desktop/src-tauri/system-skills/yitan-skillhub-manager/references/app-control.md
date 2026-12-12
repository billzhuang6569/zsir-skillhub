# APP 控制

先用 status 的 distribution、capabilities、desktopAvailable 分流。只有 Desktop 模式且 desktopAvailable 为 true 时，本 reference 才适用；Standalone 的管理、登录、同步、发布和钥匙操作走纯 CLI，不要求 APP。APP 控制只操作已经安装的 SkillHub APP，不处理下载安装。当前公开命令是：

```sh
skillhub app open --json
```

1. 使用它打开或聚焦 APP；`app open` 不承诺导航到某个设置页或 Skill。
2. 只接受该固定动作；不要把用户文本当作 URL、文件路径、Shell 参数或深链。
3. 命令不可用或失败时，请用户手动打开 APP；不要猜应用名称、bundle id、可执行路径或注册表位置。

钥匙首填、来源选择与授权可由人在自己可控终端完成，见 [credentials-runtime.md](credentials-runtime.md)。登录由人在可信终端运行 auth login，组件修复用 manager repair；APP 更新安装与图片反馈才需要桌面界面。明确告诉用户要手动打开的页面，不能声称已自动完成未返回成功的导航。
