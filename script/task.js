/**
 * 北洋园PT（tjupt.org）全自动签到 —— Quantumult X 定时任务脚本（纯 QX 原生自包含）
 * 不依赖 Mac / Node / Python / BoxJS / Env.js，iOS 与 macOS 的 Quantumult X 均可直接运行。
 *
 * [task_local]
 * 10 8 * * * https://raw.githubusercontent.com/hzyj377/tjupt-script/main/script/task.js#force-timeout=120000, tag=北洋园PT签到, enabled=true
 * （#force-timeout 只是 QX 传给脚本的参数，告诉脚本最长允许运行时间，不会发给服务器）
 *
 * 数据键（$prefs）：
 *   tjupt_cookie          登录 Cookie（抓取脚本自动写入/更新）
 *   tjupt_cookie_time     Cookie 保存时间（毫秒时间戳）
 *   tjupt_username        登录账号（邮箱/用户名，Cookie 失效自动重登用）
 *   tjupt_password        登录密码（自动重登用，强烈建议配置）
 *   tjupt_days            登录有效期天数（可选 1/7/14/30/90，默认 90）
 *   tjupt_totp_secret     两步验证 Base32 密钥（自动计算 6 位 TOTP 验证码）
 *   tjupt_2fa_code        手动兜底 6 位验证码（仅在未配 totp_secret 时生效）
 *   tjupt_llm_url         视觉模型 OpenAI 兼容接口地址，默认 https://open.bigmodel.cn/api/paas/v4/chat/completions
 *   tjupt_llm_key         视觉模型 API Key（必填，脚本用它给海报识图选片）
 *   tjupt_llm_model       模型名，默认 glm-4.6v-flash（智谱免费视觉模型）
 *   tjupt_llm_thinking    是否开启思考模式 enabled/disabled，默认 disabled（更快）
 *   tjupt_auto_complement 断签可补签时是否自动补签：true（默认，补回漏签日）/ false（放弃补签重新开始）
 *   tjupt_user            记录最近成功识别的用户名
 *
 * 流程（参考巴哈姆特脚本的模块化 + 重试 + 汇总通知结构）：
 *   登录（Cookie 校验 → 账号密码重登 + TOTP 2FA，带重试）→ 查询签到状态 →
 *   若未签到：出题 → $task.fetch 用 bodyBytes 无损取海报字节转 base64 → 调多模态模型选片 →
 *   提交答案 → 通知结果（密码错误不盲目重试；答错当天已计入签到不重复提交）。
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
  llmUrl: 'tjupt_llm_url',
  llmKey: 'tjupt_llm_key',
  llmModel: 'tjupt_llm_model',
  llmThinking: 'tjupt_llm_thinking',
  autoComp: 'tjupt_auto_complement',
  info: 'tjupt_user'
};

var UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
var COOKIE_ATTRS = ['expires', 'max-age', 'path', 'domain', 'secure', 'httponly', 'samesite', 'priority', 'partitioned', 'version'];
var RETRY_TIMES = 2;      // 单次 HTTP 请求在超时/5xx 时的重试次数
var RETRY_DELAY = 1200;
var LOGIN_RETRIES = 3;    // 登录整体重试次数
var LOGIN_INTERVAL = 1500;
var QUIZ_RETRIES = 2;     // 出题/识图/提交过程中可恢复错误的最大尝试轮数

function read(k) { return String($prefs.valueForKey(k) || ''); }
function write(v, k) { $prefs.setValueForKey(String(v), k); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// ---- 总运行时长兜底（配合 URL #force-timeout=120000）----
var MAX_RUN_MS = 115000;
try {
  var envArgs = (typeof $environment !== 'undefined' && $environment && $environment.variables) || {};
  if (envArgs['force-timeout']) {
    var ft = parseInt(envArgs['force-timeout'], 10);
    if (ft > 10000) MAX_RUN_MS = ft - 5000;
  }
} catch (e) { /* ignore */ }

var finished = false;
function finishNotify(title, sub, body, openUrl) {
  if (finished) return;
  finished = true;
  console.log('[tjupt] ' + sub + ' | ' + String(body || '').replace(/\n/g, ' / '));
  var opts = openUrl ? { 'open-url': openUrl } : undefined;
  try { $notify(title, sub, body, opts); } catch (e) { $notify(title, sub, body); }
  $done();
}
setTimeout(function () {
  finishNotify('北洋园PT', '签到脚本执行超时', '运行超过 ' + Math.round(MAX_RUN_MS / 1000) + ' 秒被主动结束（已完成的签到不受影响，可点进页面确认今日状态）。', PAGE_URL);
}, MAX_RUN_MS);

// ---- 基础工具 ----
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
    var name = m[1].trim(), value = m[2].trim();
    if (!name) continue;
    if (COOKIE_ATTRS.indexOf(name.toLowerCase()) > -1) continue;
    pairs.push([name, value]);
  }
  return pairs;
}

function mergeCookies(oldRaw, newRaw) {
  var map = {};
  parseCookiePairs(oldRaw).forEach(function (p) { map[p[0]] = p[1]; });
  parseCookiePairs(newRaw).forEach(function (p) { map[p[0]] = p[1]; });
  return Object.keys(map).map(function (k) { return k + '=' + map[k]; }).join('; ');
}

function cookieFromResp(resp) {
  return parseCookiePairs(headerValue(resp && resp.headers, 'set-cookie'))
    .map(function (p) { return p[0] + '=' + p[1]; }).join('; ');
}

function parseJson(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === 'object') return body;
  try { return JSON.parse(body); } catch (e) { return null; }
}

function unwrap(body) {
  var j = parseJson(body);
  if (j && typeof j === 'object' && j.data && typeof j.data === 'object') return j.data;
  return j;
}

// 将 $task.fetch 返回的 bodyBytes（普通数组/TypedArray/ArrayBuffer）转成 Uint8Array
function bodyBytesToUint8(bb) {
  if (!bb) return null;
  if (bb instanceof ArrayBuffer) return new Uint8Array(bb);
  if (ArrayBuffer.isView && ArrayBuffer.isView(bb)) return new Uint8Array(bb.buffer, bb.byteOffset || 0, bb.byteLength);
  if (typeof bb.length === 'number') return new Uint8Array(bb);
  return null;
}

var B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function bytesToBase64(bytes) {
  var out = '', len = bytes.length;
  for (var i = 0; i < len; i += 3) {
    var b0 = bytes[i] & 255, b1 = (i + 1 < len) ? bytes[i + 1] & 255 : 0, b2 = (i + 2 < len) ? bytes[i + 2] & 255 : 0;
    out += B64_CHARS.charAt(b0 >> 2);
    out += B64_CHARS.charAt(((b0 & 3) << 4) | (b1 >> 4));
    out += (i + 1 < len) ? B64_CHARS.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '=';
    out += (i + 2 < len) ? B64_CHARS.charAt(b2 & 63) : '=';
  }
  return out;
}

// ---- 网络请求（超时/5xx 自动重试；QX $task.fetch 的 timeout 单位为毫秒）----
function isRetryableStatus(st) {
  if (st === undefined || st === null || st === 0) return true;
  if (st === 408 || st === 429) return true;
  return st >= 500;
}
function isTimeoutBody(body) {
  return typeof body === 'string' && /"error"\s*:\s*"timeout"/i.test(body);
}

function httpRequest(opts) {
  var timeoutMs = opts.timeout || 25000;
  return new Promise(function (resolve, reject) {
    var attempt = 0;
    function run() {
      function settle(ok, val) {
        var retryable = ok ? (isRetryableStatus(val.status) || isTimeoutBody(val.body)) : true;
        if (retryable && attempt < RETRY_TIMES) {
          attempt++;
          setTimeout(run, RETRY_DELAY * attempt);
        } else if (ok) resolve(val);
        else reject(val instanceof Error ? val : new Error(String((val && (val.error || val.message)) || JSON.stringify(val) || val)));
      }
      var req = {
        url: opts.url,
        method: opts.method || 'GET',
        headers: opts.headers || {},
        timeout: timeoutMs,
        opts: opts.qxOpts || { 'auto-cookie': false }
      };
      if (opts.body !== undefined) req.body = opts.body;
      $task.fetch(req).then(function (r) {
        settle(true, { status: (r.statusCode !== undefined ? r.statusCode : r.status), headers: r.headers || {}, body: r.body, bodyBytes: r.bodyBytes });
      }).catch(function (e) { settle(false, e); });
    }
    run();
  });
}

function errInfo(body, resp) {
  var j = parseJson(body) || {};
  var e = j.error || {};
  var code = e.code || '';
  var msg = e.message || j.message || ('HTTP ' + (resp && resp.status));
  var det = e.details || e.data || {};
  if (det.remaining_attempts !== undefined && det.remaining_attempts !== null) {
    msg += '（剩余尝试次数：' + det.remaining_attempts + '）';
  }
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
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return out;
}

function sha1(bytes) {
  var msg = Array.prototype.slice.call(bytes);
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
  [h0, h1, h2, h3, h4].forEach(function (h) { out.push((h >>> 24) & 255, (h >>> 16) & 255, (h >>> 8) & 255, h & 255); });
  return out;
}

function hmacSha1(keyBytes, msgBytes) {
  var k = Array.prototype.slice.call(keyBytes);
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

// ---- 登录 ----
async function fetchMe(cookie) {
  var r = await httpRequest({
    method: 'GET', url: API + '/me',
    headers: Object.assign({}, baseHeaders(false), { 'Cookie': cookie })
  });
  if (r.status !== 200) return null;
  var me = unwrap(r.body);
  return (me && (me.username || me.id)) ? me : null;
}

async function loginOnce(username, password, days) {
  var preCookie = '';
  try {
    var pre = await httpRequest({
      method: 'GET', url: SITE + '/',
      headers: { 'Accept': 'text/html,application/xhtml+xml', 'User-Agent': UA },
      qxOpts: { 'auto-cookie': false }
    });
    preCookie = cookieFromResp(pre);
  } catch (e) { /* 预热失败可忽略 */ }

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

  if (d.challenge && d.status !== 'ok') {
    var code = getTwoFactorCode();
    if (!code) {
      var e2 = new Error('账号需两步验证，请在 QX 数据键 tjupt_totp_secret 填两步验证密钥（或临时填 tjupt_2fa_code）');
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
      // 可能是 TOTP 跨了 30 秒窗口：密钥自动算码可交给外层重试一次
      var ei2 = errInfo(resp.body, resp);
      var eT = new Error('两步验证未通过：' + ei2.msg);
      if (ei2.code === 'invalid_two_factor_code' && !read(KEY.totp).trim()) eT.fatal = true;
      throw eT;
    }
  } else if (d.status !== 'ok') {
    var ei = errInfo(resp.body, resp);
    var e1 = new Error(ei.msg + (ei.code ? ' [' + ei.code + ']' : ''));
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
    try { me = await fetchMe(cookie); if (me) return { me: me, cookie: cookie }; } catch (e) { /* 按失效处理 */ }
  }
  var username = read(KEY.user).trim();
  var password = read(KEY.pwd);
  var days = parseInt(read(KEY.days) || '90', 10);
  if ([1, 7, 14, 30, 90].indexOf(days) === -1) days = 90;
  if (!username || !password) {
    throw new Error('Cookie 已失效，且未配置 tjupt_password 自动重登（请到站点重新登录一次让抓包续期，或在 QX 数据键填 tjupt_password）');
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

// ---- 视觉识图：多模态模型选片 ----
async function recognizePoster(imageBase64, choices) {
  var url = read(KEY.llmUrl).trim() || 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
  var key = read(KEY.llmKey).trim();
  var model = read(KEY.llmModel).trim() || 'glm-4.6v-flash';
  if (!key) {
    var e0 = new Error('未配置视觉模型 API Key（请在 QX 数据键 tjupt_llm_key 填写，例如智谱免费 glm-4.6v-flash 的 Key）');
    e0.noKey = true;
    throw e0;
  }

  var listText = choices.map(function (c, i) { return i + '. ' + c; }).join('\n');
  var prompt =
    '这是一道影视海报识图选择题。请仔细观察这张海报：识别海报上的片名文字（含中英文、艺术字、角标）、画面风格、演员与题材元素，' +
    '并从下面候选片名里选出与海报对应的那一个（候选包含电影、电视剧或综艺，注意区分同名第几季/年份）\n' +
    '候选列表：\n' + listText + '\n' +
    '只输出一个 JSON，不要输出其它文字或代码块，格式：{"index": 数字序号, "title": "对应片名", "reason": "一句话理由"}';

  var payload = {
    model: model,
    messages: [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + imageBase64 } },
        { type: 'text', text: prompt }
      ]
    }],
    temperature: 0
  };
  if (/bigmodel\.cn|^glm-/i.test(url + ' ' + model)) {
    payload.thinking = { type: read(KEY.llmThinking).trim() === 'enabled' ? 'enabled' : 'disabled' };
  }

  var r = await httpRequest({
    method: 'POST', url: url,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + key,
      'Accept': 'application/json'
    },
    body: JSON.stringify(payload),
    timeout: 60000,
    qxOpts: { 'auto-cookie': false, 'redirection': true }
  });

  if (r.status < 200 || r.status >= 300) {
    var errBody = String(r.body || '').slice(0, 260);
    var err = new Error('视觉模型接口返回 HTTP ' + r.status + '：' + errBody);
    if (r.status >= 400 && r.status < 500 && r.status !== 429) err.fatal = true;
    throw err;
  }

  var j = parseJson(r.body) || {};
  var rawContent = '';
  try { rawContent = j.choices[0].message.content; } catch (e) { rawContent = ''; }
  if (Array.isArray(rawContent)) {
    rawContent = rawContent.map(function (p) { return (p && (p.text || p.content)) || ''; }).join('');
  }
  var content = String(rawContent || '').replace(/```json|```/g, '').trim();

  var picked = null, mIdx = content.match(/"index"\s*:\s*(-?\d+)/);
  if (mIdx) picked = { index: parseInt(mIdx[1], 10) };
  if (!picked) {
    var exact = /^\s*(\d+)\s*$/.exec(content);
    if (exact) picked = { index: parseInt(exact[1], 10) };
  }
  if (!picked || isNaN(picked.index) || picked.index < 0 || picked.index >= choices.length) {
    throw new Error('无法从模型回复中解析出有效选项：' + content.slice(0, 160));
  }
  picked.title = choices[picked.index];
  return picked;
}

// ---- 签到主流程 ----
function modeForState(state, autoComp) {
  if (state === 'restart') return 'restart';
  if (state === 'can_complement') return autoComp ? 'complement' : 'restart';
  return 'continue'; // first / continue
}

async function getAttendance(cookie) {
  var r = await httpRequest({
    method: 'GET', url: API + '/attendance',
    headers: Object.assign({}, baseHeaders(false), { 'Cookie': cookie })
  });
  return { status: r.status, data: unwrap(r.body), raw: r };
}

async function runQuiz(cookie, stateData, autoComp) {
  var state = stateData.state;
  var mode = modeForState(state, autoComp);
  var lastErr = null;

  for (var attempt = 0; attempt < QUIZ_RETRIES; attempt++) {
    try {
      // 1) 出题
      var cr = await httpRequest({
        method: 'POST', url: API + '/attendance/challenges',
        headers: Object.assign({}, baseHeaders(true), { 'Cookie': cookie }),
        body: '{}'
      });
      var cd = unwrap(cr.body);
      if (cr.status !== 201 && cr.status !== 200) {
        var ce = errInfo(cr.body, cr);
        if (ce.code === 'attendance_already_done') return { done: true, already: true, body: '今日已签到（服务端确认已签过）' };
        throw new Error('出题失败：' + ce.msg + (ce.code ? ' [' + ce.code + ']' : ''));
      }
      if (!cd || !cd.challenge_id || !cd.choices || !cd.choices.length) throw new Error('出题响应缺少字段');

      // 2) 拉海报并用 bodyBytes 无损转 base64
      var imgUrl = String(cd.image_url || '');
      if (imgUrl.charAt(0) === '/') imgUrl = SITE + imgUrl;
      var ir = await httpRequest({
        method: 'GET', url: imgUrl,
        headers: Object.assign({}, baseHeaders(false), { 'Cookie': cookie })
      });
      var bytes = bodyBytesToUint8(ir.bodyBytes);
      if (ir.status !== 200 || !bytes || !bytes.length) {
        throw new Error('海报下载失败：status=' + ir.status + ' bodyBytes=' + (bytes ? bytes.length : 'null'));
      }
      var b64 = bytesToBase64(bytes);

      // 3) 视觉模型识图选片
      var pick = await recognizePoster(b64, cd.choices);

      // 4) 提交答案
      var subBody = { challenge_id: cd.challenge_id, choice: pick.index, mode: mode };
      if (state === 'first' && stateData.rules && stateData.rules.pledge) {
        subBody.pledge = stateData.rules.pledge;
      }
      var sr = await httpRequest({
        method: 'POST', url: API + '/attendance',
        headers: Object.assign({}, baseHeaders(true), { 'Cookie': cookie }),
        body: JSON.stringify(subBody),
        timeout: 25000
      });

      var sd = unwrap(sr.body);
      if (sr.status === 201 || sr.status === 200) {
        var rec = (sd && sd.record) || {};
        var correct = !!(sd && sd.correct);
        var n = (Number(rec.bonus) || 0) + (Number(rec.extraAwards) || 0);
        var lines = [
          (correct ? '答对了！' : '答案有误（今日已计入签到）') + ' 选择：' + pick.index + '. ' + pick.title,
          '模式：' + (mode === 'complement' ? ('补签（含补签 ' + (rec.complement || 0) + ' 天）') : mode === 'restart' ? '重新开始' : '正常签到'),
          '连续签到 ' + (rec.continuous_days !== undefined ? rec.continuous_days : '-') + ' 天，累计 ' + (rec.total_days !== undefined ? rec.total_days : '-') + ' 次',
          '今日魔力变动：' + (n >= 0 ? '+' : '') + n
        ];
        return { done: true, correct: correct, title: correct ? '自动签到成功' : '自动签到完成（答错）', body: lines.join('\n') };
      }

      var se = errInfo(sr.body, sr);
      if (se.code === 'attendance_already_done') return { done: true, already: true, body: '今日已签到（服务端确认已签过）' };
      lastErr = new Error('提交签到失败：' + se.msg + (se.code ? ' [' + se.code + ']' : ''));
      if (se.code !== 'attendance_challenge_expired' && se.code !== 'attendance_mode_changed') throw lastErr;
    } catch (e) {
      lastErr = e;
      if (e && (e.noKey || e.fatal)) throw e;
    }
  }
  throw lastErr || new Error('自动答题未成功');
}

(async function () {
  var lg = await Login();
  write(String(lg.me.username || ''), KEY.info);
  var cookie = lg.cookie;

  var att = await getAttendance(cookie);
  if (att.status !== 200 || !att.data || !att.data.state) {
    finishNotify('北洋园PT', '登录有效，状态查询失败', '账号：' + (lg.me.username || '') + '\n签到状态查询异常：' + errInfo(att.raw.body, att.raw).msg, PAGE_URL);
    return;
  }

  var d = att.data;
  if (d.state === 'attended') {
    var l0 = d.latest || {};
    var n0 = (Number(l0.bonus) || 0) + (Number(l0.extraAwards) || 0);
    finishNotify('北洋园PT', '今日已签到',
      '账号：' + (lg.me.username || '') + '\n今日已签到：累计 ' + (l0.total_days || '-') + ' 次，连续 ' + (l0.continuous_days || '-') + ' 天\n今日魔力变动：' + (n0 >= 0 ? '+' : '') + n0);
    return;
  }

  // 缺识图 Key 时不调用出题接口，避免白白消耗换题次数
  if (!read(KEY.llmKey).trim()) {
    finishNotify('北洋园PT', '未签到：缺少识图 API Key',
      '请在 QX 数据键 tjupt_llm_key 填入视觉模型 Key（默认适配智谱免费 glm-4.6v-flash，也可在 tjupt_llm_url / tjupt_llm_model 换其它 OpenAI 兼容接口）。\n点此手动签到。', PAGE_URL);
    return;
  }

  var autoComp = read(KEY.autoComp).trim() !== 'false';
  try {
    var res = await runQuiz(cookie, d, autoComp);
    if (res.already) finishNotify('北洋园PT', '今日已签到', res.body);
    else finishNotify('北洋园PT', res.title, res.body, res.correct ? '' : PAGE_URL);
  } catch (e) {
    if (e && e.noKey) {
      finishNotify('北洋园PT', '未签到：缺少识图 API Key', e.message + '\n点此手动签到。', PAGE_URL);
    } else {
      finishNotify('北洋园PT', '自动签到未完成', String((e && e.message) || e) + '\n点此手动处理。', PAGE_URL);
    }
  }
})().catch(function (e) {
  finishNotify('北洋园PT', '签到脚本异常', String((e && e.message) || e), PAGE_URL);
});
