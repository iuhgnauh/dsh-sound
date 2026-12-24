# dsh-sound

[English](README.md) | 简体中文

DeepSeek Harness 的声音提示插件：当根智能体接受请求、完成、出错或需要你留意时，在 Host 本机播放音频提示。

## 概览

`dsh-sound` 在 DSH Host 本机播放内置合成提示音，无设置界面、无构建步骤、零运行时依赖。已在 macOS 完成端到端验证，对 Windows 和 Linux 提供尽力支持。

## 快速开始

需要 DeepSeek Harness `^0.3.0-alpha.1 || ^0.4.0-alpha.1` 及 Node.js 24.22.3+（26.x 需 26.13.1+）。

| Host 系统 | 支持级别 | 播放要求 |
| --- | --- | --- |
| macOS | 已验证 | 系统内置 `/usr/bin/afplay` |
| Windows | 尽力支持 | 系统内置 Windows PowerShell 与可用音频输出 |
| Linux | 尽力支持 | 可用音频输出，且 `PATH` 中有 `pw-play`、`paplay` 或 `aplay` |

```sh
dsh plugin --profile web add github:iuhgnauh/dsh-sound
# 可按需将 web 替换为 desktop、tui 或其他 profile 名称
```

## 使用

在 DSH 的「插件」页面启用本插件，在普通对话中发送一条短消息并等待回复完成，即可验证声音播放。

## 提示音映射

| 事件 | 音效 |
| --- | --- |
| 根会话接受用户消息 | `loading` |
| 普通回复完成 | `chime` |
| 显式 Goal 完成 | `success` |
| 最终轮次出错 | `error` |
| 提问、审批或执行受阻 | `bloom` |

子代理会话、取消轮次以及达到 `max-tokens` 的轮次保持静音。当 Goal 仍在进行、已暂停或受阻时，完成提示也会保持静音；该 Goal 完成时播放 `success`，而不是 `chime`。

## 限制与说明

- **仅宿主本机播放**：在运行 DSH Host 的机器上发声，不在远程浏览器中播放。
- **仅声音提示**：不显示系统通知，也不提供音量滑块。
- **并发与超时上限**：同时最多播放 4 个提示音，单个播放器超过 10 秒自动停止，超出上限的提示会被跳过。
- **完成条件检查**：完成提示依赖根智能体 idle 状态、Goal 和子智能体树检查；Goal 进行中/暂停/受阻或任一检查不可用时保持静音。
- **平台覆盖**：macOS 已验证真实音频播放；Windows 与 Linux 为尽力支持，未接入实体音频硬件持续回归测试。

## 相关文档

- [插件详情](docs/DETAIL.zh.md)
- [更新日志](CHANGELOG.md)
- [参与贡献](CONTRIBUTING.md)
- [安全策略](SECURITY.md)

## 许可证

插件代码：[MITNC-1.0](LICENSE)（MIT + NO CLAUDE；禁止 Anthropic, PBC 及其关联方、人员和自动化系统以任何形式使用本代码）。随包音效的来源与许可见 [assets/NOTICE.md](assets/NOTICE.md)。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
