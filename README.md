# pi-agentao

这个仓库并置两套上游源码，用于评估和实施 pi 的长期记忆、动态召回、安全策略与 LLM self-judge 改造：

- `pi/`：`@earendil-works/pi-coding-agent` 1.5.2 完整 monorepo。
- `agentao/`：Agentao 的 Python 实现与测试，作为算法和行为参考。
- `scripts/sync-turn.mjs`：按 Kimi Code turn 同步代码快照和脱敏对话记录。

## 按 turn 同步到 GitHub

### 同步什么

Kimi Code 的 `Stop` 钩子在每轮对话完成后调用 `scripts/sync-turn.mjs`。脚本会：

1. 从当前会话的 `transcript_path` 提取各 turn 的用户消息和助手最终可见回复。
2. 脱敏后写入 `sync/sessions/<session-id>/turns/`：
   - `turn-000000.json`：机器可读记录。
   - `turn-000000.md`：方便阅读的记录。
3. 将仓库中所有未被忽略的代码修改与这些记录一起提交。
4. 提交信息使用 `chore(sync): turn <turn-id>`，然后推送到 `origin` 的当前分支。

第一次运行会从当前 transcript 回补已有 turn，因此不仅能同步配置之后的新对话。重复同步同一个 turn 不会产生重复提交。

### 明确不同步什么

脚本不会复制原始 `wire.jsonl`，也不会保存：

- 系统提示、开发者指令和内部思考；
- 工具参数、工具结果、诊断日志；
- `~/.kimi-code/`、Kimi 登录凭据和会话索引；
- 被 `.gitignore` 排除的凭据文件、数据库和运行时文件。

用户消息和助手回复会经过常见 API Key、GitHub Token、AWS Key、JWT、私钥及密码赋值模式的脱敏。**脱敏不可能识别所有秘密，不要把它当作安全保证。**

这个仓库目前是 Public。同步后的用户消息、助手回复和代码对所有人都可见；推送后再删除文件，也不能保证公开历史被彻底清除。涉及客户资料、生产地址、未公开漏洞或任何凭据时，不应使用这个公开同步流程。

### 这不是 Kimi 内部会话恢复

其他终端可以通过 `git pull` 获得代码和可读对话记录，但这些 JSON/Markdown 文件不是 Kimi 的官方会话备份格式，不能直接恢复内部会话状态。

在新终端继续工作时，可以阅读最近的 turn Markdown，把必要背景提供给新会话。需要原样继续内部会话时，仍应回到原机器和原工作区。

## 启用自动同步

要求：Node.js 22、Git，以及已经配置好的 GitHub 推送凭据。

Kimi Code 的钩子只支持用户级配置，不能随仓库自动安装。在每台需要自动上传的机器上，将下面内容加入 `$KIMI_CODE_HOME/config.toml`；未设置 `KIMI_CODE_HOME` 时通常是 `~/.kimi-code/config.toml`：

```toml
[[hooks]]
event = "Stop"
command = "node /absolute/path/to/pi-agentao/scripts/sync-turn.mjs"
timeout = 120
```

把命令中的路径替换为当前机器上的实际检出路径。保存后执行 `/reload`，或者启动新会话。

脚本以自身所在位置确定仓库，因此即使 Kimi 工作区是仓库的父目录，也会同步这个仓库。可以通过 `TURN_SYNC_REMOTE` 修改远端名称，默认是 `origin`。

### 另一台终端

```bash
git clone https://github.com/LEPZHANG/pi-agentao.git
cd pi-agentao
```

已有检出时：

```bash
git pull
```

对话记录在 `sync/sessions/` 下。若另一台终端也要继续自动上传，需要在该机器上单独配置同一个 `Stop` 钩子，并使用该机器的实际脚本路径。

## 使用注意

- 脚本会提交仓库内所有未被忽略的修改，包括已经暂存的修改。它适合单用户同步，不适合多个会话同时在同一检出中开发。
- 脚本不会自动 `pull`、`rebase`、强推或解决冲突。远端已有新提交时，推送会失败；先手动 `git pull` 并处理冲突，后续 turn 会再次尝试推送。
- 钩子失败采用 fail-open，不会阻断对话。错误会输出到钩子日志或会话警告中。
- 不自动同步 Git 忽略文件、本地数据库、Kimi 配置和凭据。
- 如果只需要代码同步、不需要对话记录，应移除这个钩子，改用普通 Git 提交和推送。

## 验证

```bash
node --check scripts/sync-turn.mjs
node --test scripts/sync-turn.test.mjs
```

测试覆盖常见凭据脱敏、turn 提取、代码与 turn 快照提交推送、第二个克隆读取，以及重复执行的幂等性。测试使用临时本地 Git 远端，不访问真实 GitHub 仓库。

钩子格式参考：[Kimi Code Hooks](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/hooks.html)。会话存储参考：[Sessions and context](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/sessions.html)。
