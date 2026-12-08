# Bash 输出去色与退出状态说明需求卡

2026-12-08 · 方案已确认

## 1. 需求理解与技术方案

**需求理解**

模型用 `bash` 跑测试、搜索或比较文件时，SI 回传去掉终端颜色码的输出，并在真实退出码或信号旁补一句能确定或有依据的解释。例如，单条 `grep` 返回 `1` 表示未找到匹配项，单条 `diff` 返回 `1` 表示文件有差异。后台命令通过 `process log` 返回去色后的日志，通过 `process status` 查询退出状态及说明。

**技术方案**

- **启动时减少颜色输出。** 前台和后台 Bash 都在子进程的环境变量副本中设置 `NO_COLOR=1`，去掉继承的 `FORCE_COLOR`，避免它覆盖去色设置。支持此约定的程序会默认输出纯文本。 [NO_COLOR 约定](https://no-color.org/) · [Node.js 环境变量说明](https://nodejs.org/api/cli.html#force_color1-2-3)
- **前台把两路输出直接写入同一个临时文件。** Bash 的标准输出和标准错误按实际写入顺序留在文件中。命令结束、超时或取消后，SI 读取已捕获的内容。 [SI 前台文件捕获](../../../packages/coding-agent/src/tool-runtime.ts#L341)
- **参考 Hermes，在回传前清理残留颜色码。** 前台命令结束后分块读取捕获文件，清理后的内容用于预览、扩展和归档。后台在日志进入缓存前清理。颜色码跨越读取块时等下一块补齐，保留中文、换行、制表符和字面文本 `\x1b`。前台长日志多一次磁盘扫描，内存用量保持有界。清理失败时保留真实结束状态，并说明输出处理失败。 [Hermes 回传前去色](../../../hermes/tools/terminal_tool_result.py#L245) · [Pi 分块清理](../../../pi/packages/coding-agent/src/core/bash-executor.ts#L75) · [SI 长结果回传](../../../packages/coding-agent/src/tool-result-retention.ts#L111)
- **取舍已确认，前台优先保留两路输出的写入顺序。** 两路写入同一文件后，SI 只看到合并后的字节。比如标准输出写 `ESC[3`，标准错误插入普通数字 `1`，标准输出再写 `m`，文件里是完整的 `ESC[31m`。去色会把整段一起去掉，包括插入的 `1`。接受这种跨流碰撞下的误删风险，保留无法匹配为完整颜色序列的片段。
- **根据结束状态生成说明。** 参考 Hermes，由 SI 用命令名和退出码查表。退出码 `1` 的说明只适用于能明确识别的单条命令。管道、命令链及未知命令返回 `1` 时直接显示 `退出码 1`。真实信号可直接说明，`137` 和 `139` 这样的数字只提供线索。超时、用户取消和服务关闭优先显示 SI 已知的停止原因。前台工具的成功、失败和中止仍由实际执行状态决定。 [Hermes 退出码解释](../../../hermes/tools/terminal_tool_result.py#L108) · [Bash 退出状态约定](https://www.gnu.org/software/bash/manual/html_node/Exit-Status.html)

| 得到的状态 | 回传说明 |
| --- | --- |
| 单条 `grep` 或 `rg` 返回 `1` | 退出码 1（未找到匹配项） |
| 单条 `diff` 返回 `1` | 退出码 1（文件有差异） |
| 返回 `126` 或 `127` | 通常表示命令无法执行或找不到命令，分别保留原退出码 |
| 直接收到 `SIGKILL` 或 `SIGSEGV` | 进程被强制终止，或因访问无效内存而崩溃，分别保留信号名 |
| 只收到 `137` 或 `139` | 可能被 `SIGKILL` 终止或发生 `SIGSEGV`。内存不足是 `SIGKILL` 的可能原因之一，程序也可能主动返回这些数字 |

## 2. 流程与模块变更

模型发起普通 `bash` 调用。前台命令结束后回传清理后的输出和结束状态，后台命令先返回任务编号，再按需查询日志或状态。

```mermaid
sequenceDiagram
    participant Model as 模型
    participant Runtime as 工具运行时
    participant Bash as Bash 子进程
    participant Capture as 前台临时文件
    Model->>Runtime: 提交命令和运行方式
    Runtime->>Bash: 带去色设置启动
    alt 前台运行
        Bash->>Capture: 两路输出按写入顺序落盘
        Bash-->>Runtime: 退出码或信号
        Runtime->>Capture: 分块读取已捕获的输出
        Runtime->>Runtime: 清理颜色码，生成状态说明或停止原因
        Runtime-->>Model: 经现有结果流程回填输出和状态
    else 后台运行
        Runtime-->>Model: 返回任务编号
        Bash-->>Runtime: 分块输出
        Runtime->>Runtime: 清理并缓存已收到的日志
        Model->>Runtime: 按编号查询日志
        Runtime-->>Model: 返回去色后的日志
        Bash-->>Runtime: 退出码或信号
        Runtime->>Runtime: 记录结束状态和说明或停止原因
        Model->>Runtime: 按编号查询状态
        Runtime-->>Model: 返回结束状态及说明
    end
```

### Coding Agent 工具运行时

`tool-runtime.ts` 负责启动 Bash、采集输出及解释结束状态。普通 Bash 的前台路径也覆盖 Code Mode 中的 `tools.bash`。后台自然结束时，`process status` 可在已有的 `reason` 字段附上说明，同时提供实际 `exitCode` 和 `signal`。计划模式的同名工具通过专用环境直接执行只读 Git，本卡覆盖普通 Bash 的执行路径。 [SI 普通 Bash 与只读 Git](../../../packages/coding-agent/src/tools.ts#L199) · [SI 后台状态](../../../packages/coding-agent/src/tool-runtime.ts#L438)

## 3. 测试用例

### Bash 默认去色，强制输出的颜色码也会清理

- **类型** 更新本地工具测试，运行真实 Bash 子进程。
- **目的** 核对默认环境与清理输出各自生效。
- **怎么测** 在父环境带 `FORCE_COLOR` 时，检查子进程看到 `NO_COLOR=1` 且继承的 `FORCE_COLOR` 已移除。让命令向标准输出和标准错误各写一段带颜色的文本，核对实际颜色码消失，中文、换行、制表符和字面文本 `\x1b` 完整保留。 [现有 Bash 输出测试](../../../packages/coding-agent/test/tool-execution.test.ts#L260)

### 前台保留两路输出的写入顺序

- **类型** 更新本地工具测试，运行真实 Bash 子进程。
- **目的** 核对合并日志的写入顺序和已确认的跨流去色边界。
- **怎么测** 依次向标准输出写 `A`、标准错误写 `B`、标准输出写 `C`，核对回传正文是 `ABC`。再按同样的两路交错顺序写实际的 `ESC[3`、字面数字 `1` 和 `m正文`，核对回传正文是 `正文`，因为合并后的 `ESC[31m` 会整体被清理。

### 长输出的预览、扩展输入和归档回读使用同一份去色内容

- **类型** 更新受控会话集成测试，执行真实 Bash。
- **目的** 覆盖会从捕获文件重新读取的路径和跨块颜色码。
- **怎么测** 生成触发归档的彩色长日志，让一段颜色码在捕获文件中的字节连续，但跨越两次读取的边界。分别在有结果扩展和无结果扩展时核对模型下一轮收到的预览和 `read` 回读的归档，同时检查扩展输入。核对完整颜色码已清除，以及普通文字、真实退出状态、现有长度限制和调用编号均符合预期。 [现有扩展和归档测试](../../../packages/coding-agent/test/bash-extension-output.test.ts#L61)

### 相同退出码按命令解释，信号说明体现确定程度

- **类型** 更新本地工具测试。
- **目的** 核对解释与实际执行事实一致。
- **怎么测** 分别让 `grep`、`rg` 无匹配，让 `diff` 发现差异，再运行 `false && grep …` 和 `exit 1`。核对退出码都为 `1`，命令专属说明只出现在可识别的单条命令上。检查 `126`、`127` 和 `139` 的提示，再用 `exit 137` 和收到 `SIGKILL` 的测试子进程核对数值推测与真实信号。成功、未知退出码及非零时的失败标记一并回归。

### 后台日志、退出说明和停止原因可按任务编号查询

- **类型** 更新本地工具集成测试，复跑中止和计划模式用例。
- **目的** 核对后台回传及不同结束路径。
- **怎么测** 启动后台 Bash，核对启动时的去色设置、`process log` 返回的纯文本，以及自然结束后 `process status` 返回的真实退出状态和说明。分别触发前台超时和主动中止、后台超时和主动停止，核对已收集输出和实际停止原因。复跑计划模式只读 Git 的限制。 [现有前台超时测试](../../../packages/coding-agent/test/tool-execution.test.ts#L270) · [现有后台状态测试](../../../packages/coding-agent/test/tool-execution.test.ts#L340)

实现后先运行 `coding-agent` 包测试，再用受控模型从正常会话入口核对回填。 [项目校验命令](../../../docs/development.md#校验)
