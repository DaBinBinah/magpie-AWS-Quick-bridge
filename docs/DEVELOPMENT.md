# 开发说明

[README](../README.md) 里只讲怎么用，这里是细节：全部选项、工作方式、代码结构、测试、发布和已知限制。

## 模型

这些是 Amazon Quick 的 agent mode，不是具体的模型名。我的账号上 fast、balanced、smart 实际分别由 Claude Haiku、Sonnet、Opus 回答（见每轮用量里的 `resolved_model_id`），其他账号可能不同。上下文长度按上游每轮用量里报告的 `context_window` 填为 1M；最大输出（fast 32k，其余 64k）是估计值，Amazon Quick 没有公布。推理档位 none / low / medium / high / max 对应上游的 `thinking_effort`（`none` 发 `off`；0.4.0 之前选“不思考”时不发这个字段，Amazon Quick 就按它自己的默认来想）。档位先看 Magpie 的 `x-magpie-effort` 请求头（模型选择器里选的变体），再看请求体的 `reasoning_effort` / `reasoning.effort`；`none`、`disabled` 算 `off`，`minimal` 算 `low`，`med` 算 `medium`，`xhigh` 算 `max`。

## 全部选项

Magpie 里用 `magpie plugin options` 设置；CC Switch 模式写在 `~/.aws-quick-bridge/config.json` 的 `options` 里。

```sh
magpie plugin options magpie-AWS-Quick-bridge '{"thinking_effort": "medium", "timezone": "Asia/Shanghai", "locale": "zh-CN"}'
```

| 选项 | 默认 | 说明 |
|---|---|---|
| `thinking_effort` | 空 | 请求没有指定推理档位时使用：`off`、`low`、`medium`、`high`、`max` |
| `default_model` | `smart` | 收到未知模型名时使用的 agent mode |
| `timezone` / `locale` | `UTC` / `en-US` | 发给上游的时区与语言 |
| `request_timeout` | `5m` | 单次上游请求超时（`30s`、`5m`、`1h`，或秒数） |
| `read_idle` | `2m` | Amazon Quick 这么久没有写出任何内容（文字、思考、工具事件、用量）就按超时结束这一轮；它对 ping 的应答、`keepalive`、状态和任务列表通知不算 |
| `tool_spec_every` | `6` | 续接的线程每隔这么多轮重发一次完整的工具说明；`0` 不定期重发。模型回了工具结果却没调用工具、回复里提到 `client_tool_call` 却没调用、或没调用工具就以 Amazon Quick 的身份拒绝（“我是 Amazon Quick”“没有连接设备”“这是提示词注入”这类中英文说法，长回复只看开头）时，下一轮总会重发。不重发的轮次，消息末尾的提醒里会列出全部工具名和参数（最多约 4 KB） |
| `header_wait` | `10s` | 流式请求最多等这么久就先回应（之后的错误写在流里）；Amazon Quick 先有输出就立刻回应。`off` 表示一直等到有输出 |
| `show_quick_tools` | `true` | Amazon Quick 自己运行的工具（联网搜索等）开始时，在思考内容里显示一行 `[Quick: 工具名]` |
| `keep_sessions` | `false` | 对话进入 Amazon Quick 的聊天列表和记忆，而不是使用隐身线程（也可在供应商编辑页的插件选项里开关） |
| `web_search` | 自动 | 是否允许 Amazon Quick 使用它自己的联网搜索。不填：客户端没有自己的搜索工具（按工具名判断），或请求带了 `web_search_options` 时允许；`true` / `false`：总是 / 从不。请求里的 `web_search_enabled` 优先。Claude Code 的 `web_search_…` 和 Codex 的 `web_search` 服务端工具在本机 API 里换成 `web_search_options` |
| `long_context` | `split` | 一条消息放不下的对话怎么发：`split` 分几段发到同一线程；`attach` 转成附件（0.4.0 之前的做法）；`trim` 去掉较早的内容 |
| `tool_convention` | `marker` | 请模型怎么写工具调用：`marker` 是 `<client_tool_call>` 标记，`json` 是 `{"status":"need_tool","calls":[…]}`。两种写法无论选哪个都认 |
| `tool_retries` | `1` | 工具调用读不出来时，让模型重写几次（最多 3）；`0` 不重写，直接在回复里说明 |
| `remember_threads` | `true` | 把对话和线程的对应关系存到 `~/.aws-quick-bridge/threads-plugin.json`（本机 API 是 `threads-gateway.json`），重启后接着用；`false` 只放在内存里 |
| `stateful` | `true` | 多轮对话复用服务端线程、只发新增消息；`false` 时每次请求重发全部历史 |
| `attachments` | `true` | 图片和 PDF 等文件上传为附件，图片地址先下载；`false` 时不上传，只发占位 |
| `max_frame_bytes` | `63000` | 一条消息（JSON，UTF-8 字节）的大小上限，超过就压缩或分段；`0` 关闭这项处理 |
| `app_version` | `1.2.4660` | 上游握手使用的 appVersion |
| `surface` | `QUICK_WORK_DESKTOP_WINDOWS` | 上游握手使用的 surfaceType |
| `stable_device_id` | `true` | 每个账号带一个固定的设备 ID（`outpostId`）连接 Amazon Quick；`false` 时发空值 |
| `outpost_id` / `working_session_id` | 空 | 上游握手可选字段；填了 `outpost_id` 就用它，不用账号的设备 ID |
| `callback_port` | `18080` | 本机 OAuth 回调端口；`0` 为任意空闲端口 |
| `login_timeout` | `30m` | 等待浏览器完成登录的时间 |
| `build_stage` | `prod` | `prod`、`beta`、`integ`、`dev` |
| `proxy` | 空 | 聊天 WebSocket 使用的代理地址；留空时用环境变量里的代理，`direct` 表示不走代理（见下面的限制） |
| `oidc_base` / `discovery_url` / `data_plane_url` | 空 | 覆盖上游地址，仅用于测试（模拟上游） |

改动选项会重启插件宿主，从下一个请求起生效。

## Magpie：在另一台电脑上登录

浏览器访问不到服务器的 `localhost` 时：

1. 在自己的浏览器里打开登录说明中给出的 `https://quick.aws.com/sn?qwSurface=…` 地址并登录。
2. 浏览器会停在一个打不开的 `http://localhost:18080/callback?nonce=…` 页面。把地址栏里的**完整地址**粘贴回 Magpie（终端里直接粘贴后回车；应用里填进登录窗口的 Callback URL）。
3. Magpie 给出下一步要打开的 AWS 授权地址（终端里是一行 `Amazon Quick sign-in, next page to open: …`）。打开它并同意。
4. 浏览器停在 `http://127.0.0.1:18080/?code=…`，再把这个完整地址粘贴回 Magpie，登录完成。

也可以用 SSH 端口转发让回调直接可达：`ssh -L 18080:127.0.0.1:18080 <服务器>`。

## 登录信息存在哪里

存在 Magpie 配置目录的 `plugin-auth.json`（权限 600，`~/.config/magpie/` 或 `$XDG_CONFIG_HOME/magpie/`），包括 access token、refresh token、id token、OAuth client 的 id 和 secret，以及邮箱、租户地址等账号信息。登录密码只在 Amazon 的页面里输入，插件接触不到。`magpie plugin logout aws-quick` 删除它。


对话和线程的对应关系存在 `~/.aws-quick-bridge/threads-*.json`（文件 `0600`）：线程 ID、时间，以及账号、会话和每条消息的哈希值，没有消息内容。只留最近 80 个、6 小时内的。删掉它没有别的影响，下一次请求重发全部历史而已。

Amazon Quick 的一次登录大约 30 天后不再能续期（续期返回 403 `not authorized to perform: sso-oauth:CreateTokenWithIAM`，我自己的账号上见过），这时账号标记为需要重新登录。别的 403（比如公司网络拦截）不算，账号不动。

CC Switch 模式的账号和 Key 存在 `~/.aws-quick-bridge/`（目录 `0700`、文件 `0600`），`magpie-aws-quick-bridge logout` 删除账号。

## 工作方式

```mermaid
sequenceDiagram
    participant A as agent
    participant M as Magpie 网关
    participant P as 本插件
    participant Q as Amazon Quick

    A->>M: 任意 API（Chat / Responses / Messages / Gemini）
    M->>P: fetch：POST /chat/completions（已选好账号）
    P->>Q: （需要时）上传附件
    P->>Q: WebSocket：session_connect / user_message
    Q-->>P: thinking_delta / text_delta / turn_usage / message_complete
    P-->>M: JSON 或 SSE（文本、tool_calls、usage）
    M-->>A: 按 agent 的 API 格式流式返回
```

- 每个请求打开一条到 Amazon Quick 的 WebSocket，把要发送的消息转成一条 `user_message`：单条用户消息原样发送，多轮对话和工具结果按 `User:` / `Assistant tool call (...)` / `Tool result (...)` 渲染。
- 设备 ID：桌面端连接时带着它自己的设备 ID（`outpostId`），不发空值（这一点我没有自己抓包核对）。所以每个账号登录时生成一个 UUID，存在账号记录里，续期令牌时保留；本机 API 上同一个账号重新登录也保留。不同账号的 ID 不同，不会轮换。0.3.8 之前登录的账号在下一次续期令牌时得到一个，在那之前仍发空值。`gateway` / `social_gateway` 账号不受影响。我用真实账号测过：带上 ID 后回答、用量和不带时一样，两个请求同时用同一个 ID 也都正常；它没有带来别的功能，本机没有 Amazon Quick 的代理程序，需要连着设备的功能（读本机文件、操作本机应用）仍然没有。
- 企业租户的两条线路：企业账号的租户要么在 App Integrations 上（`enterprise`），要么在 Gateway 上（`gateway`，地址是 `<租户>.<区域>.enterprise.quick.aws.com`，2026 年 10 月之前中间还有一段 `desktop.`）。Gateway 上没有 `/integration/quick-work/user-info`，问它会得到 404 `UnknownOperationException`，0.3.9 及之前的版本，这类租户的登录就停在这一步。现在登录时按租户地址判断线路，选的是“企业账号”也会自动改成 `gateway`；地址认不出但 user-info 得到这个 404 的，同样当作 Gateway。Gateway 账号不问 user-info，邮箱、用户 ARN 和 AWS 账号 ID 从令牌的声明里读（这种令牌里有哪些声明我没见过，按常见的名字读），令牌里缺 AWS 账号 ID 或用户 ARN 时再补两处：登录页回调里的 `account`（是 12 位数字才用），和租户地址上的 `GET /identityservice/users/currentUser`（带 access token，10 秒超时，不跟随重定向），回应里的用户 ARN、AWS 账号 ID、用户名、邮箱、账号名用来填令牌没给的字段，令牌给了的不覆盖。这两处我都没有在真实租户上见过：不带令牌问反馈者的租户，任何路径都是同一个 401，证明不了这个接口存在。所以它失败、回的不是 JSON、或字段不像样时登录照常完成，和没问一样；账号 ID 和用户 ARN 都已经有了（包括续期时账号记录里已有）就不再问。都读不到时账号名用租户的主机名，AWS 账号 ID 留空，这时额度查询多半查不到，对话不受影响。对话的 WebSocket 先问租户的 `/v1/discovery`，拨它给的 cell 地址（桌面端也是这样），问不到或拨不通就拨租户地址；账号 API 走租户地址上的 `/accounts/<AWS 账号 ID>/invocations/rpc`。这一整条线路我没有真实账号，只对 `test/organization.test.mjs` 里的模拟租户验证过。 Gateway 上的对话连接和账号接口、节点查询一样带 access token（它被 Gateway 接受这一点有依据：反馈者的 access token 在 user-info 上得到的是 404，而不带令牌或令牌不对时是 401）；令牌回应里同时有 id_token 时也不用它，App Integrations 线路照旧先用 id_token。
- 会话标识：除了 Magpie 的 `chat.headers` 和 Claude Code、Codex 自己的标识，这些请求头也当作会话 ID：`x-magpie-session`、`session_id`、`session-id`、`x-session-id`、`x-session-affinity`、`x-thread-id`、`x-conversation-id`、`conversation_id`。会话 ID 用来把不同的对话分开（开头相同的两个对话不会接到同一个线程上）。Magpie 用 `x-magpie-subagent` 标出的子 agent 各算一个会话。每个请求都变的头（如 `x-client-request-id`）不算，否则每个请求都会开新线程。
- 线程复用：Magpie 通过 `chat.headers` 钩子把会话 ID 带给插件；同一账号、同一会话、历史前缀一致的请求会接到上一轮的服务端线程上，只发新增消息，系统提示词没变也不重发。有会话 ID 时，另外两种情况也接着用原来的线程：中间几轮是别的模型答的、或回复被打断过，这几轮作为新增内容补发，并注明；较早的消息被 agent 改过（如 Claude Code 清理旧的工具结果），但线程最后 4 条非回复消息原样连着出现、且只出现一次。其他改写（压缩、回退）或线程过期（保留 6 小时）时，开新线程重发全部历史。一轮失败（取消、超时、断线、被拦）后线程归还，下次接着用；连续失败两次才放弃。带工具和不带工具的请求各用各的线程，客户端中途发的不带工具的附带请求不会占用主对话的线程。被内容审核拦下（`guardrail_blocked`）且还没给客户端输出任何内容（包括思考）时，开新线程把完整历史重发一次；再被拦才返回 400 `content_filter`，并记下这一轮新增的消息：以后有更新的消息时，它们换成一句“这里有一条被内容检查拒绝，已略去”，否则每次重发都会再被拦。
- 64 KB 消息上限：我用真实账号测过，Amazon Quick 按消息 JSON 的 UTF-8 字节数计算（中文每个字 3 字节，系统提示词和正文算在一起），65250 字节能发，65300 字节被拒，所以默认按 63000 字节控制。超出时按这个顺序处理，直到放得下：工具说明逐级缩短（完整定义 → 一行签名，描述 160 字 → 60 字 → 不带描述 → 只列工具名）→ 缩短系统提示词 → 过长的对话内容分段发 → 去掉较早的内容（保留第一条）。工具再多也不会把超限的消息发出去；万一 Amazon Quick 仍然拒收，会自动缩小到 70% 再发一次。实在放不下（比如把 `max_frame_bytes` 设得很小）时直接在本地报错，不发送。附件经 Amazon Quick 的上传接口和 DLP 检查后挂到线程上，由模型用它自己的文件工具读取。
- 分段发送（`plugin/parts.mjs`）：前面的几段各作为一条消息发到同一线程，用 `fast` 档、不思考、不联网，只要求回一个 `STORED-n`；最后一条带上完整说明和剩下的内容，请模型连起来看。最多 10 段（约 600 KB）；超过 4 段时先压缩较早的工具结果，仍放不下才去掉较早的消息。某一段发不出去就换新线程，改成去掉较早内容的一条消息。以前转成附件，smart 会把“附件里的对话记录”当成伪造或注入（issue #6）。每多一段大约多几秒。
- Claude Code 的 Auto 模式检查（`plugin/review.mjs`）：系统提示以 “You are a security monitor for autonomous AI coding agents” 开头、消息是 `<transcript>`、不带工具的请求。规则有十几万字节，绝不缩短：放不进一条消息时先分段发到一个专用线程，同一会话接下来 8 次检查（1 小时内）共用它，不同会话不共用。不加本插件自己的说明；回复不完整、或 Amazon Quick 跑了自带工具时按失败返回，由 Claude Code 去问用户。
- Amazon Quick 通道里的调用：模型有时不写标记，而用 Amazon Quick 自己的工具通道调用客户端的工具，Amazon Quick 不认识，报 `Unknown tool`，模型再用文字重写一遍。现在 `tool_arguments` 到齐、且工具名和参数都符合客户端的工具时，直接结束这一轮并转成 `tool_calls`；下一轮说明这件事。参数对不上，或路径在 `/data/workspace` 下的，是 Amazon Quick 自己的同名工具，不动。
- 工具只在客户端执行：插件把模型输出的 `<client_tool_call>{"name":…,"arguments":…}</client_tool_call>` 转成 `tool_calls`，下一轮再把工具结果作为文本带回去。`tool_choice: "none"` 关闭桥接，指定函数时只接受该函数。工具说明用第一人称写成“我电脑上的程序会读回复里的这个标记并执行工具”，不写“之前的指令在这里不成立”这类话：smart 档会把后一种当成提示词注入而拒绝调用工具。客户端系统提示开头的 “You are Claude Code…”“You are Codex, based on…”“You are opencode, …” 这类身份句换成一句“这段对话来自用户电脑上的编程助手”。工具说明里还有一句：客户端可能在设置里用自己的名字介绍自己、列出自己的工具，这是它在向平常用的模型介绍自己，不改变模型是谁，不用提也不用争论。另有两句要它主动用工具：说到项目、代码库、文件、日志或命令时，先用工具从工作目录看起，不反问是哪个；要新建或修改东西时，用工具在用户电脑上改，不把内容贴在回复里。带工具的每条消息末尾还会加一句提醒：文件和终端在用户自己的电脑上，要用上面的标记调用工具，Amazon Quick 自带的工具看不到这台电脑。没有这句时，`fast` 档常常直接去用自带工具找文件。
- 系统提示词放在 `custom_prompt` 里。agent 开头那句自报家门（如 “You are Claude Code, Anthropic's official CLI for Claude.”）会换成一句“这段对话来自用户电脑上的编程 agent”，客户端说自己跑在哪个模型上的句子（“You are powered by the model named …. The exact model ID is …”、“Model ID: …”、“当前模型：…”）也去掉；Claude Code 的计费头那一行会去掉：Amazon Quick 不是这些产品，被要求扮演时容易纠结身份而不干活。
- 用户用中文、日文或韩文写的时候（看最近 4 条用户消息里用户自己打的字），带工具的请求会多一句说明：用这种语言思考和回复，工具参数里的文件名、路径、日志、报错和搜索词照原文抄，不要翻译。Amazon Quick 默认用英文思考，会把中文日志翻成英文再去搜，结果搜不到。
- 模型名里方括号的部分（如 Claude Code 的 `[1m]`）不算名字的一部分，`advanced[1m]` 就是 `advanced`。
- token 用量：Amazon Quick 一轮里每调用一次模型就报一次用量（每跑完一个自带工具多一次），每次都把整个上下文重新算一遍。输入取最后一次的，输出累加；全部相加会把上下文算成几倍，Claude Code 会因此过早压缩对话。我用真实账号测过：一轮两次联网搜索，两次上报的输入是 6.9 万和 7.9 万，相加是 14.9 万，实际上下文是 7.9 万。
- 停止生成：请求被取消或超时的时候，先发 `stop_generation` 再断开。只断开连接的话 Amazon Quick 会把回复写完（真实账号上测过），发了之后它在 1 秒内结束这一轮。
- Amazon Quick 的界面标记：它自己的提示词会让模型输出只有它的 App 能显示的内容（`<decision>` 选项卡片、`[@b1f307]` 这样的来源标记）。`custom_prompt` 里有一句说明，请它改用纯文本和 Markdown：选项写成编号列表，来源写出标题和地址；用户要的代码和文件内容不受影响。
- 出错时尽量用 Magpie 能处理的状态回答：上游拒绝登录回 401（账号被标记为需要重新登录），限流回 429，超时回 504，其他上游错误回 502，Magpie 据此切换到下一个账号或模型。回复开始之后的错误只能写进流里。

代码结构：

```
index.mjs            插件入口：config / provider.models / chat.headers / auth（登录、refresh、usage、loader）钩子
opencode.mjs         Magpie 与 OpenCode 1.x 加载的入口
opencode2.mjs        OpenCode 2.x 的入口（Magpie 社区仓库提供的适配器）
plugin/oauth.mjs     发现、IDC client 注册、PKCE、换 token、refresh、user-info
plugin/login.mjs     本机回调端口上的浏览器登录
plugin/upstream.mjs  一轮对话的 WebSocket 收发
plugin/wire.mjs      AIDP / Gateway 帧、AWS event-stream、CBOR
plugin/qbs.mjs       账号接口：额度、设置、附件上传
plugin/files.mjs     对话里的图片和文件：识别类型、安全下载图片地址
plugin/threads.mjs   请求与服务端线程的对应关系
plugin/messages.mjs  OpenAI 消息 → user_message 文本与 custom_prompt
plugin/toolbridge.mjs 客户端工具的文本协议：说明、提醒、参数检查
plugin/calls.mjs     从回复里读出工具调用：各种写法、坏 JSON 的修复、流式解析
plugin/parts.mjs     放不进一条消息的内容怎么分段
plugin/review.mjs    Claude Code Auto 模式的权限检查
plugin/citations.mjs 清理 Amazon Quick 的来源标记
plugin/chat.mjs      chat completions 的 JSON / SSE 回复
plugin/settings.mjs  选项与模型表（插件和本机 API 共用）
bin/cli.mjs          CC Switch 模式的命令行：login / serve / ccswitch / status / …
gateway/server.mjs   本机 API：Key 校验、路由、/v1/models
gateway/anthropic.mjs  Anthropic Messages ⇄ chat completions（Claude Code）
gateway/responses.mjs  OpenAI Responses ⇄ chat completions（Codex）
gateway/sse.mjs      把 chat completions 的回复读成事件
gateway/store.mjs    本机的 Key、账号文件和 token 续期
gateway/ccswitch.mjs CC Switch 导入链接
gateway/service.mjs  macOS 后台服务（launchd）
test/                单元测试、模拟上游、端到端测试
```

CC Switch 模式下没有 Magpie 网关：agent 直接请求本机 API，`gateway/` 把 Anthropic Messages 或 OpenAI Responses 转成 chat completions，再交给和插件相同的那套代码。

## 开发与测试

需要 [Bun](https://bun.sh)。

```sh
bun test                              # 单元测试 + 对模拟上游的端到端测试（插件和本机 API）
```

本机 API 也可以对着模拟上游单独跑起来，再让 Claude Code、Codex 或 `curl` 指向它：

```sh
export AWS_QUICK_BRIDGE_HOME=$(mktemp -d)        # 不碰 ~/.aws-quick-bridge
node bin/cli.mjs status                          # 生成 config.json，把模拟上游的选项写进它的 options
node bin/cli.mjs login && node bin/cli.mjs serve
```

在沙箱里的 Magpie 中试用，不会碰到你正在用的 Magpie、agent 和登录信息：

```sh
sb=$(mktemp -d)
m() { env HOME=$sb XDG_CONFIG_HOME=$sb/.config XDG_CACHE_HOME=$sb/.cache MAGPIE_ADDR=127.0.0.1:3499 magpie "$@"; }
m plugin add . </dev/null
m plugin --json                       # 登录方式、账号、模型、加载错误
m plugin login aws-quick              # 真实登录
m provider test aws-quick             # 发一个很小的请求
m plugin logout aws-quick
```

没有 Amazon Quick 账号时可以用仓库里的模拟上游走通整个流程（登录页、OIDC、user-info、聊天 WebSocket 都在本机）：

```sh
bun test/mock-upstream.mjs 39100      # 会打印下面要用的选项
m plugin options magpie-AWS-Quick-bridge '{"oidc_base":"http://127.0.0.1:39100","discovery_url":"http://127.0.0.1:39100/sn","data_plane_url":"http://127.0.0.1:39100"}'
m plugin login aws-quick
m provider test aws-quick
```

## 发布与上架

1. **版本**：改 `package.json` 的 `version`。
2. **npm**：`npm publish`。之后用户可以 `magpie plugin add magpie-aws-quick-bridge`，Magpie 插件页的搜索也能按 `opencode` 关键词找到它，详情页显示这份 README。
3. **GitHub 标签**：给仓库加上 `magpie-plugin` topic，几分钟后它会出现在 **插件 → 发现 → 非官方插件 · GitHub**。卡片的名字、简介和图标取自 `package.json` 的 `magpie.name`、`magpie.summary`、`magpie.icon`。发布到 npm 且 `repository` 指向本仓库时从 npm 安装，否则按仓库当前代码安装（插件加载的文件都已提交在仓库里）。
4. **推荐列表**：向 [magpie-community/plugins](https://github.com/magpie-community/plugins) 提一个 PR，在 `registry.json` 里加一项：

   ```json
   { "package": "magpie-aws-quick-bridge", "name": "Amazon Quick", "providers": ["aws-quick"],
     "icon": "https://raw.githubusercontent.com/DaBinBinah/magpie-AWS-Quick-bridge/main/assets/icon-128.png",
     "summary": { "en": "Amazon Quick (QuickWork) with browser sign-in for personal and enterprise accounts: streaming chat and client tool calls. Unofficial.",
                  "zh": "浏览器登录 Amazon Quick（QuickWork）个人或企业账号，支持流式对话与客户端工具调用。非官方。" } }
   ```

   `MAGPIE_PLUGIN_MARKET=<url>` 可以让 Magpie 改读另一份列表，用来在提 PR 前检查这一项。

`package.json` 里的 `magpie.icon` 是内嵌的 128px logo（data URI），所以从文件夹或 git 安装时也有图标；仓库公开后可以换成上面那样的 `https://` 地址。

## 限制

- **真实上游的验证范围**：我用自己的个人账号（social）对真实的 Amazon Quick 验证过浏览器登录、流式对话、系统提示词、思考输出、工具调用循环、线程复用、附件上传和额度查询；0.3.3 的中文日志搜索（Claude Code 的 `fast` 和默认档、Codex、Chat Completions）和带 `[1m]` 后缀的模型名也是对真实账号验证的。企业账号（IAM Identity Center）、`gateway` / `social_gateway` 的 CBOR 路径、advanced 模式和图片附件只对仓库里的模拟上游或单元测试验证过。在 Magpie 里的安装、登录、粘贴回调登录、经网关请求和 `magpie quota` 是对模拟上游验证的。
- **CC Switch 模式的验证范围**：在我的 Mac 上用真实账号让 Claude Code、Codex、OpenCode 经本机 API 完成了读文件、写文件的工具调用；企业账号登录和 macOS 后台服务没有用真实账号验证。Gemini CLI 用的是另一种接口格式，目前不支持。
- 只有聊天。`temperature`、`max_tokens`、`stop`、`response_format` 等采样参数不会传给上游；`n > 1` 返回 400。
- 图片（PNG、JPEG、GIF、WebP）、PDF 和纯文本类文件（txt、md、csv）上传为附件，在正文里写成 `[image: attached file 名字]` / `[file: attached file 名字]`；每轮最多 10 个，取最新的。来源包括消息里的 `data:` 数据、工具结果里的图片和文件、Anthropic 的 `document` 块和 OpenAI Responses 的 `input_file`。
- `http(s)` 地址的图片和文件先下载再上传（`plugin/files.mjs`）：只下载 http 和 https，最大 10 MB，20 秒超时；主机名解析出的地址只要有一个是本机、内网、链路本地或保留地址就拒绝，每次重定向都重新检查，最多 3 次。下载失败时保留原地址作为文字。DNS 检查和真正连接之间仍有极短的间隔，不能完全防住 DNS 重绑定。
- Gateway 账号不支持附件：不下载，文件只发占位。音频仍是 `[audio]` 占位。
- Amazon Quick 会在每轮加上它自己的系统提示词和工具（我的账号上一条短消息约占 6.9 万输入 token，大部分命中缓存），插件无法去掉；额度按 Amazon Quick 的 credits 计。
- 对话很长、又要换新线程（重新登录换了账号、超过 6 小时、回退历史）时要分段重发，这一轮会慢几秒到十几秒。
- 0.4.0 的新功能（分段发送、调用重写、Amazon Quick 通道里的调用转换、线程落盘、Auto 模式检查、`max` 档、JSON 约定）目前只对模拟上游验证过，没有用真实账号验证；分段发送、调用转换、Auto 模式检查和 JSON 约定的做法来自 httpdone/magpie-aws-quick，那边说明是对真实账号验证过的。
- 工具桥接是文本协议，模型偶尔可能不遵守；回复里某一行像是 JSON 写的工具调用（`need_tool`、`tool_calls`，或以客户端某个工具的名字开头）时从那里起缓冲，其他 JSON 和代码块照常流式输出。JSON 坏掉的调用（多半是文件内容或命令里的引号没转义）按工具的参数名找每个值的边界来读：只有一种读法、引号成对、必填参数齐全、结尾标记在，才执行；否则让模型重写（`tool_retries`），不猜。被截断的、不存在的工具同样处理。缺了 `</client_tool_call>` 但 JSON 完整的调用照常执行；JSON 字符串里没转义的换行、制表符按转义处理，JSON 不认的反斜杠（如正则里的 `\s`、`\d`，Windows 路径里的 `C:\Users`）按原样保留。工具名和客户端的只差大小写时，算作那个工具；两个客户端工具只差大小写时不猜，当普通文字处理。长对话里 Claude 模型有时改用自己习惯的 `<invoke name="…"><parameter name="…">…</parameter></invoke>` 写法（可带 `<function_calls>` 外层），这种调用也照常执行，参数值按工具参数的类型读：类型是 `string` 的原样保留，其余按 JSON 读。`<tool_call>{"name":…,"arguments":…}</tool_call>` 写法和 `<client_tool_call>` 一样处理。名叫 `web_search`/`WebSearch` 的客户端工具对上游改名为 `client_WebSearch` 这类名字，因为关闭 Amazon Quick 自带联网搜索时，它会告诉模型不要用 `web_search` 工具；模型用改后或原来的名字调用都算这个工具，交给客户端时是原名。名叫 `Write`/`write` 的客户端工具同样改为 `client_Write` 这类名字，因为 Amazon Quick 自带的 `Write`/`file_write` 写到它云端的工作区；工具说明里还告诉模型：写不了本机文件时直说，不要用云端工作区或会话标签页里的文件代替。正文里用反引号包住的 `<tool_call>` / `<client_tool_call>`（包括跨分片到达）一律当普通文字，不触发截停解析。对照工具 schema（含嵌套对象、数组和可空 `anyOf`/`oneOf`），无歧义的字符串整数和布尔值会先归一化为正确类型，`apply_patch` 的纯文本补丁自动包成 `{"input": "…"}`；之后再检查必填项和最外层的类型（`string`、`number`、`integer`、`boolean`、`array`、`object`、`null`），不合格的调用仍交给客户端，下一轮在用户消息前加一条说明，告诉模型哪个参数错了。
- 流式回复的开头如果可能是额度用完的那句话（最多 80 个字符），会先缓冲到能判断为止。
- 代理：Magpie 会给插件的 `fetch`（登录、续期、查额度）自动加上它的代理，但不管 WebSocket，Bun 的 WebSocket 自己也不读代理环境变量（Bun 1.3.11 和 1.4.5 上实测），所以 0.3.11 及之前登录走代理、聊天直连。现在没填 `proxy` 时，聊天连接读环境变量：先 `MAGPIE_HTTPS_PROXY` / `MAGPIE_ALL_PROXY`（Magpie 把“设置”里的全局代理以这组名字传给插件，实测；SOCKS 代理它会先转成 HTTP 地址），再 `HTTPS_PROXY` / `ALL_PROXY`，大小写都认；`MAGPIE_NO_PROXY` / `NO_PROXY` 里的主机和本机地址不走代理；不是 `http://` 或 `https://` 的代理地址跳过。限制有三条：Magpie 里给单个供应商或账号设的代理不在环境变量里，聊天连接拿不到，要在 `proxy` 选项里再填一次；供应商在 Magpie 里设成“直连”而全局有代理时，把 `proxy` 填成 `direct`；本机 API 用 Node 运行时，Node 的 WebSocket 不接受代理参数，`proxy` 选项和上面这些变量都不起作用，要用 `NODE_USE_ENV_PROXY=1 HTTPS_PROXY=…` 启动它（Node 24 实测）。经过真实代理连 Amazon Quick 我没有测过，只用本地的模拟代理测过。
- OpenCode 2.x 的入口（`opencode2.mjs`）只通过了 Magpie 社区仓库的检查脚本，没有在 OpenCode 2.x 里实际运行过。
- 上游接口可能随官方客户端更新而变化；登录或聊天失败时先重新登录，必要时调整 `app_version`。
