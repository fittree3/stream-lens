'use strict';

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns/promises');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { BlockList } = require('node:net');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_REDIRECTS = 5;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 20;
const rateBuckets = new Map();

const blockedV4 = new BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([address, prefix]) => blockedV4.addSubnet(address, prefix, 'ipv4'));

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
[
  ['2001:db8::', 32], // documentation range
  ['2001::', 23],    // special-purpose protocol assignments
].forEach(([address, prefix]) => blockedV6.addSubnet(address, prefix, 'ipv6'));

function isPublicAddress(address, family) {
  if (family === 4) return !blockedV4.check(address, 'ipv4');
  if (family === 6) {
    return globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6');
  }
  return false;
}

async function resolvePublicAddresses(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('ไม่อนุญาตให้เรียก localhost หรือชื่อโฮสต์ภายใน');
  }

  if (net.isIP(host)) {
    const family = net.isIP(host);
    if (!isPublicAddress(host, family)) throw new Error('ไม่อนุญาตให้เรียก IP ภายในหรือ IP ที่สงวนไว้');
    return [{ address: host, family }];
  }

  let records;
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error('ค้นหา DNS ของเว็บไซต์ปลายทางไม่สำเร็จ');
  }
  if (!records.length || records.some((record) => !isPublicAddress(record.address, record.family))) {
    throw new Error('เว็บไซต์ปลายทางชี้ไปยัง IP ภายในหรือ IP ที่ไม่อนุญาต');
  }
  return records;
}

function requestOnce(url, addresses) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const first = addresses[0];
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const options = {
      protocol: url.protocol,
      hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      method: 'GET',
      path: `${url.pathname || '/'}${url.search}`,
      agent: false,
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9',
        'Accept-Encoding': 'identity',
        'User-Agent': 'StreamLens/1.0 (+self-hosted video URL checker)',
      },
      lookup: (_host, lookupOptions, callback) => {
        if (lookupOptions && lookupOptions.all) {
          callback(null, addresses.map((record) => ({ address: record.address, family: record.family })));
        } else {
          callback(null, first.address, first.family);
        }
      },
    };

    const request = transport.request(options, (response) => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers.location;
        response.resume();
        resolve({ status, location });
        return;
      }

      const contentType = String(response.headers['content-type'] || '').toLowerCase();
      if (status < 200 || status >= 300) {
        response.resume();
        reject(new Error(`เว็บไซต์ปลายทางตอบกลับ HTTP ${status}`));
        return;
      }
      if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
        response.resume();
        reject(new Error('URL นี้ไม่ใช่หน้าเว็บ HTML ที่รองรับ'));
        return;
      }

      const declaredLength = Number(response.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_HTML_BYTES) {
        response.destroy(new Error('หน้าเว็บมีขนาดใหญ่เกินกำหนด (2 MB)'));
        return;
      }

      const chunks = [];
      let total = 0;
      response.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_HTML_BYTES) {
          response.destroy(new Error('หน้าเว็บมีขนาดใหญ่เกินกำหนด (2 MB)'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({
        status,
        html: Buffer.concat(chunks).toString('utf8'),
        contentType,
      }));
      response.on('error', reject);
    });

    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(new Error('เว็บไซต์ปลายทางใช้เวลาตอบสนองนานเกินไป')));
    request.on('error', reject);
    request.end();
  });
}

async function fetchPublicHtml(startUrl) {
  let currentUrl = startUrl;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const addresses = await resolvePublicAddresses(currentUrl.hostname);
    const response = await requestOnce(currentUrl, addresses);
    if (response.location) {
      if (redirects === MAX_REDIRECTS) throw new Error('เว็บไซต์เปลี่ยนเส้นทางหลายครั้งเกินกำหนด');
      currentUrl = new URL(response.location, currentUrl);
      if (!['http:', 'https:'].includes(currentUrl.protocol) || currentUrl.username || currentUrl.password) {
        throw new Error('ปลายทางเปลี่ยนเส้นทางไปยัง URL ที่ไม่อนุญาต');
      }
      continue;
    }
    return { html: response.html, finalUrl: currentUrl.href };
  }
  throw new Error('ไม่สามารถอ่านหน้าเว็บปลายทางได้');
}

function rateLimitKey(request) {
  return request.socket.remoteAddress || 'unknown';
}

function checkRateLimit(request, response) {
  const now = Date.now();
  const key = rateLimitKey(request);
  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.startedAt >= RATE_LIMIT_WINDOW_MS) {
    bucket = { startedAt: now, count: 0 };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count <= RATE_LIMIT_MAX) return true;
  sendJson(response, 429, { error: 'เรียกใช้งานถี่เกินไป กรุณาลองใหม่ภายหลัง' });
  return false;
}

function sendJson(response, status, data) {
  const body = JSON.stringify(data);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

function setSecurityHeaders(response) {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self'; img-src 'self' data:; media-src 'self' https: http: blob:; frame-src https://drive.google.com https://*.googleusercontent.com https://accounts.google.com; connect-src 'self' https: http:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  );
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function serveStatic(request, response, pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    response.writeHead(400).end('Bad request');
    return;
  }
  const requestedPath = decodedPath === '/' ? '/index.html' : decodedPath;
  const filePath = path.resolve(ROOT, `.${requestedPath}`);
  if (!filePath.startsWith(`${ROOT}${path.sep}`)) {
    response.writeHead(403).end('Forbidden');
    return;
  }

  fs.stat(filePath, (statError, stat) => {
    if (statError || !stat.isFile()) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    const headers = {
      'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': path.extname(filePath) === '.html' ? 'no-cache' : 'public, max-age=3600',
    };
    response.writeHead(200, headers);
    if (request.method === 'HEAD') response.end();
    else fs.createReadStream(filePath).pipe(response);
  });
}

const server = http.createServer(async (request, response) => {
  setSecurityHeaders(response);
  let requestUrl;
  try {
    requestUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  } catch {
    response.writeHead(400).end('Bad request');
    return;
  }

  if (requestUrl.pathname === '/healthz') {
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end('ok');
    return;
  }

  if (requestUrl.pathname === '/api/page') {
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' }).end('Method not allowed');
      return;
    }
    if (!checkRateLimit(request, response)) return;

    const rawUrl = requestUrl.searchParams.get('url') || '';
    let target;
    try {
      target = new URL(rawUrl);
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
        throw new Error('กรุณาใช้ URL ที่ขึ้นต้นด้วย http:// หรือ https:// และไม่มีข้อมูลล็อกอินใน URL');
      }
      const expectedPort = target.protocol === 'https:' ? '443' : '80';
      if (target.port && target.port !== expectedPort) {
        throw new Error('อนุญาตเฉพาะพอร์ตมาตรฐาน HTTP (80) และ HTTPS (443)');
      }
      const result = await fetchPublicHtml(target);
      sendJson(response, 200, result);
    } catch (error) {
      sendJson(response, 400, { error: error.message || 'ไม่สามารถอ่านหน้าเว็บปลายทางได้' });
    }
    return;
  }

  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end('Method not allowed');
    return;
  }
  serveStatic(request, response, requestUrl.pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`Stream Lens พร้อมใช้งานที่ http://${HOST}:${PORT}`);
});

// ป้องกัน Map ของ rate limit โตไม่สิ้นสุดเมื่อมีผู้เข้าชมจำนวนมาก
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (now - bucket.startedAt >= RATE_LIMIT_WINDOW_MS) rateBuckets.delete(key);
  }
}, RATE_LIMIT_WINDOW_MS).unref();
