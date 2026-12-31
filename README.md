# 北洋园 PT (tjupt.org) Quantumult X 脚本

自包含脚本，不依赖 BoxJS / Env.js，直接用 Quantumult X 原生 API（`$prefs` / `$task.fetch` / `$notify`）。

## 文件

| 文件 | 类型 | 作用 |
|---|---|---|
| `script/capture.js` | `script-request-header` | 已登录状态下访问 tjupt.org 任意请求，从请求头抓 Cookie |
| `script/rewrite.js` | `script-response-body` | 命中登录接口响应，抓取 `Set-Cookie` 存入 `tjupt_cookie` |
| `script/task.js` | 定时任务 | 登录保活（重试 + TOTP 两步验证）→ 查询当日签到状态 → 汇总通知（未签到时带「点击直达签到页」跳转） |

## 配置

### 1. `[rewrite_local]`

```
^https?:\/\/(www\.)?tjupt\.org\/api\/v2\/auth\/login(\/two-factor)?(\?.*)?$ url script-response-body https://raw.githubusercontent.com/hzyj377/tjupt-script/main/script/rewrite.js
^https?:\/\/(www\.)?tjupt\.org\/ url script-request-header https://raw.githubusercontent.com/hzyj377/tjupt-script/main/script/capture.js
```

### 2. `[task_local]`

```
10 8 * * * https://raw.githubusercontent.com/hzyj377/tjupt-script/main/script/task.js, tag=北洋园PT签到, enabled=true
```

> **注意 QX 的远程脚本缓存**：QX 按 URL 缓存远程脚本，覆盖仓库文件后 `run_task` 可能仍执行旧副本。更新脚本后可给 URL 加版本参数强制刷新（如 `task.js?v=2`、`task.js?v=3`…），并在 QX 中重新保存配置。

### 3. `[mitm]`

`hostname` 末尾追加：

```
tjupt.org, www.tjupt.org
```

## 数据键（`$prefs`，BoxJS 数据页也能看到/填写）

| 键 | 说明 |
|---|---|
| `tjupt_cookie` | 登录 Cookie（抓取脚本自动写入，一般不用手填） |
| `tjupt_username` | 用户名（Cookie 失效后自动重登用） |
| `tjupt_password` | 密码 |
| `tjupt_days` | 登录有效期天数，默认 7 |
| `tjupt_totp_secret` | **推荐**：两步验证的 16 位 Base32 密钥，脚本自动计算 6 位验证码（RFC 6238 HMAC-SHA1） |
| `tjupt_2fa_code` | 手动兜底：临时填写 6 位验证码（仅在未配置 `tjupt_totp_secret` 时生效，30 秒过期，过期后需重新填） |
| `tjupt_save_password` | 设为 `true` 时，`rewrite.js` 登录抓包顺手记录密码 |
| `tjupt_cookie_time` / `tjupt_user` | 记录用 |

## 站点接口说明（v2 API 调试记录）

实测用 Cookie 直连 API 调通，要点如下：

1. **所有 `/api/v2` 请求必须带请求头 `X-TJUPT-Request: 1`**，否则返回 `403 {"error":{"code":"missing_request_header"}}`。
2. 响应大多包在 `{"data": ...}` 下，脚本里统一做 `unwrap`。
3. 签到状态 `GET /api/v2/attendance` → `data.state` 取值：`first`（首次，需抄写 pledge）/ `continue` / `restart`（断签重开）/ `can_complement`（可补签）/ `attended`（今日已签到）。`rules.pledge` 为需抄写的 pledge 文案，`latest` 含 `total_days` / `continuous_days` / `bonus` / `extraAwards`。
4. 答题签到接口（已实测返回 `201` 且 `correct: true`）：
   - 出题：`POST /api/v2/attendance/challenges`，body `{}` → `201 {"data":{"challenge_id","image_url","choices":[6个选项],"expires_in":600,"changes_left"}}`
     - 每次调用都会出题/换题，消耗 `changes_left`（每日上限见 `rules.max_changes`）。
   - 海报图：`GET image_url`（**必须带 Cookie**，否则 401 `unauthenticated`）
   - 提交：`POST /api/v2/attendance`，body：
     ```
     {"challenge_id":"...","choice":<0-based 选项索引>,"mode":"continue|restart|complement","pledge":"<rules.pledge>"}
     ```
     - `mode` 由 `state` 决定：`restart`→`restart`；`can_complement` 选补签→`complement`；其余（`first`/`continue`）→`continue`。
     - `pledge` 仅 `state === 'first'` 时需要（值为 `rules.pledge` 原文）。
     - 成功响应：`201 {"data":{"record":{...},"correct":true,"reward":100,...}}`，`correct` 表示是否答对。
     - 常见错误码：`attendance_already_done`、`attendance_mode_changed`、`attendance_challenge_expired`、`attendance_pool_insufficient`。
5. 登录接口：
   - `POST /api/v2/auth/login` body `{"username","password","days"}` → `data.status === 'ok'` 成功；若含 `data.challenge` 则需两步验证。
   - 两步验证：`POST /api/v2/auth/login/two-factor` body `{"challenge","code"}`。
   - 错误码示例：`invalid_credentials`（`error.details.remaining_attempts` 为剩余尝试次数，连续失败可能导致 IP 被限制，因此脚本对密码错误**不重试**）、`invalid_two_factor_code`。

## 关于自动答题的边界

- 每日签到是「看海报猜片名」，答错扣等额魔力值。
- 实测海报图接口要求 Cookie 鉴权（无 Cookie 401），而 QX 的 `$task.fetch` 会把二进制响应按 UTF-8 解码成字符串（图片字节被替换为 `U+FFFD`，无法还原），因此**纯 QX 脚本无法把海报无损转成 base64 交给识图模型**；同时这也是站点防止脚本代答的设计意图。
- 所以 `task.js` 只做：**登录保活 + 查询签到状态 + 提醒**，未签到时通知附跳转链接（`open-url` 指向 `https://www.tjupt.org/v2/attendance`），点击即可在浏览器作答，不会盲猜答案。
