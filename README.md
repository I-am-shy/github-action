# github-action
用于测试 github action 的仓库

## PR 文本审核

`.github/workflows/pr.yml` 会在目标分支为 `main` 的 pull request（PR）创建、更新、重新打开或从草稿转为可审核状态时调用 agent-review 服务，审核新增或修改的文本，并发表为 PR 评论。

- 工作流仅监控 `.md` 和 `.mdx` 文件变更。
- 服务根地址默认为 `https://local.shyshi.top` 。可在仓库变量 `REVIEW_SERVICE_URL` 中配置其他地址，工作流会调用该地址的 `/review` 接口。
- 如果服务开启鉴权，需要在仓库 Secrets 中添加 `REVIEW_API_TOKEN` 。
- 评论通过 `<!-- agent-review -->` 标记识别。同一 PR 再次触发时，工作流会更新已有评论，不会重复创建。
- 当前工作流使用 `pull_request` 事件，适用于同一仓库分支发起的 PR。来自 fork 的 PR 仅获得只读的 `GITHUB_TOKEN` ，无法写入评论。如需支持 fork PR，可改用 `pull_request_target` ，并确保仅检出 base 提交、通过 GitHub REST 接口读取差异。
