# dsh-assistant-digest

> DeepSeek Harness (DSH) 插件：模型只读「过程摘要 + 完整结论」。
> Feed the model summaries of past steps, keep the final answer intact.
> 零依赖，纯 Node ESM，不需要构建。

模型只读「过程摘要 + 完整结论」。历史助手消息里的思考内容不再逐字回放、过程长文本压成开头一段；**会话日志保持原文**，界面上的助手消息一个字都不变。

## 效果

长的工具型会话里，「助手消息」经常是 token 大头——每跑一步，前面所有思考都被重发一遍。实测一条 158 条消息 / 67 条助手消息的会话，单次请求省下约 13 万字符（≈7.8 万 token），结论与工具链一字不少。

## 安装（源码手装）

```powershell
# 1. 克隆到插件目录
git clone git@github.com:Vivy661/dsh-assistant-digest.git "$env:USERPROFILE\.dsh\plugins\dsh-assistant-digest"

# 2. 让 profile 找得到它（junction 指向源码目录）
$profile = "$env:USERPROFILE\.dsh\profiles\desktop"
cmd /c mklink /J "$profile\node_modules\dsh-assistant-digest" "$env:USERPROFILE\.dsh\plugins\dsh-assistant-digest"

# 3. 在 profile\cordis.patch.yml 末尾追加挂载行
#    - insert:
#        - id: assistant-digest
#          name: 'dsh-assistant-digest'
```

保存后热重载生效；`Get-Content "$env:USERPROFILE\.dsh\dsh-assistant-digest.jsonl" -Tail 3` 能看到每次请求的压缩记录。

## 改的到底是什么

`Token 统计` 里「助手消息」那一桶，是每次请求都重新发送的**历史**助手输出（含思考）。一轮工具链跑十步，前面的思考就被重发十次。本插件在一次请求的组装点（`Session.deriveMessages()` → `request.messages`）上做三件事：

1. 非最后一条助手消息的 `reasoning` 块整块丢掉（过程不给模型重读）；
2. 它的 `text` 块保留前 `textHeadChars` 个码点，接一行 `…[过程已精简，省略 N 字]`；
3. `tool-call` 块、工具结果、消息数量、角色、顺序**全部原样**，最后一条助手消息（结论 / 当前 tool-call 载体）原样保留。

因此 tool_call 与 tool_result 始终配对，历史可完整回放。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `textHeadChars` | `240` | 过程文本保留的开头码点数；`0` 表示不截断文本（只丢思考） |
| `dropHistoricalReasoning` | `true` | 丢弃非最后一条助手消息的思考块 |
| `keepLastReasoning` | `true` | 最后一条助手消息保留思考（部分路由要求原样回传） |
| `diagnostics` | `true` | 写诊断 JSONL，记录每次请求压缩了多少条、省了多少字符 |
| `diagPath` | `~/.dsh/dsh-assistant-digest.jsonl` | 诊断文件位置 |

参数写在 `C:\Users\Wen\.dsh\profiles\desktop\cordis.patch.yml` 的 `id: assistant-digest` 行下面。改文件即热重载，不用重启。

## 挂载与回滚

挂载行已经在 desktop profile 里：

```yaml
- insert:
    - id: assistant-digest
      name: 'dsh-assistant-digest'
```

- **临时关闭**：把这行的 `config` 改成 `enabled: false`，或整段删掉；插件卸载后 Session 自动回到原生 `deriveMessages()`。
- **回滚文件**：`cordis.patch.yml.bak-20261127-181208-digest`、`package.json.bak-20261127-181208-digest`（同目录）。
- 包在本目录，profile 通过 `node_modules\dsh-assistant-digest` junction 引用。

## 验证

```powershell
# 最近的压缩记录（每行一次请求）
Get-Content "$env:USERPROFILE\.dsh\dsh-assistant-digest.jsonl" -Tail 5
# 单元测试
cd C:\Users\Wen\.dsh\plugins\dsh-assistant-digest; node --test test/*.test.js
```

`digested` = 本次请求压缩了几条历史助手消息，`savedChars` = 相对原文省掉的字符数，`savedTokensApprox` 按 1.7 字符/token 粗估。

## 边界

- 只影响模型输入，不影响 UI transcript、会话日志、`dsh-context` 的统计卡片。
- 原生 replay 元数据（`source.replayState`）在块数变化时会被摘掉，避免适配器报 `block count mismatch`；同一前缀仍然逐字节稳定，KV cache 从第一次压缩处重算一次、之后继续复用。
- 压缩结果按消息对象记忆（WeakMap），同一消息永远给同一个对象；`deriveMessages()` 的冻结输入不受影响。

## 上传 / 更新到 GitHub

`origin` 用 HTTPS，实测可推送。hosts 里 `github.com` 虽指向 `127.0.0.1`，但本机 443 有本地代理在监听，git 的 HTTPS 通路正常。

若某天 HTTPS 报 `CRYPT_E_NO_REVOCATION_CHECK`（schannel 吊销检查失败），两条备选：

```powershell
# 1) 关掉 schannel 吊销检查
git config --global http.schannelCheckRevoke false
# 2) 或改走 SSH（~/.ssh/config 已把 github.com 指到 ssh.github.com:443）
git remote set-url origin git@github.com:Vivy661/dsh-assistant-digest.git
```

```powershell
# 首次：加远端并推送
git remote add origin git@github.com:Vivy661/dsh-assistant-digest.git
git push -u origin main

# 日常更新
cd "$env:USERPROFILE\.dsh\plugins\dsh-assistant-digest"
git add -A
git commit -m "feat: 说明本次改动"
git push
```

改了 `lib/` 后不需要重装：profile 里是 junction 指向源码目录，DSH 热重载即生效。

## License

MIT