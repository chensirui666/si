# Feature 14 SI 插件目录与一键安装改造验收记录

验收日期为 2026-12-03。分支为 `codex/feature14-plugin-directory`，基线为本地 `main` 的 `2bd3682`。真实模型使用 `~/Downloads/.env` 的 DeepSeek 配置，测试账号数据保留在隔离的临时目录。

## 校验结果

生产构建、网页 TypeScript 检查及 `git diff --check` 通过。后端 892 项、网页单元 191 项、Chromium 组件 110 项通过。最终全量网页端到端复跑 87 项通过，31 项因需单独启用的真实环境或测试条件而跳过。Feature 14 的两个真实 DeepSeek 场次、Everything MCP 场次、Chromium 空缓存镜像场次以及 MCP 公开身份文件测试均单独通过。

## 受控验收

| 设计案例 | 核对内容 | 测试入口 |
| --- | --- | --- |
| 01–05 | 目录来源、标准和旧版组件识别、失败提示、跳过无效组件、重复请求共用一次安装 | `plugin-catalog.spec.ts`、`plugin-packages.test.ts`、`webserver.test.ts` |
| 06–09 | 从网页安装和加载 Skill、组件开关互不影响、恢复插件后保留单项开关 | `plugin-catalog.spec.ts`、`webserver.test.ts`、`PluginsPage.browser.test.tsx` |
| 10–12 | 同名个人 Skill 可独立启停、物理文件去重、详情读取、重启保留开关 | `skills.test.ts`、`webserver.test.ts`、`PluginsPage.browser.test.tsx` |
| 13–17 | 取消授权后保留安装、续读原调用、结果未确认时结束原调用、按访问恢复、关闭时取消 | `client.test.ts`、`mcp-manager.test.ts`、`mcp.spec.ts`、`plugin-catalog.spec.ts` |
| 18–20 | 旧 Vercel 迁移、已有服务和授权保留、按服务 ID 卸载、同地址自定义服务继续连接 | `plugin-packages.test.ts`、`plugin-manager.test.ts`、`webserver.test.ts` |
| 21–26 | 市场与安装包分步更新、失败保留旧版、手动与启动重试、拒绝迟到结果、换地址后使用新授权绑定 | `plugin-packages.test.ts`、`plugin-manager.test.ts`、`PluginsPage.browser.test.tsx` |
| 27 | 准备浏览器的确认、失败后的重试与会话隔离 | `browser-mcp.test.ts`、`feature14-browser.spec.ts`、`feature14-browser-lifecycle.spec.ts` |
| 30–31 | GitHub App 固定回调、PKCE、换码、续期、取消及拒绝迟到回调 | `oauth.test.ts`、`mcp-manager.test.ts`，使用受控厂商端点 |

## 真实包、模型和浏览器

- Superpowers 6.3.0 从 OpenAI 固定提交 `981b02c0c44058b595f3b4180002c3ae3c806d40` 安装。网页聊天加载了 `systematic-debugging`，DeepSeek Flash 按加载的正文给出了正确回答。
- Vercel 0.21.4 从同一提交真实下载。发现 53 个有效 Skill，包括 `vercel-cli`，登记的 MCP 地址为 `https://mcp.vercel.com/`，同时识别了一个连接器引用。SI 的公开 OAuth 客户端身份文件可访问。
- GitHub、Notion、Linear、Sentry、Cloudflare、ClickUp、Supabase、Stripe 使用同一固定提交的实际包文件验证组件。网络截断整仓归档后，验收将完整的目标子树单独打包交给安装器。GitHub 解析至只读 Issues 端点。Supabase 保留 `read_only=true`。
- 浏览器操控、GitLab.com 与 Atlassian v2 的随包版本均经统一入口校验。2026-12-04 复验从空配置打开官方插件页，三个插件均从 `SI-plugin` 的固定提交下载并安装。安装记录的提交和落盘的清单、MCP 配置、图标均已核对。 [发布提交](https://github.com/chensirui666/SI-plugin/commit/a108b5e8775bd2e23d923b5d25ecfb77e7177796)
- Chromium 冷启动使用空缓存与「准备浏览器」确认实际下载安装。官方 CDN 直连发生 TLS 断流，复测从临时本机镜像获取已校验的 Chrome for Testing 159.0.8154.6 与 FFmpeg 压缩包，固定使用 `@playwright/mcp@0.0.86`。受控模型通过网页实际复现 `SAVE_FAILED`，修改、点击和读回 `SAVED_OK`。
- 复用本机 Chrome 的真实模型场次也通过。DeepSeek Flash 通过浏览器工具实际复现、修改和读回 `SAVED_OK`，验收按工具调用 ID 核对相应结果。
- 上游 Everything MCP 2.4.0 也通过单独的网页端到端测试。SI 真实启动本机服务、调用 `echo` 并回填结果，第二个标签页删除服务后保留已有聊天记录。

## 本轮跳过的真实厂商联调

按本轮确认，先跳过需要真实账号登录和测试对象的厂商验收。

- 案例 28 需要有权限的 Vercel 测试账号和已知部署，核对 `get_deployment` 返回。
- 案例 29 需要对应厂商的测试账号和已知对象。当前证据覆盖各发布包和可发现组件。
- 案例 30–31 需要 SI MCP GitHub App 的服务端客户端配置、已获授权的测试仓库及参测人员。当前测试 dotenv 没有 GitHub App 的客户端配置。
- 首次认证以验收用例中的服务详情入口为准。安装后从相应服务打开 SI 连接操作，用户点击「登录」后进入厂商授权页。
