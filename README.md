# magpie-xingchiapi

[星驰 API](https://xingchiapi.com/) 的 [Magpie](https://github.com/yetone/magpie) 供应商插件，支持模型反代、流式响应、按账号发现模型、余额查询和每日自动签到。

## 登录

需要支持供应商插件及 `auth.checkin` 的新版 Magpie（使用 Bun 运行插件）。本项目零第三方运行时依赖。

```sh
magpie plugin add github:wuyands/magpie-xingchiapi
magpie plugin login xingchiapi
```

已经安装旧版时，先运行 `magpie plugin update`，再重新登录。

网页登录需要 **Magpie 所在机器安装可见的 Edge/Chrome/Chromium，并具备桌面环境**；Windows 默认优先 Edge，macOS/Linux 支持自动查找或 `browserPath`。在远程服务器、纯命令行容器或 Android 上，可继续用手动导入方式；网页本身未提供第三方 OAuth 回调，自动登录依靠本机专用浏览器的 CDP 连接完成。

在 Magpie 登录方法里选择 **“网页登录星驰（自动获取 API Key + 签到凭据）”**。插件会启动一个**独立、临时的 Edge/Chrome 窗口**，不会复用你日常浏览器的个人资料。你在窗口内完成星驰登录和网站验证码后，插件从该临时窗口的星驰站点本地存储读取登录会话，并以会话身份只读查询账户 API 密钥列表；它会挑选状态为 `active` 且未过期的第一个密钥，以该密钥探测模型接口后保存到账户。密钥列表返回完整 Key，无需手工复制。若还没有可用密钥，插件会打开 API 密钥页，创建密钥后自动检测；插件本身不会创建、修改或删除密钥。

登录成功后 Magpie 保存 API Key、控制台会话、刷新令牌和邮箱；临时浏览器会关闭并清理临时资料目录。网站密码只在星驰登录页面输入，不交给插件。浏览器启动或自动发现遇到环境问题时，仍可选择 **“API Key + 自动签到（手动导入）”** 兼容方式；该方式会让你填 API Key 与控制台令牌。默认等待 5 分钟，可在插件选项设置 `loginTimeoutMs`（30000–900000 毫秒）；也可用 `browserPath` 指定 Edge/Chrome/Chromium 可执行文件。

API Key 与控制台令牌各有用途：API Key 调用模型；控制台登录用于余额、签到和续期。仅填 API Key 时，账号的签到状态会提示补充控制台登录。

## 手动导入（备用）

在 Magpie 选择“API Key + 自动签到（手动导入）”，使用星驰控制台 API 密钥和登录会话令牌。网页登录流程通常会自动挑选已有密钥。

`refresh_token` 可留空，此时控制台登录到期后需要重新登录。网页登录模式会自动保存并续期轮转后的两个令牌。多个用量、签到请求共享刷新结果；取消单个请求不会中断其他请求的刷新。

**令牌和 API Key 都只应保存在本地 Magpie 账号中，勿提交到仓库或 Issue。**

## 每日自动签到

Magpie 负责调度：为该供应商开启自动签到后，每个北京时间自然日对每个已登录账号执行一次。**Magpie 进程需要保持运行**，插件自身不创建额外计划任务。

插件先读取签到状态，再决定是否提交签到：

| 站点响应 | Magpie 状态 |
| --- | --- |
| 本次领取成功 | `claimed`，显示实际领取的额度数值 |
| 已领取，或并发返回 `CHECKIN_ALREADY_CLAIMED` | `done` |
| 活动 `enabled: false` | `inactive` |
| 账号只填了 API Key | `ineligible`，提示补充控制台登录 |
| 需要验证码 | `captcha`，提示在站点完成 |
| 网络故障、登录过期等 | `failed`，由宿主稍后重试 |

签到失败不把独立的模型 API Key 标记为过期。`total_count` 是累计次数，插件不会将它当作连续签到天数。

### 代理节点失效时

Magpie 会按供应商的代理设置接管插件的所有请求：如果给 `xingchiapi` 绑定的代理节点已经失效，签到与额度读取会得到 `proxyconnect tcp: dial tcp 127.0.0.1:9: connect: connection refused` 之类的错误。0.2.2 起，控制台请求（登录、额度、签到）遇到这类传输层故障会自动改用不带代理的直连重试一次，因此**代理挂了也能签到成功**；确实连不上时，签到结果会写明“网络不可达，直连兜底同样失败”，并保留底层错误码。

模型请求（`/v1/models` 与推理流量）仍然遵循 Magpie 的代理设置，死代理照样会让模型调用失败。星驰是国内站点，建议把该供应商设为「直连」，或在 Magpie 里换成可用的代理节点。

## 模型反代

插件从当前账号的 `GET /v1/models` 获取模型列表，不内置虚构模型。Magpie 提供本地网关及协议转换，插件将请求发送到星驰上游。支持 SSE 流式透传、请求取消，保留上游 HTTP 状态、`Retry-After` 和响应头。

默认上游：

- 模型 API：`https://api.xingchiapi.com/v1`
- 控制台 API：`https://xingchiapi.com/api/v1`

使用 `magpie provider test xingchiapi` 检查模型接入；用 `magpie quota` 查看余额及签到情况。也可在 Magpie 中选择 `xingchiapi/<模型 ID>` 使用。其他客户端的本地 API 地址、监听端口和网关密钥，以你自己的 Magpie 网关设置为准。

`protocol: auto` 的默认模型路由如下，实际可用协议仍取决于对应星驰密钥的分组：

| 模型名称 | 上游协议 / SDK |
| --- | --- |
| 名称含 `claude` | Anthropic Messages，`@ai-sdk/anthropic` |
| 以 `gpt-5`、`o1`、`o3`、`o4` 开头 | OpenAI Responses，`@ai-sdk/openai` |
| 其余模型 | Chat Completions，`@ai-sdk/openai-compatible` |

如有模型名别名、特定分组只支持某个协议，可用下面的选项覆盖。

## 自定义反代上游

在 Magpie 插件选项中保存 JSON，或使用 CLI：

```sh
magpie plugin options magpie-xingchiapi '{"baseURL":"https://api.xingchiapi.com/v1","consoleBaseURL":"https://xingchiapi.com","protocol":"auto","timeoutMs":20000}'
```

如果你已经部署了自己的反代，将地址替换为它的入口即可：

```json
{
  "baseURL": "https://YOUR_PROXY_HOST/xingchi/v1",
  "consoleBaseURL": "https://YOUR_CONSOLE_PROXY_HOST/xingchi",
  "protocol": "auto",
  "timeoutMs": 20000,
  "modelOverrides": {
    "YOUR_MODEL_ID": {
      "protocol": "responses",
      "name": "自定义显示名",
      "limit": { "context": 200000, "output": 16384 },
      "capabilities": {
        "reasoning": true,
        "input": { "text": true, "image": true }
      }
    }
  }
}
```

- `baseURL`：包含 `/v1` 的模型入口，插件在其后访问 `/models`、`/messages`、`/responses` 或 `/chat/completions`；支持路径前缀。
- `consoleBaseURL`：控制台根地址，插件会追加 `/api/v1/...`。控制台与模型入口可独立配置。只反代模型时保留默认控制台地址。
- `protocol`：`auto`、`chat`、`responses` 或 `anthropic`，可为所有模型指定协议。
- `modelOverrides`：按上游原始模型 ID 覆盖协议、显示名、限制和能力。未配置时沿用宿主已知信息；缺失限制时使用 `context: 128000`、`output: 8192` 作为客户端默认值，实际限制以星驰对应模型为准。
- `timeoutMs`：控制台、模型列表请求超时，1000–120000 毫秒，默认 20000；模型流式响应沿用宿主请求的取消信号，不受这个短超时截断。

HTTP/SOCKS 出站代理由 Magpie 的供应商或账号代理设置负责，插件沿用宿主 `fetch` 的网络配置。这里的 `baseURL` 是上游反代地址，与出站网络代理分别配置。

插件默认只向配置的上游路径发送模型凭据，并去掉入站 Cookie；向模型上游发送的是 API Key，控制台 JWT 保留在控制台请求中。

## 本地开发与验证

```sh
npm test
npm run check
npm pack --dry-run
```

开发测试要求 Node.js 22+，使用内置 `node:test` 和本机 HTTP 服务，无需安装依赖或真实账号。测试覆盖签到成功/重复/停用、401 刷新、持久化期间并发、刷新取消隔离、多账号共享控制台会话、流式透传、429、取消和凭据分离。

从本地目录安装测试：

```sh
magpie plugin add /absolute/path/to/magpie-xingchiapi
```

可选官方宿主契约测试（需要 Bun 和 Magpie 上游的 `internal/plugin/host.js`）：

```sh
MAGPIE_HOST_JS=/path/to/magpie/internal/plugin/host.js BUN_BIN=/path/to/bun node scripts/host-smoke.mjs
```

加上 `MAGPIE_BROWSER_SMOKE=1` 可用本机 Edge/Chrome 打开本地虚拟登录页，验证“浏览器会话 → Magpie OAuth 回调 → 账号保存 → 签到钩子”整条流程。全部凭据为测试数据，不访问真实星驰账户。

## 接口依据

接口来自星驰在线站点的公开前端及运行时配置（2026-11-28 核对）：

| 用途 | 请求 |
| --- | --- |
| 模型列表 | `GET https://api.xingchiapi.com/v1/models`，API Key Bearer |
| 控制台资料/余额 | `GET /api/v1/user/profile`，控制台 JWT Bearer |
| 签到状态 | `GET /api/v1/user/checkin?timezone=Asia%2FShanghai` |
| 签到领取 | `POST /api/v1/user/checkin`，无请求体 |
| 令牌续期 | `POST /api/v1/auth/refresh`，`{"refresh_token":"..."}` |

控制台响应采用 `{code: 0, data: ...}`，余额及签到奖励是站内额度数值，插件以 `额度` 为单位原样展示，不把它标成货币。站点是 Sub2API 定制服务，认证流程与 New API 的用户 ID、session Cookie 或额度换算不同。

Magpie 插件契约见[官方插件开发文档](https://github.com/yetone/magpie/blob/main/site/public/docs/zh/plugins.html)。本项目是独立社区插件。

## License

MIT
