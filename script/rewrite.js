/**
 * 北洋园PT（tjupt.org）登录响应 Cookie 抓取 —— Quantumult X 重写脚本
 * 自包含，不依赖 BoxJS / Env.js。
 *
 * 重写规则（[rewrite_local]）：
 * ^https?:\/\/(www\.)?tjupt\.org\/api\/v2\/auth\/login(\/two-factor)?(\?.*)?$ url script-response-body https://raw.githubusercontent.com/hzyj377/tjupt-script/main/script/rewrite.js
 *
 * 功能：
 * 1. 命中登录接口响应时解析 Set-Cookie，合并保存到数据键 tjupt_cookie；
 * 2. 顺手记录用户名 tjupt_username、登录有效期 tjupt_days；
 * 3. 默认不记录密码；把 tjupt_save_password 设为 true 后，登录时会自动记录密码；
 * 4. 两步验证（status=challenge）时先暂存中间 Cookie 到 tjupt_challenge_cookie，验证成功后自动合并。
 */

var KEY = {
  cookie: 'tjupt_cookie',
  time: 'tjupt_cookie_time',
  user: 'tjupt_username',
  pwd: 'tjupt_password',
  days: 'tjupt_days',
  savePwd: 'tjupt_save_password',
  challenge: 'tjupt_challenge_cookie'
};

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

// 从 Set-Cookie（数组或逗号/分号拼接字符串）中提取 name=value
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

function parseJson(text) {
  if (!text) return null;
  if (typeof text === 'object') return text;
  try { return JSON.parse(text); } catch (e) { return null; }
}

var request = (typeof $request !== 'undefined' && $request) ? $request : {};
var response = (typeof $response !== 'undefined' && $response) ? $response : {};
var url = String(request.url || '');
var isTwoFactor = /\/auth\/login\/two-factor(?:$|\?)/i.test(url);

// 1) 记录用户名（密码默认不记录）
var reqJson = parseJson(request.body);
if (reqJson && reqJson.username) {
  write(reqJson.username, KEY.user);
  if (reqJson.days) write(reqJson.days, KEY.days);
  if (read(KEY.savePwd) === 'true' && reqJson.password) {
    write(reqJson.password, KEY.pwd);
  }
}

// 2) 抓取并保存 Cookie
var setCookie = headerValue(response.headers, 'set-cookie');
var respJson = parseJson(response.body);
var loginOk = isTwoFactor || (respJson && respJson.status === 'ok');

if (setCookie && loginOk) {
  var cookie = mergeCookies(mergeCookies(read(KEY.cookie), read(KEY.challenge)), setCookie);
  write(cookie, KEY.cookie);
  write(String(Date.now()), KEY.time);
  write('', KEY.challenge);
  var user = (reqJson && reqJson.username) || read(KEY.user) || '';
  $notify('北洋园PT', '登录成功', (user ? '账号：' + user + '\n' : '') + 'Cookie 已保存');
} else if (setCookie && respJson && respJson.status === 'challenge') {
  write(mergeCookies(read(KEY.challenge), setCookie), KEY.challenge);
} else if (setCookie) {
  $notify('北洋园PT', '登录接口返回了 Cookie 但未识别状态', '请检查响应：' + String(response.body || '').slice(0, 200));
}

// 3) 原样返回响应体
if (typeof response.body !== 'undefined') $done({ body: response.body });
else $done();
