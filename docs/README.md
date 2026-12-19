# 项目文档

这里存放项目规范、已定稿的设计、验收记录和运行时提示词。里程碑、待确认的方案、验收标准和实施计划见[项目规划](../planning/README.md)。

- [统一术语表（GLOSSARY）](GLOSSARY.md)
- [开发指南](development.md)
- [浏览项目文件和查看交付物](development.md#查看交付物)
- [文件改动与会话用量](development.md#文件改动与用量)
- [Skill 使用与编写规则](skills.md)
- [创建和使用子 Agent 角色](subagents.md)
- [数据库结构和功能来源](database/README.md)
- [交流与讲解约定](communication.md)
- [视觉设计规范](design.md)
- [界面设计决策](design-decisions.md)
- [设计妥协记录](设计妥协记录.md)
- [systemPrompt（普通任务）](prompts/systemPrompt.md)
- [持续目标提示词](prompts/systemPrompt.md#持续目标提示词)
- [Multi-Agent 提示词与工具说明](prompts/subagents/systemPrompt.md)
- [systemPrompt（生成压缩摘要）](prompts/compaction/systemPrompt.md)
- [content（压缩后续接任务）](prompts/compaction/content.md)

## 里程碑 3

- [个人 Agent 规划](../planning/里程碑3/README.md)
- [第三方应用连接验收](../planning/里程碑3/feature1/feature1-Gmail应用连接验收记录.md)

## 里程碑 2

[进度与功能索引](../planning/里程碑2/README.md)汇总各功能的设计和验收。常用入口包括[多模型验收](../planning/里程碑2/feature1/feature1-多模型供应商与模型切换验收记录.md)、[插件与浏览器设置](development.md#插件与浏览器验证)、[长期记忆验收](../planning/里程碑2/feature6/feature6-长期Memory验收记录.md)、[人机协同验收](../planning/里程碑2/feature10/feature10-人机协同验收记录.md)和[持续目标验收](../planning/里程碑2/feature15/feature15-持续目标验收记录.md)。

## 里程碑 1

| 功能 | 设计 | 验收 |
| --- | --- | --- |
| Feature1 基础聊天页面 | [页面设计](里程碑1/feature1/feature1-基本聊天页面.md)、[视觉改造记录](里程碑1/feature1/feature1-视觉改造记录.md) | [验收记录](里程碑1/feature1/feature1-验收记录.md) |
| Feature2 单会话流式聊天 | [总体设计](里程碑1/feature2/feature2-单会话流式聊天技术设计.md)、[阶段一](里程碑1/feature2/feature2-阶段一-打开授权与订阅.md)、[阶段二](里程碑1/feature2/feature2-阶段二-凭据配置与本地模型发现.md)、[阶段三](里程碑1/feature2/feature2-阶段三-提交生成与实时展示.md) | [验收记录](里程碑1/feature2/feature2-验收记录.md) |
| Feature3 工具定义与调用接收 | [技术设计](里程碑1/feature3/feature3-工具定义与调用接收.md) | [验收记录](里程碑1/feature3/feature3-验收记录.md) |
| Feature4 工作区选择与工具执行 | [技术设计](里程碑1/feature4/feature4-工作区选择与四工具执行.md) | [验收记录](里程碑1/feature4/feature4-验收记录.md) |
| Feature5 停止当前调用 | [技术设计](里程碑1/feature5/feature5-用户停止当前调用技术设计.md) | [验收记录](里程碑1/feature5/feature5-验收记录.md) |
| Feature6 ReAct 循环 | [技术设计](里程碑1/feature6/feature6-ReAct循环技术设计.md)、[设计讨论记录](里程碑1/feature6/feature6-设计讨论记录.md) | [验收记录](里程碑1/feature6/feature6-验收记录.md) |
| Feature7 基础上下文压缩 | [技术设计](里程碑1/feature7/feature7-基础上下文压缩技术设计.md)、[设计讨论记录](里程碑1/feature7/feature7-设计讨论记录.md) | [验收记录](里程碑1/feature7/feature7-验收记录.md) |
