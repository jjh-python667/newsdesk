# 部署与维护交接

公开仓库使用通用配置模板，不包含作者的 Cloudflare 账户 ID、D1 ID、Access AUD、GitHub client secret、会话密钥或登录邮箱。

这次只改仓库里的代码和说明。不要创建 GitHub OAuth App，不要改线上 Worker 的变量或 Secret，也不要部署。下面的控制台步骤留给核对通过之后，由你自己做。

## 前端构建

    npm run build
    npm run check
    npm run preview

前端源文件为 src/ui.html；src/ui.js 是 Worker 导入的生成模块。预览仅使用固定演示数据，不读取生产数据。

## 运行时绑定

- DB：D1 数据库。已有库补跑 `migrations/0001_oauth_states.sql`。新库执行 `schema.sql` 时已经包含 `oauth_states`。
- GITHUB_AUTH_ORIGIN：当前生产来源是 `https://newsdesk.gongjiang667.workers.dev`，没有末尾斜杠。OAuth 回调固定为 `https://newsdesk.gongjiang667.workers.dev/auth/github/callback`。一次只认这一个来源；换主机时要同时改这个变量和 OAuth App 的回调。回调域名只使用 `gongjiang667` 这台当前生产主机。
- GITHUB_CLIENT_ID：GitHub OAuth App 的 Client ID，普通变量。
- ALLOWED_GITHUB_IDS：只放一个 GitHub 数值 ID。当前账号 `jjh-python667` 是 `341245804`。用户名不能代替这个数字。
- GITHUB_CLIENT_SECRET：OAuth App 的 client secret，Cloudflare Secret。
- SESSION_SECRET：会话签名密钥，Cloudflare Secret，至少 32 字节。可用 `openssl rand -base64 32` 生成。
- TEAM_DOMAIN、ACCESS_AUD：两个都是非空字符串时才走 Cloudflare Access。没有同时设置时，默认只允许上面的 GitHub 数值 ID 登录。只设置其中一个不算启用 Access。`AUTH_MODE` 可以写成 `github` 或 `access` 来强制选择；留空就用上面的默认。
- ALLOWED_EMAILS：只在 Access 模式下检查邮箱，逗号分隔。
- SELF：指向同一个 Worker 的服务绑定，用于单源采集扇出。
- INTERNAL_KEY：通过 Cloudflare Secret 设置的随机内部密钥。未设置或为空时，`/internal/collect` 会拒绝请求；密钥已设置时，比较方式与原来相同。`/internal/collect` 和定时任务都不需要浏览器登录。

## 在自己的账户部署

先核对这个 PR，确认测试通过。下面的步骤现在不要做。

1. 建立自己的 Worker 和 D1。不用 Access 时，GitHub → 右上角头像 → Settings → Developer settings → OAuth Apps → New OAuth App。Homepage URL 填 `https://newsdesk.gongjiang667.workers.dev`。Authorization callback URL 填 `https://newsdesk.gongjiang667.workers.dev/auth/github/callback`。点 Register application。成功时页面上有 Client ID。再点 Generate a new client secret，立刻复制，只显示一次。仍要用 Access 时，再建 Access 应用，并同时设置 `TEAM_DOMAIN` 和 `ACCESS_AUD`。
2. 把 wrangler.example.jsonc 复制为 wrangler.jsonc，填入自己的非密钥配置；实际配置文件已被 Git 忽略。`GITHUB_CLIENT_ID`、`GITHUB_AUTH_ORIGIN` 和 `ALLOWED_GITHUB_IDS` 可以放在 vars 里。
3. 新数据库执行 schema.sql 和 sources.sql；schema.sql 已含来源诊断字段和 `oauth_states`。已有数据库先检查 PRAGMA table_info(sources)，仅补缺失列，不清理历史数据。GitHub 登录再执行 migrations/0001_oauth_states.sql，不要对远程清库。
4. 设置 Secret：`INTERNAL_KEY`、`GITHUB_CLIENT_SECRET`、`SESSION_SECRET`。保留已运行实例的原 `INTERNAL_KEY`。不要把这三个值写进仓库。
5. 生成 UI 后，在已确认绑定完整的前提下执行自己的部署流程。先核对，再部署。
6. 用无痕窗口打开首页。成功标志：看到「用 GitHub 登录」。`341245804` 这个账号能进资讯台，别的 GitHub 账号被拒绝。页面右上角出现「退出登录」。原文、收藏、已读和采集可用。定时采集不需要先在浏览器里登录。若改走 Access，则改为验证精确邮箱，并且两个 Access 变量都要有值。

## 更新现有实例

- 先读取最新线上模块，再合并前端，避免旧版本覆盖之后的后端修复。
- 保留 DB、SELF、定时任务和原 INTERNAL_KEY。不用 Access 时不要留下 `TEAM_DOMAIN` 和 `ACCESS_AUD`。仍用 Access 时保留这两项和 `ALLOWED_EMAILS`。
- GitHub 模式补上 `GITHUB_AUTH_ORIGIN`、`GITHUB_CLIENT_ID`、`ALLOWED_GITHUB_IDS`、`GITHUB_CLIENT_SECRET`、`SESSION_SECRET` 和 `oauth_states` 表。
- 更新只需替换对应模块，不运行首次部署流程，不清空数据库。
- 所有 POST API 保留 x-newsdesk: 1；原文保持真实 a 链接，异步保存已读不拦截导航。

## 已知范围

个人实例每 30 分钟采集。每源每轮最多 30 条，最多并发 5 个来源；25 秒请求超时，临时错误最多重试 2 次。订阅源跳转最多跟随 5 次，只接受没有账号密码的 http 或 https 地址。GitHub 登录请求遇到跳转就停止，不跟着走。36氪可能向 Workers 返回人机验证 HTML，来源会明确报告异常并保留历史文章。

GitHub 会话是签了名的 Cookie，大约 30 天过期。每次打开页面都会再对一次 `ALLOWED_GITHUB_IDS`。退出登录会清掉浏览器里的 Cookie。在过期前，旧 Cookie 仍能通过签名；把数值 ID 从名单里去掉，或换掉 `SESSION_SECRET`，服务端会拒绝它。

前端本地回归使用模拟接口，不代表真实云端 Access、D1 和真机性能已完成二次验收。
