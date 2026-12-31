/**
 * 北洋园PT（tjupt.org）登录保活与签到状态巡检 —— Quantumult X 定时任务脚本
 * 自包含，不依赖 BoxJS / Env.js。
 *
 * [task_local]
 * 10 8 * * * https://raw.githubusercontent.com/hzyj377/tjupt-script/main/script/task.js, tag=北洋园PT签到, enabled=true
 *
 * 数据键（$prefs，与 rewrite.js / capture.js 共用）：
 *   tjupt_cookie        登录 Cookie（抓取脚本自动写入）
 *   tjupt_username      用户名 / 邮箱（Cookie 失效后自动重登用）
 *   tjupt_password      密码
 *   tjupt_days          登录有效期天数，默认 7
 *   tjupt_totp_secret   两步验证 16 位密钥（推荐，可自动计算验证码；不支持就留空）
 *   tjupt_2fa_code      两步验证 6 位验证码（未配置 TOTP 密钥时的手动兜底）
 *   tjupt_cookie_time   Cookie 保存时间（毫秒时间戳）
 *
 * 设计参考 NobyDa 的巴哈姆特脚本（BahamutDailyBonus）：
 *   登录带重试循环 → 取「令牌」（本站为签到 state 与 rules.pledge）→ 按状态执行动作 → 汇总一条通知。
 * 说明：
 *   1. 所有 /api/v2 请求必须携带请求头 X-TJUPT-Request: 1（站点 CSRF 防护，缺了返回 403 missing_request_header）。
 *   2. 本站每日签到是「看海报猜片名」答题制，海报图接口需 Cookie 鉴权且 QX 会损坏二进制数据，
 *      无法在脚本内自动识图作答；脚本不会盲猜选项（答错扣魔力），未签到时发可点击直达签到页的通知。
 */

var API = 'https://www.tjupt.org/api/v2';
var SITE = 'https://www.tjupt.org';
var PAGE_URL = SITE + '/v2/attendance';

var KEY = {
  cookie: 'tjupt_cookie',
  time: 'tjupt_cookie_time',
  user: 'tjupt_username',
  pwd: 'tjupt_password',
  days: 'tjupt_days',
  totp: 'tjupt_totp_secret',
  code: 'tjupt_2fa_code',
  info: 'tjupt_user'
};

var UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

var COOKIE_ATTRS = ['expires', 'max-age', 'path', 'domain', 'secure', 'httponly', 'samesite', 'priority', 'partitioned', 'version'];
var RETRY_TIMES = 2;      // 单次 HTTP 请求在超时/5xx 时的重试次数
var RETRY_DELAY = 1500;   // 重试间隔基数（毫秒）
var LOGIN_RETRIES = 3;    // 登录整体重试次数（巴哈姆特式重试循环）
var LOGIN_INTERVAL = 1500;

function read(k) { return String($prefs.valueForKey(k) || ''); }
function write(v, k) { $prefs.setValueForKey(String(v), k); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function baseHeaders(withJson) {
  var h = {
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'X-TJUPT-Request': '1',
    'User-Agent': UA,
    'Origin': SITE,
    'Referer': PAGE_URL
  };
  if (withJson) h['Content-Type'] = 'application/json';
  return h;
}

function headerValue(headers, name) {
  if (!headers) return '';
  var target = String(name).toLowerCase();
  var keys = Object.keys(headers);
  for (var i = 0; i < keys.length; i++) {
    if (String(keys[i]).toLowerCase() === target) return headers[keys[i]];
  }
  return '';
}

function parseCookiePairs(raw) {
  var text = Array.isArray(raw) ? raw.join(', ') : String(raw || '');
  var pairs = [];
  var re = /(?:^|[;,]\s*)([^=;\s,]+)=([^;]*)/g;
  var m;
  while ((m = re.exec(text))) {
    var name = m[1].trim();
    var value = m[2].trim();
    if (!name) continue;
    if (COOKIE_ATTRS.indexOf(name.toLowerCase()) > -1) continue;
    pairs.push([name, value]);
  }
  return pairs;
}

function mergeCookies(oldRaw, newRaw) {
  var map = {};
  var oldPairs = parseCookiePairs(oldRaw);
  for (var i = 0; i < oldPairs.length; i++) map[oldPairs[i][0]] = oldPairs[i][1];
  var newPairs = parseCookiePairs(newRaw);
  for (var j = 0; j < newPairs.length; j++) map[newPairs[j][0]] = newPairs[j][1];
  return Object.keys(map).map(function (k) { return k + '=' + map[k]; }).join('; ');
}

function parseJson(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === 'object') return body;
  try { return JSON.parse(body); } catch (e) { return null; }
}

// 站点接口多数返回 {"data": {...}}；容错未包装的情况
function unwrap(body) {
  var j = parseJson(body);
  if (j && typeof j === 'object' && j.data && typeof j.data === 'object') return j.data;
  return j;
}

function cookieFromResp(resp) {
  var pairs = parseCookiePairs(headerValue(resp && resp.headers, 'set-cookie'));
  return pairs.map(function (p) { return p[0] + '=' + p[1]; }).join('; ');
}

// ---- 网络请求（超时/5xx 自动重试；4xx 视为确定结果不重试）----
function isRetryableStatus(st) {
  if (st === undefined || st === null || st === 0) return true;
  if (st === 408 || st === 429) return true;
  return st >= 500;
}

function isTimeoutBody(body) {
  if (!body || typeof body !== 'string') return false;
  return /"error"\s*:\s*"timeout"/i.test(body);
}

function httpRequest(opts) {
  return new Promise(function (resolve, reject) {
    var attempt = 0;
    function run() {
      function settle(ok, val) {
        var retryable = ok ? (isRetryableStatus(val.status) || isTimeoutBody(val.body)) : true;
        if (retryable && attempt < RETRY_TIMES) {
          attempt++;
          setTimeout(run, RETRY_DELAY * attempt);
        } else if (ok) {
          resolve(val);
        } else {
          reject(val instanceof Error ? val : new Error(String((val && val.message) || JSON.stringify(val) || val)));
        }
      }
      if (typeof $task !== 'undefined' && $task && typeof $task.fetch === 'function') {
        $task.fetch(opts).then(function (r) {
          var st = (r.statusCode !== undefined) ? r.statusCode : r.status;
          settle(true, { status: st, headers: r.headers || {}, body: r.body });
        }).catch(function (e) { settle(false, e); });
      } else {
        reject(new Error('当前环境不支持网络请求'));
      }
    }
    run();
  });
}

// 接口错误信息（兼容 {"error": {"code","message","details":{"remaining_attempts":N}}} 结构）
function errInfo(body, resp) {
  var j = parseJson(body) || {};
  var e = j.error || {};
  var code = e.code || '';
  var msg = e.message || j.message || ('HTTP ' + (resp && resp.status));
  var det = e.details || e.data || {};
  var ra = det.remaining_attempts;
  if (ra !== undefined && ra !== null) msg += '（剩余尝试次数：' + ra + '）';
  return { code: code, msg: msg };
}

// ---- 两步验证 TOTP（RFC 6238，纯 JS HMAC-SHA1）----
function base32Decode(str) {
  var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  var clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  var bits = 0, value = 0, out = [];
  for (var i = 0; i < clean.length; i++) {
    value = (value << 5) | alphabet.indexOf(clean.charAt(i));
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return out;
}

function sha1(bytes) {
  var msg = bytes.slice();
  var bitLen = msg.length * 8;
  msg.push(0x80);
  while (msg.length % 64 !== 56) msg.push(0);
  var hi = Math.floor(bitLen / 4294967296), lo = bitLen >>> 0;
  msg.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255);
  msg.push((lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
  var h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0;
  for (var i = 0; i < msg.length; i += 64) {
    var w = new Array(80);
    for (var t = 0; t < 16; t++) {
      var j = i + t * 4;
      w[t] = ((msg[j] << 24) | (msg[j + 1] << 16) | (msg[j + 2] << 8) | msg[j + 3]) >>> 0;
    }
    for (var u = 16; u < 80; u++) {
      var n = w[u - 3] ^ w[u - 8] ^ w[u - 14] ^ w[u - 16];
      w[u] = ((n << 1) | (n >>> 31)) >>> 0;
    }
    var a = h0, b = h1, c = h2, d = h3, e = h4;
    for (var v = 0; v < 80; v++) {
      var f, k;
      if (v < 20) { f = (b & c) | ((~b) & d); k = 0x5A827999; }
      else if (v < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
      else if (v < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
      else { f = b ^ c ^ d; k = 0xCA62C1D6; }
      var tmp = (((a << 5) | (a >>> 27)) + f + e + k + w[v]) >>> 0;
      e = d; d = c; c = ((b << 30) | (b >>> 2)) >>> 0; b = a; a = tmp;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
  }
  var out = [];
  [h0, h1, h2, h3, h4].forEach(function (h) {
    out.push((h >>> 24) & 255, (h >>> 16) & 255, (h >>> 8) & 255, h & 255);
  });
  return out;
}

function hmacSha1(keyBytes, msgBytes) {
  var k = keyBytes.slice();
  if (k.length > 64) k = sha1(k);
  while (k.length < 64) k.push(0);
  var oPad = [], iPad = [];
  for (var i = 0; i < 64; i++) { oPad.push(k[i] ^ 0x5c); iPad.push(k[i] ^ 0x36); }
  return sha1(oPad.concat(sha1(iPad.concat(msgBytes))));
}

function totpCode(secret, forTimeMs) {
  var key = base32Decode(secret);
  if (!key.length) return '';
  var counter = Math.floor((forTimeMs || Date.now()) / 1000 / 30);
  var msg = [];
  for (var i = 7; i >= 0; i--) msg.push(Math.floor(counter / Math.pow(256, i)) % 256);
  var h = hmacSha1(key, msg);
  var offset = h[h.length - 1] & 0x0f;
  var code = (((h[offset] & 0x7f) << 24) | ((h[offset + 1] & 0xff) << 16) | ((h[offset + 2] & 0xff) << 8) | (h[offset + 3] & 0xff)) % 1000000;
  return ('000000' + code).slice(-6);
}

function getTwoFactorCode() {
  var secret = read(KEY.totp).trim();
  if (secret) return totpCode(secret, Date.now());
  var manual = read(KEY.code).trim();
  return /^\d{6}$/.test(manual) ? manual : '';
}

// ---- 登录（带重试循环，返回已校验的 me 对象；失败抛错）----
async function fetchMe(cookie) {
  var r = await httpRequest({
    method: 'GET',
    url: API + '/me',
    headers: Object.assign({}, baseHeaders(false), { 'Cookie': cookie })
  });
  if (r.status !== 200) return null;
  var me = unwrap(r.body);
  return (me && (me.username || me.id)) ? me : null;
}

async function loginOnce(username, password, days) {
  // 预热首页拿基础 Cookie（可选，失败忽略）
  var preCookie = '';
  try {
    var pre = await httpRequest({
      method: 'GET', url: SITE + '/',
      headers: { 'Accept': 'text/html,application/xhtml+xml', 'User-Agent': UA }
    });
    preCookie = cookieFromResp(pre);
  } catch (e) { /* ignore */ }

  var h = baseHeaders(true);
  if (preCookie) h['Cookie'] = preCookie;
  var resp = await httpRequest({
    method: 'POST', url: API + '/auth/login', headers: h,
    body: JSON.stringify({ username: username, password: password, days: days })
  });
  var body = parseJson(resp.body) || {};
  var d = (body.data && typeof body.data === 'object') ? body.data : body;
  var collected = [];
  if (preCookie) collected.push(preCookie);
  var sc = cookieFromResp(resp);
  if (sc) collected.push(sc);

  // 需要两步验证：存在 challenge 且状态非 ok
  if (d.challenge && d.status !== 'ok') {
    var code = getTwoFactorCode();
    if (!code) {
      var e2 = new Error('账号已开启两步验证，请在 $prefs 配置 tjupt_totp_secret（16位密钥，推荐）或临时填写 tjupt_2fa_code（6位验证码）');
      e2.fatal = true;
      throw e2;
    }
    var h2 = baseHeaders(true);
    var cc = mergeCookies(preCookie, sc);
    if (cc) h2['Cookie'] = cc;
    resp = await httpRequest({
      method: 'POST', url: API + '/auth/login/two-factor', headers: h2,
      body: JSON.stringify({ challenge: d.challenge, code: code })
    });
    var b2 = parseJson(resp.body) || {};
    var d2 = (b2.data && typeof b2.data === 'object') ? b2.data : b2;
    var sc2 = cookieFromResp(resp);
    if (sc2) collected.push(sc2);
    if (resp.status !== 200 || (d2 && d2.status !== 'ok')) {
      var ei2 = errInfo(resp.body, resp);
      throw new Error('两步验证失败：' + ei2.msg + (ei2.code ? ' [' + ei2.code + ']' : ''));
    }
  } else if (d.status !== 'ok') {
    var ei = errInfo(resp.body, resp);
    var e1 = new Error(ei.msg + (ei.code ? ' [' + ei.code + ']' : ''));
    // 密码错误等确定凭据问题不重试，避免触发 IP 封禁
    if (ei.code && /invalid_credentials|account_|email_changed|password/i.test(ei.code)) e1.fatal = true;
    throw e1;
  }

  var cookie = mergeCookies('', collected.join('; '));
  if (!cookie) throw new Error('登录响应未返回 Set-Cookie');
  write(cookie, KEY.cookie);
  write(String(Date.now()), KEY.time);
  return cookie;
}

async function Login() {
  var cookie = read(KEY.cookie);
  var me = null;
  if (cookie) {
    try { me = await fetchMe(cookie); } catch (e) { /* 网络异常按失效处理 */ }
  }
  if (me) return { me: me, cookie: cookie };

  var username = read(KEY.user).trim();
  var password = read(KEY.pwd);
  var days = Number(read(KEY.days) || 7);
  if (!days || days <= 0) days = 7;
  if (!username || !password) {
    var e = new Error('Cookie 已失效，且未配置 tjupt_username / tjupt_password');
    e.fatal = true;
    throw e;
  }

  var lastErr = null;
  for (var i = 0; i < LOGIN_RETRIES; i++) {
    if (i > 0) await sleep(LOGIN_INTERVAL * i);
    try {
      cookie = await loginOnce(username, password, days);
      me = await fetchMe(cookie);
      if (me) return { me: me, cookie: cookie };
      lastErr = new Error('登录后校验 /me 未通过');
    } catch (err) {
      lastErr = err;
      if (err && err.fatal) throw err;
    }
  }
  throw lastErr || new Error('登录失败');
}

// ---- 签到状态展示（只读，不代为答题）----
var STATE_LABELS = {
  'first': '今日未签到（首次签到，需抄写 pledge 并答题）',
  'continue': '今日未签到（继续签到，需答题）',
  'restart': '今日未签到（断签重开，需答题）',
  'can_complement': '今日未签到（可补签或重新开始，需答题）'
};

function formatAttendance(stateData, me) {
  var user = (stateData.user && stateData.user.username) || (me && me.username) || '未知';
  var lines = ['账号：' + user];

  if (stateData.state === 'attended') {
    var latest = stateData.latest || {};
    var total = latest.total_days !== undefined ? latest.total_days : '-';
    var cont = latest.continuous_days !== undefined ? latest.continuous_days : '-';
    var n = (Number(latest.bonus) || 0) + (Number(latest.extraAwards) || 0);
    lines.push('✅ 今日已签到：累计 ' + total + ' 次，连续 ' + cont + ' 天');
    lines.push('今日魔力变动：' + (n >= 0 ? '+' : '') + n);
    return { title: '今日已签到', body: lines.join('\n'), openUrl: '' };
  }

  var label = STATE_LABELS[stateData.state] || ('未知状态：' + stateData.state);
  lines.push('⚠️ ' + label);
  if (stateData.missed_days) lines.push('已连续漏签 ' + stateData.missed_days + ' 天（可补签上限 ' + ((stateData.rules && stateData.rules.max_complement) || 7) + ' 天）');
  lines.push('海报答题需本人辨认，点此通知直达签到页。');
  return { title: '北洋园PT 未签到', body: lines.join('\n'), openUrl: PAGE_URL };
}

(async function () {
  var lg = await Login();
  write(String(lg.me.username || ''), KEY.info);

  var r = await httpRequest({
    method: 'GET', url: API + '/attendance',
    headers: Object.assign({}, baseHeaders(false), { 'Cookie': lg.cookie })
  });
  var data = unwrap(r.body);
  var msg;
  if (r.status === 200 && data && data.state) {
    msg = formatAttendance(data, lg.me);
  } else {
    msg = { title: '登录有效', body: '账号：' + (lg.me.username || '') + '\n签到状态查询失败：' + errInfo(r.body, r).msg, openUrl: '' };
  }

  var opts = msg.openUrl ? { 'open-url': msg.openUrl } : undefined;
  $notify('北洋园PT', msg.title, msg.body, opts);
})()
  .catch(function (e) {
    $notify('北洋园PT', '登录保活失败', String((e && e.message) || e), { 'open-url': SITE + '/login' });
  })
  .then(function () { $done(); });
