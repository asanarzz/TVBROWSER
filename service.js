// TV Browser proxy service. Runs inside the TV (webOS JS service, Node 0.12, ES5 only).
var Service = require('webos-service');
var http = require('http'), https = require('https'), url = require('url'), zlib = require('zlib');
var PORT = parseInt(process.env.PROXY_PORT || '8787', 10);
var ALLOW_LOCAL = !!process.env.ALLOW_LOCAL;
var service = new Service('com.asanarzz.tvbrowser.service');
var server = null, subs = [], keep = null;
var ADS = ['doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'google-analytics.com', 'googletagmanager.com',
  'adservice.google.com', 'scorecardresearch.com', 'taboola.com', 'outbrain.com', 'adnxs.com', 'criteo.com', 'facebook.net'];

function inList(h, L) {
  for (var i = 0; i < L.length; i++) { var d = L[i]; if (h === d || h.slice(-(d.length + 1)) === '.' + d) return true; }
  return false;
}
function isPrivate(h) {
  if (h === 'localhost' || h.slice(-6) === '.local') return true;
  var m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (m) {
    var a = +m[1], b = +m[2];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return h.indexOf(':') > -1;
}
function prox(u) { return '/p?u=' + encodeURIComponent(u); }
function rewriteUrl(v, base) {
  v = (v || '').replace(/&amp;/g, '&').replace(/^\s+|\s+$/g, '');
  if (!v || v.charAt(0) === '#') return v;
  if (/^(javascript|data|mailto|tel|about|blob):/i.test(v)) return v;
  var abs;
  try { abs = url.resolve(base, v); } catch (e) { return v; }
  var p = url.parse(abs);
  if (p.protocol !== 'http:' && p.protocol !== 'https:') return v;
  var hash = p.hash || '';
  if (hash) abs = abs.slice(0, abs.length - hash.length);
  return prox(abs) + hash;
}
function rewriteCss(css, base) {
  css = css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, function (m, q, u) { return 'url(' + q + rewriteUrl(u, base) + q + ')'; });
  css = css.replace(/@import\s+(['"])([^'"]+)\1/gi, function (m, q, u) { return '@import ' + q + rewriteUrl(u, base) + q; });
  return css;
}
function esc(s) { return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;'); }
function attrVal(attrs, name) {
  var m = new RegExp('\\s' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i').exec(attrs);
  return m ? (m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4])) : null;
}
function rewriteHtml(html, base) {
  var bm = /<base\b[^>]*\shref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html);
  if (bm) {
    var bv = bm[2] !== undefined ? bm[2] : (bm[3] !== undefined ? bm[3] : bm[4]);
    try { base = url.resolve(base, bv.replace(/&amp;/g, '&')); } catch (e) { }
  }
  html = html.replace(/<base\b[^>]*>/gi, '');
  html = html.replace(/\sintegrity\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  html = html.replace(/<form\b([^>]*)>/gi, function (m, attrs) {
    var act = attrVal(attrs, 'action'), method = (attrVal(attrs, 'method') || 'get').toLowerCase();
    var target;
    try { target = url.resolve(base, (act || '').replace(/&amp;/g, '&') || base); } catch (e) { return m; }
    attrs = attrs.replace(/\saction\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, '');
    if (method === 'post') return '<form' + attrs + ' action="' + esc(prox(target)) + '">';
    return '<form' + attrs + ' action="/p"><input type="hidden" name="__u" value="' + esc(target) + '">';
  });
  html = html.replace(/(\s)(href|src|poster|data-src|data-original|data-href)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    function (m, sp, name, full, d, s, n) {
      var v = d !== undefined ? d : (s !== undefined ? s : n);
      return sp + name + '="' + esc(rewriteUrl(v, base)) + '"';
    });
  html = html.replace(/(\s)(srcset|data-srcset)\s*=\s*("([^"]*)"|'([^']*)')/gi, function (m, sp, name, full, d, s) {
    var v = d !== undefined ? d : s;
    var out = v.split(',').map(function (part) {
      var p = part.replace(/^\s+|\s+$/g, '').split(/\s+/);
      p[0] = rewriteUrl(p[0], base);
      return p.join(' ');
    }).join(', ');
    return sp + name + '="' + esc(out) + '"';
  });
  html = html.replace(/(<meta\b[^>]*http-equiv\s*=\s*["']?refresh[^>]*content\s*=\s*["'])(\s*\d+\s*;\s*url=)([^"']+)/gi,
    function (m, a, b, u) { return a + b + rewriteUrl(u, base); });
  html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, function (m, a, b, c) { return a + rewriteCss(b, base) + c; });
  html = html.replace(/(\sstyle\s*=\s*")([^"]*url\([^"]*)(")/gi, function (m, a, b, c) { return a + rewriteCss(b, base) + c; });
  var shim = '<meta charset="utf-8"><script>(function(){var B=' + JSON.stringify(base) +
    ';function px(u){try{var a=new URL(u,B).href;if(a.indexOf("http")!==0)return u;return "/p?u="+encodeURIComponent(a)}catch(e){return u}}' +
    'var o=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){arguments[1]=px(u);return o.apply(this,arguments)};' +
    'var w=window.open;window.open=function(u){if(u){location.href=px(u)}return null};})();</script>';
  if (/<head\b[^>]*>/i.test(html)) html = html.replace(/<head\b[^>]*>/i, function (m) { return m + shim; });
  else html = shim + html;
  return html;
}
function unzip(buf, enc) {
  try {
    if (enc === 'gzip') return zlib.gunzipSync(buf);
    if (enc === 'deflate') return zlib.inflateSync(buf);
  } catch (e) { }
  return buf;
}
var DROP = { 'x-frame-options': 1, 'content-security-policy': 1, 'content-security-policy-report-only': 1, 'set-cookie': 1,
  'strict-transport-security': 1, 'report-to': 1, 'nel': 1, 'content-length': 1, 'transfer-encoding': 1, 'connection': 1,
  'alt-svc': 1, 'cross-origin-opener-policy': 1, 'cross-origin-embedder-policy': 1, 'cross-origin-resource-policy': 1 };

function fail(res, code, msg) {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'access-control-allow-origin': '*' });
  res.end('<meta charset="utf-8"><body style="font:28px Tahoma;padding:40px;direction:rtl">' + msg + '</body>');
}
function handle(req, res) {
  var u = url.parse(req.url, true);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' });
    return res.end();
  }
  if (u.pathname !== '/p') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('TV proxy is running.\n');
  }
  var raw = u.query.u, form = u.query.__u, target;
  try {
    if (form) {
      var t = url.parse(form), q = {}, k;
      for (k in u.query) { if (Object.prototype.hasOwnProperty.call(u.query, k) && k !== '__u') q[k] = u.query[k]; }
      target = url.parse(url.format({ protocol: t.protocol, host: t.host, pathname: t.pathname, query: q }));
    } else target = url.parse(raw || '');
  } catch (e) { return fail(res, 400, 'آدرس درست نیست.'); }
  if (!target || !target.hostname || (target.protocol !== 'http:' && target.protocol !== 'https:')) return fail(res, 400, 'آدرس درست نیست.');
  var host = target.hostname.toLowerCase();
  if (!ALLOW_LOCAL && isPrivate(host)) return fail(res, 403, 'این آدرس مجاز نیست.');
  if (inList(host, ADS)) { res.writeHead(204, { 'access-control-allow-origin': '*' }); return res.end(); }
  var body = [];
  req.on('data', function (c) { body.push(c); });
  req.on('end', function () {
    var data = Buffer.concat(body);
    var secure = target.protocol === 'https:';
    var h = {
      'user-agent': req.headers['user-agent'] || 'Mozilla/5.0',
      'accept': req.headers['accept'] || '*/*',
      'accept-language': req.headers['accept-language'] || 'fa,en;q=0.8',
      'accept-encoding': 'identity',
      'referer': target.protocol + '//' + target.host + '/'
    };
    if (req.headers['range']) h['range'] = req.headers['range'];
    if (data.length) { h['content-type'] = req.headers['content-type'] || 'application/x-www-form-urlencoded'; h['content-length'] = data.length; }
    var lib = secure ? https : http;
    var up = lib.request({ hostname: target.hostname, port: target.port || (secure ? 443 : 80), path: target.path,
      method: req.method === 'POST' ? 'POST' : 'GET', headers: h, rejectUnauthorized: false }, function (r) {
      var out = {}, k;
      for (k in r.headers) { if (Object.prototype.hasOwnProperty.call(r.headers, k) && !DROP[k.toLowerCase()]) out[k] = r.headers[k]; }
      out['access-control-allow-origin'] = '*';
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
        var loc;
        try { loc = url.resolve(target.href, r.headers.location); } catch (e) { loc = r.headers.location; }
        res.writeHead(302, { 'location': prox(loc), 'access-control-allow-origin': '*' });
        r.resume();
        return res.end();
      }
      var ct = (r.headers['content-type'] || '').toLowerCase();
      var isHtml = ct.indexOf('text/html') > -1 || ct.indexOf('application/xhtml') > -1, isCss = ct.indexOf('text/css') > -1;
      if (isHtml || isCss) {
        var chunks = [];
        r.on('data', function (c) { chunks.push(c); });
        r.on('end', function () {
          var buf = unzip(Buffer.concat(chunks), r.headers['content-encoding']);
          var txt = buf.toString('utf8');
          txt = isHtml ? rewriteHtml(txt, target.href) : rewriteCss(txt, target.href);
          delete out['content-encoding'];
          out['content-type'] = (isHtml ? 'text/html' : 'text/css') + '; charset=utf-8';
          res.writeHead(r.statusCode, out);
          res.end(txt);
        });
      } else {
        res.writeHead(r.statusCode, out);
        r.pipe(res);
      }
    });
    up.setTimeout(25000, function () { up.abort(); });
    up.on('error', function (e) { if (!res.headersSent) fail(res, 502, 'اتصال به سایت ممکن نشد: ' + e.message); else res.end(); });
    if (data.length) up.write(data);
    up.end();
  });
}
function startServer() {
  if (server) return;
  server = http.createServer(function (req, res) {
    try { handle(req, res); } catch (e) { fail(res, 500, 'خطا: ' + e.message); }
  });
  server.on('error', function () { });
  server.listen(PORT, '127.0.0.1');
}
service.register('start', function (message) {
  startServer();
  message.respond({ returnValue: true, port: PORT });
  if (message.isSubscription) subs.push(message);
});
setInterval(function () {
  for (var i = subs.length - 1; i >= 0; i--) {
    try { subs[i].respond({ returnValue: true, port: PORT, t: Date.now() }); } catch (e) { subs.splice(i, 1); }
  }
}, 10000);
try { service.activityManager.create('keepAlive', function (a) { keep = a; }); } catch (e) { }
startServer();
