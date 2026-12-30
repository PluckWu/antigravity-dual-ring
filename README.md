# Antigravity Dual Ring Monitor

本来context-viewer好好的，但是ta现在已经变成一个臃肿不堪的存在。我只想要轻量，极致的轻量，轻量到只是对话右上角**只留两个圆环**，一个是额度剩多少，一个是上下文窗口剩多少的插件，

整套代码不到 **100 KB**，零第三方依赖，不改 `app.asar`，零模型上下文 Token 占用。

## 效果预览

悬停在额度环上，查看账号各可用配额池的 5 小时与每周余量、倒计时及本地准确重置时间（点击可立即刷新）；圆环本身直接显示 **5 小时额度剩余**，不足 **50%** 变黄、不足 **20%** 变红：

![配额余量悬停效果](docs/preview-quota.png)

悬停在黑白上下文环上，查看当前对话的上下文窗口剩余比例与精确 Token 用量（切换对话自动跟随）：

![上下文窗口悬停效果](docs/preview-context.png)

## 到底有多轻

- **只留两环，没有多余 UI**：无侧边栏入口、无仪表盘、无弹窗设置页，平时在顶栏安静显示 5 小时额度环（绿 / 黄 / 红预警）与黑白上下文环。
- **全部代码 ~98 KB**：纯 Node.js + 原生 Shadow DOM，无需 `npm install`、无需构建、无本地数据库账本。
- **零侵入、零 Token 消耗**：不修改 `app.asar`，仅通过本地回环 CDP 挂载；后台保活不注册任何 MCP 工具，不占用模型上下文。
- **自动适应主题与分屏**：跟随客户端明暗主题，支持分屏多对话独立计算上下文窗口。

## 安装

Windows PowerShell：

```powershell
git clone --depth=1 https://github.com/PluckWu/antigravity-dual-ring.git "$env:USERPROFILE\.gemini\config\plugins\dual-ring-monitor"
```

克隆后**完全退出 Antigravity 并从桌面或开始菜单快捷方式重新打开**即可生效（插件会自动为快捷方式补齐 `--remote-debugging-port=0`）。

macOS / Linux 克隆到 `~/.gemini/config/plugins/dual-ring-monitor`，并在启动 Antigravity 时加上 `--remote-debugging-port=0`。

## 卸载

Windows 下运行插件目录中的 `uninstall.bat`（自动剥离快捷方式里的启动参数），然后删除 `dual-ring-monitor` 文件夹即可，无任何残留数据。

## 许可

基于 [MIT License](LICENSE) 开源。配额池归组、上下文预算及顶栏挂载思路改编自 [elvisc06/antigravity-context-viewer](https://github.com/elvisc06/antigravity-context-viewer)（MIT License）。
