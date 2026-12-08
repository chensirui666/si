# read 行号与长行截断需求卡

2026-12-08 · 方案已确认

## 1. 需求理解与技术方案

**需求理解**

模型根据编译报错、测试失败或 `grep` 结果去查看文件时，`read` 返回文件里的实际行号。遇到几万字的长行，只展示其中一段并标明怎样续读。当页还有额度时，后面的正常行一起返回。结果同时显示文件总行数，让模型知道当前读到了哪里。

**技术方案**

- 采用 DSH 的 `行号: 原文` 格式。每行最多展示 2,000 个 Unicode 码点，空行也有行号。文件末尾的换行符不额外算一行。每次最多返回 2,000 行，整段文本连同行号、截断提示和页脚控制在 50 KiB 内。页脚显示实际返回的行号范围和总行数，后面还有未展示的行时给出下一页的起始行。 [DSH 逐行处理](../../../deepseek-harness/packages/fs/tool-fs/src/read-render.ts#L69) · [DSH 输出格式](../../../deepseek-harness/packages/fs/tool-fs/src/read-render.ts#L172) · [SI 输出上限](../../../packages/coding-agent/src/tool-runtime.ts#L9)
- `offset` 是起始行号，`column` 是起始行内的 UTF-8 字节位置，两者从 1 开始。长行的提示带上同一行的 `offset` 和下一段原文的 `column`，模型直接使用提示中的值。页脚给出的 `offset` 指向第一条尚未展示的行。`grep` 返回的路径、行号和字节列可以直接交给 `read`。Pi 在起始行单独超限时提示用 Bash，SI 用已有的 `column` 支持续读。 [SI 读取参数](../../../packages/coding-agent/src/tools.ts#L13) · [SI 搜索定位](../../../packages/coding-agent/src/local-tools.ts#L409) · [Pi 超长行处理](../../../pi/packages/coding-agent/src/core/tools/read.ts#L318)
- SI 沿用整文件读取和现有的 UTF-8 校验，用读到的文本计算总行数。DSH 会对至少 10 MiB 或大小未知的文件分块读取。此次方案控制返回给模型的体积，SI 读取超大文件的内存开销仍随文件大小增长。长行每次返回的片段更短，读完整条长行会需要更多次续读。 [SI 文本读取](../../../packages/coding-agent/src/local-tools.ts#L142) · [DSH 大文件读取](../../../deepseek-harness/packages/fs/tool-fs/src/read.ts#L140)

例如，用 `offset=300, limit=3` 读取一个 640 行的文件。第 301 行开头的 2,000 个字符都是 ASCII，下面省略了展示片段中的重复内容。

```text
300: const config = loadConfig()
301: const data = "aaa… [长行已截断，续读本行用 offset=301 column=2001]
302: validate(config)

[显示第 300–302 行，共 640 行。下一页用 offset=303]
```

## 2. 流程与模块变更

模型直接调用 `read` 查看普通文本时，本地工具生成带行号的结果，由会话按原调用编号回填并显示在聊天中。

```mermaid
sequenceDiagram
    participant Model as 模型
    participant Session as 会话
    participant Read as 本地 read
    Model->>Session: 提交文件路径和读取范围
    Session->>Read: 通过现有检查后执行读取
    alt 读取成功
        Read->>Read: 计算总行数，给当页内容编号
        opt 遇到长行
            Read->>Read: 保留本行片段和续读位置，继续处理后续行
        end
        Read-->>Session: 返回带行号的内容和分页提示
    else 读取失败或取消
        Read-->>Session: 返回失败或中止结果
    end
    Session-->>Model: 回填与原调用配对的结果
```

- **本地文件工具**负责生成编号、截断提示和页脚。图片按现有方式返回图片内容。归档日志沿用专用分页，便于连续回读并拼接原文。Code Mode 内的 `tools.read` 沿用现有文本格式和分页，供脚本直接处理。 [SI 本地读取](../../../packages/coding-agent/src/local-tools.ts#L142) · [归档分页](../../../packages/coding-agent/src/read-tool-result.ts#L120) · [Code Mode 文本结果](../../../packages/coding-agent/src/codemode.ts#L101)
- **工具说明**交代 `read` 的行号和续读方式。`edit` 的 `oldText` 和 `newText` 说明提醒模型保留原有缩进，省略 `read` 添加的前缀和截断提示。编辑时仍按文件原文匹配，文件里真实存在的 `120: ...` 可以照常编辑。 [SI 工具声明](../../../packages/coding-agent/src/tools.ts#L13) · [SI 编辑匹配](../../../packages/coding-agent/src/edit-file.ts#L190) · [OpenCode 编辑说明](../../../opencode/packages/core/src/tool/plugin/edit.ts#L273)

## 3. 测试用例

### 从指定行读取，行号和总行数正确

- **类型** 更新本地工具测试。
- **目的** 核对定位、空行和文件末尾的计数。
- **怎么测** 从第 300 行读取含空行的 CRLF 文件，核对真实行号、缩进、总行数和下一页位置。另检查空文件显示共 0 行、越界返回错误，以及末尾换行未多算一行。 [现有读取测试](../../../packages/coding-agent/test/tool-execution.test.ts#L39)

### 截短长行后，当页仍能看到后续行

- **类型** 更新本地工具测试。
- **目的** 核对单行截断与整页上限各自生效。
- **怎么测** 分别把超长行放在起始行和中间行，核对它最多展示 2,000 个码点、附有行内续读位置，并在当页仍有额度时返回紧随的正常行。再用多行中文和 2,001 条短行分别触发字节上限和行数上限，核对完整结果体积、实际行数及下一页从首条尚未展示的行开始。 [现有长行测试](../../../packages/coding-agent/test/tool-execution.test.ts#L115)

### `grep` 定位后能按字节列续读

- **类型** 更新本地工具集成测试。
- **目的** 核对搜索与读取使用相同的位置。
- **怎么测** 在混有中文和 emoji 的长行尾部放一个关键词，将 `grep` 返回的参数直接传给 `read`，核对片段从关键词开始。另从行首读取，使用 `limit=1` 和每次返回的字节列连续读取同一行，去掉展示信息后拼接各片段，与整行原文逐字节比对。 [现有续读测试](../../../packages/coding-agent/test/tool-execution.test.ts#L124) · [现有搜索定位测试](../../../packages/coding-agent/test/tool-execution.test.ts#L529)

### 正常会话能查看带行号的结果并按原文编辑

- **类型** 受控端到端测试。
- **目的** 核对网页显示、模型回填及 `edit` 对原文的匹配。
- **怎么测** 用受控模型从正常会话调用 `read`，核对网页工具结果和下一轮请求里的编号、长行标记及后续行。再用文件原文调用 `edit`，核对正确写入，包括原文本身以 `120: ` 开头的情况。 [现有网页读取测试](../../../web/tests/e2e/read-image.spec.ts)

### 已有读取入口和中止行为可继续使用

- **类型** 复跑现有回归测试。
- **目的** 核对 Code Mode、归档、图片和读取中止的兼容性。
- **怎么测** 检查脚本仍收到原有文本格式，归档长行可按原方式完整续读，图片调用返回可用的图片内容，取消读取时返回中止结果。 [Code Mode](../../../packages/coding-agent/test/codemode.test.ts#L172) · [归档读取](../../../packages/coding-agent/test/tool-result-retention.test.ts#L148) · [中止测试](../../../packages/coding-agent/test/local-tools-abort.test.ts)

实现后先跑受影响的包测试，再从正常会话入口验证实际回填和网页结果。真实模型调用如有执行，单独记录。 [开发指南](../../../docs/development.md#校验)
