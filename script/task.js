/**
 * 北洋园PT（tjupt.org）自动登录 - QuanX / BoxJS（Env.js）
 *
 * 用法：把本脚本作为 BoxJS 应用脚本（或 QuanX 普通脚本）运行。
 * 需要的数据键（可在 BoxJS「数据」页填写，或由 tjupt_cookie.js 自动记录）：
 *   tjupt_username   用户名/邮箱（必填）
 *   tjupt_password   密码（必填；可设 tjupt_save_password=true 让抓包脚本自动记录）
 *   tjupt_days       登录有效期天数，默认 7
 *   tjupt_2fa_code   两步验证 6 位验证码（仅两步验证时需要）
 *
 * 接口：
 *   POST /api/v2/auth/login             { username, password, days }
 *   POST /api/v2/auth/login/two-factor  { challenge, code }
 *   GET  /api/v2/me                     校验并读取账号信息
 */

const $ = new Env('北洋园PT 自动登录');

const API = 'https://www.tjupt.org/api/v2';
const SITE = 'https://www.tjupt.org';

const KEY = {
  cookie: 'tjupt_cookie',
  time: 'tjupt_cookie_time',
  user: 'tjupt_username',
  pwd: 'tjupt_password',
  days: 'tjupt_days',
  code: 'tjupt_2fa_code',
  info: 'tjupt_user'
};

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const BASE_HEADERS = {
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Origin': SITE,
  'Referer': SITE + '/login',
  'User-Agent': UA
};
const POST_HEADERS = Object.assign({}, BASE_HEADERS, {
  'Content-Type': 'application/json'
});

const COOKIE_ATTRS = ['expires', 'max-age', 'path', 'domain', 'secure', 'httponly', 'samesite', 'priority', 'partitioned', 'version'];

function headerValue(headers, name) {
  if (!headers) return '';
  const target = String(name).toLowerCase();
  const keys = Object.keys(headers);
  for (let i = 0; i < keys.length; i++) {
    if (String(keys[i]).toLowerCase() === target) return headers[keys[i]];
  }
  return '';
}

function parseCookiePairs(raw) {
  const text = Array.isArray(raw) ? raw.join(', ') : String(raw || '');
  const pairs = [];
  const re = /(?:^|[;,]\s*)([^=;\s,]+)=([^;]*)/g;
  let m;
  while ((m = re.exec(text))) {
    const name = m[1].trim();
    const value = m[2].trim();
    if (!name) continue;
    if (COOKIE_ATTRS.indexOf(name.toLowerCase()) > -1) continue;
    pairs.push([name, value]);
  }
  return pairs;
}

function mergeCookies(oldRaw, newRaw) {
  const map = {};
  const oldPairs = parseCookiePairs(oldRaw);
  for (let i = 0; i < oldPairs.length; i++) map[oldPairs[i][0]] = oldPairs[i][1];
  const newPairs = parseCookiePairs(newRaw);
  for (let i = 0; i < newPairs.length; i++) map[newPairs[i][0]] = newPairs[i][1];
  return Object.keys(map).map(k => k + '=' + map[k]).join('; ');
}

function parseBody(resp) {
  if (!resp) return null;
  const body = resp.body;
  if (body === undefined || body === null) return null;
  if (typeof body === 'object') return body;
  try { return JSON.parse(body); } catch (e) { return body; }
}

function cookieFromResp(resp) {
  const pairs = parseCookiePairs(headerValue(resp && resp.headers, 'set-cookie'));
  return pairs.map(p => p[0] + '=' + p[1]).join('; ');
}

function errMsg(data, resp) {
  if (data && data.error) {
    const e = data.error;
    return (e.code ? '[' + e.code + '] ' : '') + (e.message || '');
  }
  if (data && data.message) return String(data.message);
  return 'HTTP ' + (resp && resp.status);
}

async function http(opts) {
  if (opts.method === 'GET' && typeof $.get === 'function') return await $.get(opts);
  if (opts.method === 'POST' && typeof $.post === 'function') return await $.post(opts);
  if (typeof $task !== 'undefined' && $task && typeof $task.fetch === 'function') {
    const r = await $task.fetch({
      url: opts.url,
      method: opts.method,
      headers: opts.headers,
      body: opts.body
    });
    return { status: r.status, headers: r.headers, body: r.body };
  }
  if (typeof $httpClient !== 'undefined' && $httpClient) {
    const fn = opts.method === 'GET' ? $httpClient.get : $httpClient.post;
    return await fn(opts);
  }
  throw new Error('当前环境不支持 $.get / $.post');
}

!(async () => {
  const username = String($.getdata(KEY.user) || '').trim();
  const password = String($.getdata(KEY.pwd) || '');
  let days = Number($.getdata(KEY.days) || 7);
  if (!days || days <= 0) days = 7;

  if (!username || !password) {
    $.msg('北洋园PT', '未配置账号', '请先填写数据键 tjupt_username 和 tjupt_password（可设 tjupt_save_password=true 让抓包脚本自动记录）');
    return;
  }

  // 预热：先访问首页，拿可能存在的 CSRF/会话 Cookie
  let preCookie = '';
  try {
    const pre = await http({
      method: 'GET',
      url: SITE + '/',
      headers: Object.assign({}, BASE_HEADERS, { 'Accept': 'text/html,application/xhtml+xml' })
    });
    preCookie = cookieFromResp(pre);
    if (preCookie) $.log('预热 Cookie: ' + preCookie.slice(0, 60));
  } catch (e) {
    $.log('预热失败: ' + e);
  }

  const loginHeaders = Object.assign({}, POST_HEADERS);
  if (preCookie) loginHeaders['Cookie'] = preCookie;

  let resp = await http({
    method: 'POST',
    url: API + '/auth/login',
    headers: loginHeaders,
    body: JSON.stringify({ username: username, password: password, days: days })
  });
  let data = parseBody(resp);
  $.log('登录响应: ' + JSON.stringify(data).slice(0, 500));

  const collected = [];
  const loginCookie = cookieFromResp(resp);
  if (loginCookie) collected.push(loginCookie);

  // 两步验证
  if (data && data.status === 'challenge' && data.challenge) {
    const code = String($.getdata(KEY.code) || '').trim();
    if (!/^\d{6}$/.test(code)) {
      $.msg('北洋园PT', '需要两步验证', '请把 6 位验证码写入数据键 tjupt_2fa_code 后重新运行');
      return;
    }
    const h = Object.assign({}, POST_HEADERS);
    const challengeCookie = mergeCookies(preCookie, loginCookie);
    if (challengeCookie) h['Cookie'] = challengeCookie;
    resp = await http({
      method: 'POST',
      url: API + '/auth/login/two-factor',
      headers: h,
      body: JSON.stringify({ challenge: data.challenge, code: code })
    });
    data = parseBody(resp);
    const twoCookie = cookieFromResp(resp);
    if (twoCookie) collected.push(twoCookie);
    $.log('两步验证响应: ' + JSON.stringify(data).slice(0, 500));
  }

  const newCookie = collected.join('; ');
  if (!newCookie) {
    $.msg('北洋园PT', '登录失败', errMsg(data, resp));
    return;
  }

  const oldCookie = String($.getdata(KEY.cookie) || '');
  const cookie = mergeCookies(oldCookie, newCookie);
  $.setdata(cookie, KEY.cookie);
  $.setdata(String(Date.now()), KEY.time);

  // 校验登录状态并读取账号信息
  let me = null;
  try {
    const r = await http({
      method: 'GET',
      url: API + '/me',
      headers: Object.assign({}, BASE_HEADERS, { 'Cookie': cookie })
    });
    me = parseBody(r);
  } catch (e) {
    $.log('获取 /me 失败: ' + e);
  }

  const user = (me && (me.username || (me.data && me.data.username))) || username;
  const level = me && me.class !== undefined ? ('Lv.' + me.class) : '';
  $.setdata(String(user || ''), KEY.info);

  $.msg('北洋园PT', '自动登录成功', '账号：' + user + (level ? '\n等级：' + level : '') + '\nCookie 已保存');
})()
  .catch(e => $.msg('北洋园PT', '执行异常', String((e && e.message) || e)))
  .finally(() => $.done());
