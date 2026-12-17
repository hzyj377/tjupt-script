/**
 * 北洋园PT（tjupt.org）登录 Cookie 抓取 - QuanX 重写脚本
 * 环境：QuanX / Surge / Loon / BoxJS（Env.js）
 *
 * QuanX 重写规则（放在 [rewrite_local]，用 script-response-body 才能拿到请求体/响应体）：
 * ^https?://(www\.)?tjupt\.org/api/v2/auth/login(/two-factor)? url script-response-body tjupt_cookie.js
 *
 * 功能：
 * 1. 命中登录接口响应时解析 Set-Cookie，保存到数据键 tjupt_cookie；
 * 2. 顺手记录用户名 tjupt_username、登录天数 tjupt_days；
 * 3. 默认不记录密码；把 tjupt_save_password 设为 true 后，手动登录时会自动记录密码；
 * 4. 两步验证时先暂存中间 Cookie 到 tjupt_challenge_cookie，验证成功后自动合并。
 */

const $ = new Env('北洋园PT Cookie抓取');

const KEY = {
  cookie: 'tjupt_cookie',
  time: 'tjupt_cookie_time',
  user: 'tjupt_username',
  pwd: 'tjupt_password',
  days: 'tjupt_days',
  savePwd: 'tjupt_save_password',
  challenge: 'tjupt_challenge_cookie'
};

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

// 从 Set-Cookie（数组或逗号/分号拼接字符串）中提取 name=value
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

function parseJson(text) {
  if (!text) return null;
  if (typeof text === 'object') return text;
  try { return JSON.parse(text); } catch (e) { return null; }
}

const request = $request || {};
const response = $response || {};
const url = String(request.url || '');
const isTwoFactor = /\/auth\/login\/two-factor(?:$|\?)/i.test(url);

// 1) 记录用户名（密码默认不记录）
const reqJson = parseJson(request.body);
if (reqJson && reqJson.username) {
  $.setdata(String(reqJson.username), KEY.user);
  if (reqJson.days) $.setdata(String(reqJson.days), KEY.days);
  if (String($.getdata(KEY.savePwd)) === 'true' && reqJson.password) {
    $.setdata(String(reqJson.password), KEY.pwd);
  }
}

// 2) 抓取并保存 Cookie
const setCookie = headerValue(response.headers, 'set-cookie');
const respJson = parseJson(response.body);
const loginOk = isTwoFactor || (respJson && respJson.status === 'ok');

if (setCookie && loginOk) {
  const oldCookie = String($.getdata(KEY.cookie) || '');
  const challengeCookie = String($.getdata(KEY.challenge) || '');
  const cookie = mergeCookies(mergeCookies(oldCookie, challengeCookie), setCookie);
  $.setdata(cookie, KEY.cookie);
  $.setdata(String(Date.now()), KEY.time);
  $.setdata('', KEY.challenge);
  const user = (reqJson && reqJson.username) || $.getdata(KEY.user) || '';
  $.msg('北洋园PT', '登录成功', (user ? '账号：' + user + '\n' : '') + 'Cookie 已保存');
} else if (setCookie && respJson && respJson.status === 'challenge') {
  const oldChallenge = String($.getdata(KEY.challenge) || '');
  $.setdata(mergeCookies(oldChallenge, setCookie), KEY.challenge);
  $.log('登录需要两步验证，已暂存中间 Cookie');
} else {
  $.msg('北洋园PT', '未抓到 Cookie', '请确认重写规则命中 /api/v2/auth/login 的响应');
}

// 3) 原样返回响应体
if (response.body !== undefined) $.done({ body: response.body });
else $.done();
