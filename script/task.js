/**
 * 北洋园PT（tjupt.org）自动登录保活 —— Quantumult X 定时任务脚本
 * 自包含，不依赖 BoxJS / Env.js。
 *
 * [task_local]
 * 10 8 * * * https://raw.githubusercontent.com/hzyj377/tjupt-script/main/script/task.js, tag=北洋园PT签到, enabled=true
 *
 * 数据键（$prefs，与 rewrite.js / capture.js 共用）：
 *   tjupt_cookie       登录 Cookie（抓取脚本自动写入）
 *   tjupt_username     用户名 / 邮箱
 *   tjupt_password     密码
 *   tjupt_days         登录有效期天数，默认 7
 *   tjupt_2fa_code     两步验证 6 位验证码（仅两步验证时需要）
 *   tjupt_cookie_time  Cookie 保存时间（毫秒时间戳）
 *
 * 流程：校验已有 Cookie（GET /api/v2/me）→ 失效则用账号密码重新登录（支持 2FA）
 *      → 保存 Cookie → 读取当日签到状态并通知（答题签到不代为作答）。
 */

var API = 'https://www.tjupt.org/api/v2';
var SITE = 'https://www.tjupt.org';

var KEY = {
  cookie: 'tjupt_cookie',
  time: 'tjupt_cookie_time',
  user: 'tjupt_username',
  pwd: 'tjupt_password',
  days: 'tjupt_days',
  code: 'tjupt_2fa_code',
  info: 'tjupt_user'
};

var UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
var BASE_HEADERS = {
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Origin': SITE,
  'Referer': SITE + '/login',
  'User-Agent': UA
};
var POST_HEADERS = Object.assign({}, BASE_HEADERS, { 'Content-Type': 'application/json' });

var COOKIE_ATTRS = ['expires', 'max-age', 'path', 'domain', 'secure', 'httponly', 'samesite', 'priority', 'partitioned', 'version'];

function read(k) { return String($prefs.valueForKey(k) || ''); }
function write(v, k) { $prefs.setValueForKey(String(v), k); }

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

function parseBody(resp) {
  if (!resp) return null;
  var body = resp.body;
  if (body === undefined || body === null) return null;
  if (typeof body === 'object') return body;
  try { return JSON.parse(body); } catch (e) { return body; }
}

function cookieFromResp(resp) {
  var pairs = parseCookiePairs(headerValue(resp && resp.headers, 'set-cookie'));
  return pairs.map(function (p) { return p[0] + '=' + p[1]; }).join('; ');
}

function errMsg(data, resp) {
  if (data && data.error) {
    var e = data.error;
    return (e.code ? '[' + e.code + '] ' : '') + (e.message || '');
  }
  if (data && data.message) return String(data.message);
  return 'HTTP ' + (resp && resp.status);
}

function stateLabel(state) {
  var map = {
    'first': '今日未签到（首次/重新开始，需答题）',
    'continue': '今日未签到（继续签到，需答题）',
    'restart': '断签，重新开始签到（需答题）',
    'can_complement': '可补签',
    'done': '今日已签到'
  };
  return map[state] || String(state);
}

function httpRequest(opts) {
  return new Promise(function (resolve, reject) {
    if (typeof $task !== 'undefined' && $task && typeof $task.fetch === 'function') {
      $task.fetch(opts).then(function (r) {
        // QX 的 $task.fetch 用 statusCode；部分环境/兼容层用 status
        var st = (r.statusCode !== undefined) ? r.statusCode : r.status;
        resolve({ status: st, headers: r.headers, body: r.body });
      }).catch(reject);
    } else if (typeof $httpClient !== 'undefined' && $httpClient) {
      var fn = (opts.method === 'POST') ? $httpClient.post : $httpClient.get;
      fn(opts, function (err, resp, body) {
        if (err) reject(err);
        else {
          var st2 = resp ? (resp.status !== undefined ? resp.status : resp.statusCode) : 0;
          resolve({ status: st2, headers: (resp && resp.headers) || {}, body: body });
        }
      });
    } else {
      reject(new Error('当前环境不支持网络请求'));
    }
  });
}

(async function () {
  var cookie = read(KEY.cookie);
  var username = read(KEY.user).trim();
  var password = read(KEY.pwd);
  var days = Number(read(KEY.days) || 7);
  if (!days || days <= 0) days = 7;

  // 1) 已有 Cookie：校验是否仍有效
  var me = null;
  if (cookie) {
    try {
      var meResp = await httpRequest({ method: 'GET', url: API + '/me', headers: Object.assign({}, BASE_HEADERS, { 'Cookie': cookie }) });
      if (meResp.status === 200) me = parseBody(meResp);
    } catch (e) { /* 网络异常，按未登录处理 */ }
  }

  // 2) Cookie 无效或不存在 → 用账号密码登录
  if (!me) {
    if (!username || !password) {
      $notify('北洋园PT', 'Cookie 已失效', '请重新登录抓取 Cookie，或在 $prefs 配置 tjupt_username / tjupt_password');
      return;
    }

    // 预热：访问首页，拿可能存在的会话 Cookie
    var preCookie = '';
    try {
      var pre = await httpRequest({
        method: 'GET', url: SITE + '/',
        headers: Object.assign({}, BASE_HEADERS, { 'Accept': 'text/html,application/xhtml+xml' })
      });
      preCookie = cookieFromResp(pre);
    } catch (e) { /* 忽略预热失败 */ }

    var loginHeaders = Object.assign({}, POST_HEADERS);
    if (preCookie) loginHeaders['Cookie'] = preCookie;

    var loginResp = await httpRequest({
      method: 'POST', url: API + '/auth/login', headers: loginHeaders,
      body: JSON.stringify({ username: username, password: password, days: days })
    });
    var data = parseBody(loginResp);
    var collected = [];
    var sc = cookieFromResp(loginResp);
    if (sc) collected.push(sc);

    // 两步验证
    if (data && data.status === 'challenge' && data.challenge) {
      var code = read(KEY.code).trim();
      if (!/^\d{6}$/.test(code)) {
        $notify('北洋园PT', '需要两步验证', '请把 6 位验证码写入数据键 tjupt_2fa_code 后重新运行');
        return;
      }
      var h = Object.assign({}, POST_HEADERS);
      var cc = mergeCookies(preCookie, sc);
      if (cc) h['Cookie'] = cc;
      loginResp = await httpRequest({
        method: 'POST', url: API + '/auth/login/two-factor', headers: h,
        body: JSON.stringify({ challenge: data.challenge, code: code })
      });
      data = parseBody(loginResp);
      var sc2 = cookieFromResp(loginResp);
      if (sc2) collected.push(sc2);
    }

    var newCookie = collected.join('; ');
    if (!newCookie) {
      $notify('北洋园PT', '登录失败', errMsg(data, loginResp));
      return;
    }

    cookie = mergeCookies(read(KEY.cookie), newCookie);
    write(cookie, KEY.cookie);
    write(String(Date.now()), KEY.time);

    // 校验新 Cookie
    try {
      var v = await httpRequest({ method: 'GET', url: API + '/me', headers: Object.assign({}, BASE_HEADERS, { 'Cookie': cookie }) });
      if (v.status === 200) me = parseBody(v);
    } catch (e) { /* ignore */ }
    if (!me) {
      $notify('北洋园PT', '登录后校验未通过', 'Cookie 已保存，但 /api/v2/me 校验失败，请检查账号状态或验证码');
      return;
    }
  }

  // 3) 汇报账号信息 + 当日签到状态（只读）
  var user = (me && (me.username || (me.data && me.data.username))) || username || '未知';
  var level = (me && me.class !== undefined) ? ('Lv.' + me.class) : '';
  write(String(user || ''), KEY.info);

  var attText = '';
  try {
    var attResp = await httpRequest({ method: 'GET', url: API + '/attendance', headers: Object.assign({}, BASE_HEADERS, { 'Cookie': cookie }) });
    if (attResp.status === 200) {
      var att = parseBody(attResp);
      if (att && att.state) attText = '\n签到状态：' + stateLabel(att.state);
    }
  } catch (e) { /* 忽略 */ }

  $notify('北洋园PT', '登录有效', '账号：' + user + (level ? '\n等级：' + level : '') + attText);
})()
  .catch(function (e) { $notify('北洋园PT', '执行异常', String((e && e.message) || e)); })
  .then(function () { $done(); });
