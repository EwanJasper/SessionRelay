# SessionRelay roadmap

## Shipped in v0.7.0

- Retrieve source messages across gaps in sequence numbers and inspect associated files and commits.
- Replace stale notes with a traceable link while keeping the original available for review.
- Filter known system injections from full-text search and prevent compressed history from creating new open questions.

## Next priorities

| Work | How we will check it |
| --- | --- |
| Decision accuracy | Add anonymized examples of suggestions, rejected options and later corrections. Track missed decisions alongside false positives. |
| Project isolation | Exercise project switches across concurrent MCP clients. Check the destination recorded for each note against the intended root. |
| HOP interoperability | Test an exported fixture in an independent reader and document which fields survive a round trip. |

These priorities can change with feedback. No release dates are committed.

## Contributions under discussion

[PR #3](https://github.com/EwanJasper/SessionRelay/pull/3) supplied Windows and capture fixes included in v0.6.0. A shared daemon, a DSH adapter and automatic archival still need separate reviews. The [independently maintained fork](https://github.com/rui08984-dot/SessionRelay) develops DSH integrations. Check its installation instructions and version separately.

[Share an example in issue #5](https://github.com/EwanJasper/SessionRelay/issues/5). Include your version, agent, expected result and a small anonymized excerpt. Remove credentials, private paths and customer data. Please keep full conversation databases private.

## 中文路线图

v0.7.0 支持按真实序号读取会话、追溯文件与提交、标记旧笔记被取代，并减少系统注入和压缩摘要造成的误报。

接下来优先验证三件事。用匿名样本同时检查决策误报与漏报，测试多个 MCP 客户端切换项目时的笔记归属，再用独立读取器验证 HOP 交接包的字段兼容性。具体顺序随反馈调整。

[PR #3](https://github.com/EwanJasper/SessionRelay/pull/3) 的首批 Windows 与采集修复已在 v0.6.0 发布。共享守护进程、DSH 适配和自动归档仍需分别评审。[下游分支](https://github.com/rui08984-dot/SessionRelay) 独立维护 DSH 集成。

欢迎在 [Issue #5](https://github.com/EwanJasper/SessionRelay/issues/5) 提交版本、工具、预期结果和脱敏片段。请勿上传完整记忆库、凭据、私有路径或客户资料。
