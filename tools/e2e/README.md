# 发布前真实冒烟

手动在真实 DSH 实例上跑，不进 CI。脚本只依赖 `playwright-core` 与系统 Chrome/Chromium，不下载浏览器。

## 用法

```sh
DSH_URL=https://example.com \
DSH_USER=... \
DSH_PASS=... \
DSH_SESSION_ID=session-... \
npm run e2e:smoke
```

必需：`DSH_URL`、`DSH_USER`、`DSH_PASS`。
可选：
- `DSH_SESSION_ID`：直接打开指定会话；列表为空时必须给。
- `DSH_SEND_MESSAGE=1`：真实发一条短消息，验证流式回复（会消耗模型额度）。
- `DSH_UPLOAD=1`：向当前会话上传一个临时小文件（会改变该会话附件，建议用测试会话）。
- `DSH_DOWNLOAD=1`：实际下载工作区第一个文件并校验开始提示。
- `CHROME_PATH`：Chrome/Chromium 路径，默认找常见的 `/usr/bin` 位置。
- `CHROME_NO_SANDBOX=1`：以 root 运行时加 `--no-sandbox`。

## 覆盖

默认流程不修改服务端数据：登录、会话列表、字体设置（切换并恢复）、工作区操作菜单（只打开不执行）、会话页、附件面板与下载面板（不实际下载）、模型面板、审批注入、问答弹层（本地路由桩提交，校验 payload，不写服务端）、320px/暗色/reduced-motion 布局、中英双语、console 与失败响应检查。

`DSH_UPLOAD=1` / `DSH_DOWNLOAD=1` / `DSH_SEND_MESSAGE=1` 才会触发写会话、落盘或消耗模型额度，按需开启。

退出码：`0` 全通过，`1` 有失败，`2` 缺环境或找不到浏览器。
