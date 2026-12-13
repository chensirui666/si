# 视觉设计规范

v0.2 · SI Web 客户端 · 2026-12-12

本文描述目标外观，尺寸按默认缩放下的 CSS 像素计。源码链接指向现有实现，局部样式可能有差异。功能范围见 [planning](../planning/README.md)。

## 1. 设计语言

用户在暖灰侧栏切换项目和任务，在白色主区阅读回复、检查代码和继续提问。聊天、定时任务、插件和设置都采用紧凑的导航、舒展的正文和近黑色的主要按钮。

- 导航用单色线性图标，当前项与任务状态分开显示。
- 用对齐和留白组织内容。正文平铺，需独立查看或操作的文件、代码和变更各用一个面板。

## 2. 颜色

按用途引用 [styles.css](../web/src/styles.css) 中的 `:root` 变量。侧栏与主区用底色区分，主要文字同色。

| 分类 | 角色 | 色值 | 使用场景 | 变量 |
| --- | --- | --- | --- | --- |
| 品牌与强调 | 主色 | `#1A1A1A` | 主操作底色 | `--primary` |
| 品牌与强调 | 技能强调色 | `#2554C7` | 仅用于[技能前缀](../web/src/components/skill-prefix.ts) | `--skill-prefix-color` |
| 背景与边框 | 白底 | `#FFFFFF` | 阅读区、表单、浮层 | `--background` |
| 背景与边框 | 暖灰底 | `#F7F7F5` | 侧栏、用户消息、代码块、次级区域 | `--surface` |
| 背景与边框 | 交互底色 | `#F0F0EE` | 导航悬停与选中、次要按钮、工具按钮悬停 | `--interaction` |
| 背景与边框 | 浅灰边框 | `#DEDEDB` | 分隔线、面板、聊天输入框、轻描边 | `--border` |
| 背景与边框 | 必要边界 | `#8A8A85` | 靠边界识别的表单字段、焦点提示 | `--control-border` |
| 文字 | 主要文字 | `#1A1A1A` | 标题、正文、输入文字、带下划线的正文链接 | `--foreground` |
| 文字 | 反白 | `#FFFFFF` | 深色按钮上的文字和图标 | `--primary-foreground` |
| 文字 | 次级文字 | `#61666B` | 说明、过程、占位提示、选中行的辅助信息 | `--secondary-text` |
| 文字 | 弱化文字 | `#707070` | 白底或暖灰底上的时间、来源、快捷键 | `--muted-text` |
| 语义 | 成功 | `#167544` | 保存成功、操作完成 | `--success` |
| 语义 | 提醒 | `#805315` | 待回答、达到限制、保存结果未确认 | `--feedback-warning-ink` |
| 语义 | 错误 | `#B42318` | 操作失败、危险操作 | `--error` |

应用标志保留品牌色。[文件类型](../web/src/components/file-preview.css)和[代码增删](../web/src/components/FileDiff.tsx)的颜色只解释内容，增删行同时标出 `+` 和 `−`。品牌色、内容色和技能强调色均不用于导航选中。

## 3. 字体与排版

**字体家族**　[本地字体](../web/src/fonts.css)随应用分发，保留[版权与许可文件](../web/public/fonts/README.md)。

| 角色 | 字体与回退顺序 | 变量 |
| --- | --- | --- |
| 正文、控件、中文欢迎语 | 系统无衬线字体，中文依次回退到苹方、微软雅黑、本地 Noto Sans CJK SC | `--ui-font` |
| 代码与命令 | 系统等宽字体、SF Mono、Menlo、Consolas、本地 Noto Sans Mono CJK SC | `--code-font` |
| 英文欢迎语与英文文字标志 | EB Garamond、系统衬线字体 | `--brand-font` |

**文字层级**　默认字距为 0。只加重标题、选中项和简短重点。下表中的字体变量用于 CSS 的 `font` 属性。

| 角色 | 字号 / 行高 | 字重 | 使用场景 | 代码引用 |
| --- | --- | --- | --- | --- |
| 欢迎语、文字产品名 | 24px / 32px | 400 | 新会话居中标题 | `.new-session-title` |
| 页面标题 | 20px / 28px | 600 | 插件目录与详情等独立页面 | `var(--type-page-title)` |
| 分组标题 | 16px / 24px | 600 | 会话顶栏、内容分组、回复大标题 | `var(--type-section-title)` |
| 正文 | 14px / 24px | 400 | 用户消息、AI 回复、输入草稿 | `var(--type-reading)` |
| 标签 | 14px / 20px | 400，选中或强调用 500 | 导航、字段名、菜单选项 | `var(--type-control)` |
| 按钮与选择框 | 13px / 20px | 400 | 文字颜色随按钮变体变化 | `Button`、`SelectTrigger` |
| 说明与过程 | 13px / 20px | 400 | 关键说明、过程信息用次级文字 | `var(--type-support)` |
| 补充信息 | 12px / 18px | 400 | 时间、来源、快捷键 | `var(--type-detail)` |
| 代码 | 14px / 22px | 400 | 代码块、命令、技术输出 | `var(--type-code)` |

## 4. 布局

| 间距 | 用途 |
| --- | --- |
| 4px | 紧邻标记，如标签与小标记、字段名与说明 |
| 8px | 同组元素，如图标与文字、相邻操作、标签与字段 |
| 12px | 组件内分组，如编辑区与工具栏、连续过程项 |
| 16px | 内容内边距，如聊天输入框、用户消息、代码块。结构化正文段落间距也用此值 |
| 24px | 独立内容块，如相邻消息、内容与操作区 |
| 32px | 不同设置分组或独立内容区域 |
| 48px | 仅用于独立品牌展示区 |

| 区域 | 默认布局 |
| --- | --- |
| [侧栏](../web/src/components/ui/sidebar.tsx) | 左侧宽 260px，主区占剩余空间。工作区下的会话缩进，长标题省略，行尾留给状态和操作 |
| [聊天](../web/src/pages/ChatPage.tsx) | 输入容器在主区居中，最大宽 760px，两侧各留 24px。消息列与输入容器内的文字对齐，用户消息靠右 |
| [插件目录](../web/src/pages/PluginsPage.tsx) | [目录容器](../web/src/pages/plugins.css)最大宽 940px，默认两列。图标、名称和说明左对齐，添加或启停操作靠右。列表与详情用同一应用标志 |
| [定时任务](../web/src/components/ScheduledTasks.tsx) | 侧栏按启用状态分组，名称在上，时间或状态在下，更多操作靠右。空白页突出创建入口，编辑时将重复方式、时间、工作区排成表单行 |
| [设置](../web/src/components/SettingsDialog.tsx) | [弹窗](../web/src/components/ui/dialog.tsx)最大 800 × 600px，左侧分类、右侧内容。每行名称与说明靠左，控件靠右。用标题和留白分组，必要时加细分隔线，避免逐项套卡片 |

## 5. 层级与纵深

| 场景 | 处理方式 |
| --- | --- |
| 常规列表、AI 回复 | 无阴影。消息区白底无框，回复直接排在页面上 |
| 用户消息、[代码块](../web/src/components/markdown/CodeBlock.tsx) | 暖灰底，使用内容内边距 |
| 容器与分隔线 | 1px 浅灰边框 |
| 描边按钮、描边选择框 | 0.5px 浅灰内描边，外部尺寸不变 |
| 聊天输入框 | 白底，固定浅灰边框，阴影 `0 2px 12px rgb(0 0 0 / 4%)` |
| 浮层 | 白底，阴影 `0 8px 24px rgb(0 0 0 / 8%)` |

## 6. 形状与图标

| 对象 | 规则 |
| --- | --- |
| 控件 | 按钮、表单输入、选择框、菜单项与导航行圆角 8px。聊天添加按钮为圆形 |
| 面板 | 独立面板、弹窗、菜单外框、代码块与文件卡圆角 12px。贴屏的全屏面板用直角 |
| 聊天输入框 | 新会话和已有会话的外容器圆角 20px，内部沿用控件圆角 |
| 消息与标签 | 用户消息圆角 16px，短标签可用胶囊形 |
| 图标 | 默认单色线性图标，尺寸 16px，描边 1.5px。首页、定时任务、插件共用一套图标。侧栏用 [SI 标志](../web/public/si-mark.svg)，品牌图形、开关滑块和状态圆点保留原形 |

## 7. 组件

| 默认尺寸 | 使用场景 |
| --- | --- |
| 紧凑 · 高 32px | 单行导航、会话行、设置分类、输入工具栏辅助控件。第二行有说明或状态时随内容增高 |
| 常规 · 高 36px | 常规按钮、发送按钮、单行表单输入和表单选择框。图标按钮宽高相等 |

聊天输入框以光标提示位置。按钮和消息滚动区在 `:focus-visible` 时显示局部高对比小点，消息区标记位置固定。三者聚焦时保持原有边界，不叠加光圈。

### 基础组件 · Button

网页操作统一用 [Button](../web/src/components/ui/button.tsx)。每个操作区只突出当前主要操作。`variant` 与 `size` 均默认为 `default`。

| 场景 | 常态 | 最小调用 |
| --- | --- | --- |
| 发送、保存、创建任务、安装插件 | 主色底、反白文字 | `<Button type="submit">保存</Button>` |
| 查看记录、编辑提供方、取消 | 交互底色、主要文字 | `<Button variant="secondary">取消</Button>` |
| 备选操作、重试 | 白底、内描边、主要文字 | `<Button variant="outline" size="sm">重新检查</Button>` |
| 删除提供方、卸载插件、断开连接、停止后台命令 | 错误色文字，底色 `#FEE2E2` · `--button-danger-bg` | `<Button variant="destructive">卸载</Button>` |
| 复制、关闭、更多 | 透明底 | `<Button variant="ghost" size="icon-sm" aria-label="关闭"><XIcon /></Button>` |

| 变体 | 悬停底色 | 按下底色 |
| --- | --- | --- |
| `default` | `#333333` | 主色 |
| `secondary` | `#E8E8E5` · `--button-secondary-hover` | 浅灰边框色 |
| `outline`、`ghost` | 交互底色 | 浅灰边框色 |
| `destructive` | `#FBD4D4` · `--button-danger-hover` | `#F8CCCC` · `--button-danger-active` |

- 常规按钮左右各留 12px，图文用同组间距。行内操作用紧凑按钮，图标按钮提供可读名称。悬停、按下、忙碌、禁用时保持尺寸和圆角。
- 所有按钮在任何状态下都不显示黑色或近黑色边框、轮廓线或环形阴影。描边按钮沿用浅灰内描边，键盘聚焦沿用高对比小点。主按钮的深色填充保持不变。[D001 · L3–7](design-decisions.md#L3-L7)
- 禁用时独立按钮用暖灰底和弱化文字，透明工具按钮保持透明。阻止操作，取消悬停和按下反馈。
- 设置和插件提交期间禁用重复操作。仅在确认需要用户重试时显示入口，见[重新发送](../web/src/components/SubmissionRetryButton.tsx)。

### 基础组件 · 表单与菜单

| 场景 | 组件与行为 | 最小调用 |
| --- | --- | --- |
| 单行字段、多行任务说明 | [Input](../web/src/components/ui/input.tsx) 和 [Textarea](../web/src/components/ui/textarea.tsx) | `<Input type="time" />`、`<Textarea rows={4} />` |
| 语言、默认权限、任务时间 | [SelectTrigger](../web/src/components/ui/select.tsx) 默认描边，显示当前值，展开后用对勾标出已选项 | `<SelectTrigger><SelectValue /></SelectTrigger>` |
| 插件启停 | [Switch](../web/src/components/ui/switch.tsx) 在列表和详情保持同一状态 | `<Switch checked={active} onCheckedChange={onToggle} />` |
| 更多操作中的删除项 | [DropdownMenuItem](../web/src/components/ui/dropdown-menu.tsx) 用红字，聚焦时显示淡红底 | `<DropdownMenuItem variant="destructive">删除</DropdownMenuItem>` |

### 基础组件 · 状态与反馈

用 [RunStatus](../web/src/components/RunStatus.tsx) 展示运行过程，如 `<RunStatus run={run} />`。结果提示复用 [feedback.tsx](../web/src/components/ui/feedback.tsx) 和[反馈样式](../web/src/components/ui/feedback.css)。

| 情况 | 放在哪里 | 调用示例 |
| --- | --- | --- |
| 保存结果未确认 | 紧邻相关字段或操作，说明尚未确认，提供可用的检查入口 | `<InlineFeedback tone="warning" role="status">保存结果未确认</InlineFeedback>` |
| 局部操作失败 | 原位置显示原因和可用操作 | `<InlineFeedback role="alert">{message}</InlineFeedback>` |
| 整个区域加载失败 | 有旧内容时保留内容并提示，无内容时在区域内显示重试入口 | `<RegionFeedback notice={error} populated={hasData} onRetry={reload} />` |
| 操作已完成 | 简短提示，不遮挡下一步。需要用户处理的问题保留在原位置 | `const showToast = useToast()`，确认后调用 `showToast(message, { tone: 'success' })` |

### 业务组件 · 会话与输入

| 场景 | 结构与交互 |
| --- | --- |
| 导航与[会话列表](../web/src/components/WorkspaceSessionList.tsx) | 悬停时显示交互底色。选中后向辅助技术标明当前项，移开指针仍保留底色和强调字重。选中、展开和任务状态（运行、待回答、失败）分别显示 |
| 工作区标题行 | 悬停整行或键盘聚焦行内按钮时，整行显示交互底色，右侧显示新聊天图标。两个按钮保持透明，悬停和按下时也不单独加框或铺底。点击标题展开或折叠列表，悬停图标提示“新聊天”，点击图标在该工作区打开新会话。触屏常显图标。[D001 · L3–7](design-decisions.md#L3-L7) |
| 新会话 | 显示本地化欢迎语和工作区选择。[背景装饰](../web/src/components/NewChatParticles.tsx)仅用于首页空白会话，遵循系统减少动态效果的偏好，高对比度模式下隐藏 |
| 已有会话 | 保持白色阅读区。顶栏显示会话名，缺省显示“聊天”，不加“本地”标识 |
| [MessageInput](../web/src/components/MessageInput.tsx) | 单独管理草稿。[输入容器](../web/src/components/message-input.css)使用内容内边距，随草稿增高，到上限后内部滚动。工具靠左，模型和发送靠右 |
| 输入工具栏 | [权限](../web/src/components/PermissionPicker.tsx)和推理强度用 `<SelectTrigger variant="ghost"><SelectValue /></SelectTrigger>`。[模型选择器](../web/src/components/ModelPicker.tsx)用透明按钮打开可搜索列表。三者显示当前选择，各自管理键盘操作与焦点 |
| 发送与中止 | 主按钮保持黑底，发送用白色上箭头，中止用白色方块。独立删除或中止图标用红色。浮在正文上方的返回底部按钮用描边样式 |
| 编辑与阅读 | Enter 发送，Shift+Enter 换行。输入区不常驻快捷键提示，发送后保持阅读位置。长代码行只在代码块内横向滚动 |

### 业务组件 · 文件与变更

[消息列表](../web/src/components/MessageList.tsx)将文件名、摘要和操作放在同一面板。[预览](../web/src/components/FilePreviewPanel.tsx)与正文各自滚动。

| 组件 | 结构与交互 | 调用 |
| --- | --- | --- |
| [PresentedFiles](../web/src/components/PresentedFiles.tsx) | 左侧文件图标，中间文件名与说明。点击预览区打开文件，行尾可选操作为打开和定位文件 | `<PresentedFiles files={turn.files} onOpenFile={onOpenFile} onFileAction={onFileAction} />` |
| [FileChangesSummary](../web/src/components/FileChangesSummary.tsx) | 展开后保留文件名和增删信息，长代码在面板内滚动 | `<FileChangesSummary files={changedFiles} onOpenFile={onOpenFile} />` |

## 8. 响应式设计

| 触发条件 | 相对默认布局的变化 |
| --- | --- |
| 视口宽度 ≤ 767px | 设置弹窗改为全屏，分类栏改为横向 |
| 视口宽度 ≤ 600px | 侧栏改为抽屉，聊天区两侧各留 16px，欢迎语字号 / 行高改为 22px / 30px |
| 视口高度 ≤ 500px | 优先收紧聊天区外围留白，保留编辑和发送空间。长草稿在编辑区内滚动 |
| 插件目录内容宽度 < 580px | 两列收为一列，行尾操作保持可见 |
| 触控输入 | 点击范围至少 44 × 44px，优先于桌面紧凑尺寸，图标本身无需放大 |

## 9. 设计约束

- **一致性**　跨页面保持同级导航图标、行高和文字起点一致。发送、创建任务和保存配置等同尺寸按钮的实际高度、文字行高和圆角一致。
- **内容**　界面文案跟随语言设置。用户输入、文件内容和命令保留原文、空格、缩进和空行。说明换行后与名称左对齐，行尾操作保持可达，页面整体不横向滚动。
- **对比度**　文字与底色至少 4.5∶1，必要控件边界至少 3∶1。弱化文字在交互底色上仅为 4.34∶1，改用次级文字。
- **状态**　颜色搭配文字或图标。任务接收、运行和结束以服务端确认为准。等待确认时保留当前内容，不提前显示成功。
- **键盘与焦点**　保留 Tab 导航、键盘滚动和高对比度焦点标记。浏览器通过 `:focus-visible` 决定何时显示焦点。表单字段、选择框和开关保留各自的可见提示。

早期页面的实现与验收见 [Feature1 视觉改造记录](里程碑1/feature1/feature1-视觉改造记录.md)。
