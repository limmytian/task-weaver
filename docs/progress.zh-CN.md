# 更正进度

可在项目列表或设置中归档和恢复项目，在需求列表或详情中直接选状态，在任务列表、详情或桌面看板上更正进度。看板支持拖动。

| 对象 | 可执行操作 | 对实际工作的影响 |
| --- | --- | --- |
| 项目 | 有管理权限时可归档或恢复 | 确认框显示待办和未解决的执行数量。归档停止新领取，保留下属内容和历史。恢复后按当前授权调度。 |
| 需求 | 重开已完成需求，更正历史审核或待合并状态 | 子任务、验收结论和仓库证据独立保存。阶段决定须使用最新版本。 |
| 项目任务和个人任务 | 单项或批量修改、重开 | 完成时写入完成时间，重开时清空。依赖未完成时会提示，自动领取仍会等待。 |

已取消的任务和需求保持终态。更正进度不会提交执行结果、代为验收、合并或发布，也不会自动推进父需求。判断是否可以交付时，请查看工作流和实际产物。

## 操作示例

```sh
tw project update "$PROJECT_ID" --status archived --expected-status active
tw project update "$PROJECT_ID" --status active --expected-status archived
tw req update "$REQUIREMENT_ID" --status in_progress --expected-status done
tw task status "$TASK_ID" todo --expected-version 3 --reason "Follow-up needed"
```

本地和远程 MCP 均支持 `tw_projects_status`、`tw_requirements_update` 和 `tw_tasks_status`。可参考[请求示例](progress.md#examples)。恢复项目时请单独提交状态，其他字段在恢复后修改。

目标状态已满足且前置条件仍匹配时返回 `changed: false`。遇到 `progress_changed` 请刷新并核对。遇到 `execution_pending` 请等待完成，或在 Workers 中检查并处理未解决的执行。外部结果不明时先核实再重试。人工项目管理员可通过取消任务解除额度等待。执行凭证不能用进度更正代替自己的执行回执。

## 兼容与回退

无需迁移或转换枚举，历史状态继续可读。回退时同步恢复旧版 API、网页和 CLI，已写入的进度和历史会保留。旧版可能重新执行原有状态顺序限制，恢复自动执行前请核对待处理的阶段决定。
