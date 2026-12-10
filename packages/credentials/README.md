# 本地凭据

管理网页授权签名密钥和模型凭据，两者分别存放、分别校验。阅读顺序：本文件 → `src/index.ts` → `src/credentials.ts` → `src/credential-file.ts` → `test/credentials.test.ts`。

网页签名入口 `loadOrCreateBrowserSecret(filename?: string): Promise<Buffer>` 默认使用 `~/.agent-learning/browser-auth.json`，返回 32 字节密钥；可选文件路径只供临时目录测试隔离，网页不能传入路径。`BrowserAuthFile` 是 `{version: 1, secret: string}`，secret 使用规范、无填充的 base64url。

首次创建使用目录 `0700`、文件 `0600`、跨进程独占锁、锁内重读、同目录随机独占临时文件与原子替换。已有文件直接校验读取，不更新文件时间；宽权限、不可读、坏 JSON/版本/密钥、符号链接和非普通文件都拒绝，不静默修复或换密钥。错误不包含密钥、文件正文或底层异常。

锁记录持有进程的 PID 和创建时间。等待方会自动回收已退出进程留下的锁，以及超过保护期限的旧空锁，并在删除前核对文件身份。签名文件锁最多等待 2 秒，模型凭据锁最多等待 20 秒。坏签名文件需要人工修复，移走签名文件后生成新密钥会使旧 Cookie 失效。

在仓库根安装 workspace 依赖后：

```sh
npm --prefix packages/credentials run build
npm --prefix packages/credentials test
```

测试只使用临时目录，包括真实 Node 子进程并发，不访问默认签名文件。


## 模型凭据

`new Credentials(filename?: string)` 默认使用 `~/.agent-learning/auth.json`，可选路径仅供可信后端和临时目录测试注入。网页不能提供文件路径。公开实例接口：

- `readStatus(providerId)` 返回 `missing`、`configured`、`needs-confirmation` 或带脱敏原因的 `error`，不会返回 Key。
- `readApiKey(providerId)` 每次重读并校验文件，只向后端提供当前 Key；缺失、损坏或不安全权限时抛错，不回退旧缓存。
- `saveApiKey(providerId, key)` 保存或替换指定厂商的 Key，`deleteApiKey(providerId)` 仅删除指定厂商的条目，均在锁内重读并保留其他顶层条目。用 Key 替换现有 OAuth 凭据须显式确认。
- `watch(onChange)` 使用 chokidar 监听目标文件，返回停止函数。覆盖外部新增、原子替换、删除、损坏、修复及文件/目录权限变化；就绪后补查一次，关闭后不再回调。

文件按 Pi 的提供方 ID 保存 API Key 或 OAuth 凭据。通过页面保存的自定义 Key 绑定协议和规范化地址，端点改变后需要重新确认。手工填写的标准 Pi API Key 可以省略端点绑定。OAuth 凭据记录访问令牌、刷新令牌和过期时间。保存只校验本地文件及输入格式。在凭据包之外，pi-ai 也可以按提供方的认证规则使用环境凭据。

模型文件复用上述权限、锁与原子替换规则。坏文件保留并报错，不能直接用保存或删除覆盖修复。模型文件错误不会改写网页签名密钥。`AuthFile` 和 `CredentialStatus` 从包入口导出。测试均使用假 Key 和临时目录，不访问真实用户配置。
