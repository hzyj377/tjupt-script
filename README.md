# 北洋园 PT (tjupt.org) Quantumult X 脚本

自包含脚本，不依赖 BoxJS / Env.js，直接用 Quantumult X 原生 API（`$prefs` / `$task.fetch` / `$notify`）。

## 文件

| 文件 | 类型 | 作用 |
|---|---|---|
| `script/rewrite.js` | `script-response-body` | 命中登录接口响应，抓取 `Set-Cookie` 存入 `tjupt_cookie` |
| `script/capture.js` | `script-request-header` | 已登录状态下访问 tjupt.org 任意请求，从请求头抓 Cookie |
| `script/task.js` | 定时任务 | 校验 Cookie（`/api/v2/me`）→ 失效自动重新登录（支持 2FA）→ 通知当日签到状态 |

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

### 3. `[mitm]`

`hostname` 末尾追加：

```
tjupt.org, www.tjupt.org
```

## 数据键（`$prefs`，BoxJS 数据页也能看到/填写）

| 键 | 说明 |
|---|---|
| `tjupt_cookie` | 登录 Cookie（抓取脚本自动写入，一般不用手填） |
| `tjupt_username` | 用户名 / 邮箱（自动重新登录时需要） |
| `tjupt_password` | 密码（自动重新登录时需要） |
| `tjupt_days` | 登录有效期天数，默认 7 |
| `tjupt_2fa_code` | 两步验证 6 位验证码（仅两步验证时需要） |
| `tjupt_save_password` | 设为 `true` 时，登录响应抓取脚本会顺手记录密码 |
| `tjupt_cookie_time` / `tjupt_user` | 记录用 |

## 说明

- 站点（v2）的每日签到是**答题制**（看海报猜片名，答错扣魔力值），本脚本**不会代为作答**，`task.js` 只负责登录保活并查询当日签到状态。
- 旧版 `attendance.php` 已 302 到 `/v2/attendance`，不再使用。
