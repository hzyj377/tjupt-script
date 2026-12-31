/**
 * 北洋园PT（tjupt.org）任意请求头 Cookie 抓取 —— Quantumult X 重写脚本
 * 自包含，不依赖 BoxJS / Env.js。
 *
 * 重写规则（[rewrite_local]）：
 * ^https?:\/\/(www\.)?tjupt\.org\/ url script-request-header https://raw.githubusercontent.com/hzyj377/tjupt-script/main/script/capture.js
 *
 * 用途：已登录状态下，浏览器/App 只要访问 tjupt.org 任意页面，
 *       就把请求头里的 Cookie 合并保存到 tjupt_cookie（与 rewrite.js / task.js 共用同一键）。
 * 注意：需要 [mitm] hostname 包含 tjupt.org 和 www.tjupt.org。
 */

var KEY_COOKIE = 'tjupt_cookie';
var KEY_TIME = 'tjupt_cookie_time';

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

var request = (typeof $request !== 'undefined' && $request) ? $request : {};
var cookie = headerValue(request.headers, 'cookie');

// 过滤掉明显不是登录态的请求（没有 cookie 或太短）
if (cookie && cookie.length >= 10) {
  var merged = mergeCookies(read(KEY_COOKIE), cookie);
  if (merged !== read(KEY_COOKIE)) {
    write(merged, KEY_COOKIE);
    write(String(Date.now()), KEY_TIME);
  }
}

$done();
