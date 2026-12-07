// 基金股票助手 H5 部署服务：静态站点 + 接口反向代理
// 零依赖（纯 Node 内置模块），监听 $PORT / 0.0.0.0
// 代理规则与 vite.config.js 的 server.proxy 对齐
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = Number(process.env.PORT) || 8000;
// build.sh 会把 server.js 与静态产物放在同一目录
const PUBLIC_DIR = __dirname;

const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 6.0; Nexus 5 Build/MRA58N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.4606.71 Mobile Safari/537.36";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".txt": "text/plain; charset=utf-8",
};

// 反代规则：前缀 → 目标 + 路径/请求头改写
// stripPrefix: 去掉前缀（对齐 vite 的 rewrite）
// replacePrefix: 去掉前缀后拼接新的路径前缀
// fallback: 主上游失败（网络错误/超时/5xx）时降级的上游
const PROXIES = [
  {
    prefix: "/api/qt",
    target: "http://push2.eastmoney.com",
    stripPrefix: false,
    headers: {},
  },
  {
    prefix: "/FundMApi",
    target: "https://fundmobapi.eastmoney.com",
    stripPrefix: false,
    headers: {},
  },
  {
    prefix: "/FundMNewApi",
    target: "https://fundmobapi.eastmoney.com",
    stripPrefix: false,
    headers: { "user-agent": MOBILE_UA },
  },
  {
    prefix: "/fundsuggest",
    target: "https://fundsuggest.eastmoney.com",
    stripPrefix: true,
    headers: {},
  },
  {
    prefix: "/fundRabtTop",
    target: "https://fundgz.1234567.com.cn",
    stripPrefix: true,
    headers: {},
  },
  {
    prefix: "/sinaFundInfo",
    target: "https://stock.finance.sina.com.cn",
    stripPrefix: false,
    replacePrefix: "/fundInfo/api/openapi.php",
    headers: {},
  },
  {
    prefix: "/bspapp",
    target: "https://fund-api-url.rabt.top/http/user-center",
    stripPrefix: true,
    headers: {},
    rewriteCookie: true,
    fallback: {
      // 项目约定：主上游失败时降级到 Netlify 边缘函数（保留 /bspapp 前缀）
      target: "https://lolop.netlify.app/bspapp",
      stripPrefix: false,
    },
  },
  {
    prefix: "/searchapi",
    target: "https://searchapi.eastmoney.com",
    stripPrefix: true,
    headers: {},
  },
];

// 逐跳头不能转发；accept-encoding 固定 identity，避免处理上游 gzip 解压
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function buildUpstreamOptions(rule, subPath, req, headers) {
  const targetUrl = new URL(rule.target + subPath);
  return {
    url: targetUrl,
    options: {
      method: req.method,
      headers,
      timeout: 15000,
    },
  };
}

function forwardOnce(rule, subPath, req, headers, body, cb) {
  const { url, options } = buildUpstreamOptions(rule, subPath, req, headers);
  const mod = url.protocol === "http:" ? http : https;
  const upstreamReq = mod.request(url, options, upstreamRes => {
    cb(null, upstreamRes);
  });
  upstreamReq.on("timeout", () => upstreamReq.destroy(new Error("upstream timeout")));
  upstreamReq.on("error", err => cb(err));
  if (body) {
    upstreamReq.end(body);
  } else if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    upstreamReq.end();
  } else {
    req.pipe(upstreamReq);
  }
}

function proxyRequest(req, res, rule) {
  const rest = req.url.slice(rule.prefix.length) || "/";
  let sub;
  if (rule.replacePrefix) {
    sub = rule.replacePrefix + rest;
  } else if (rule.stripPrefix) {
    sub = rest;
  } else {
    // 保留完整路径（对齐 vite 中不带 rewrite 的规则）
    sub = req.url;
  }

  const headers = {};
  Object.entries(req.headers).forEach(([key, value]) => {
    const lower = key.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower === "host" ||
      lower === "accept-encoding" ||
      lower === "origin" ||
      lower === "referer"
    ) return;
    if (value !== undefined) headers[key] = value;
  });
  headers["accept-encoding"] = "identity";
  Object.assign(headers, rule.headers);

  const sendFallback = err => {
    if (!rule.fallback) {
      if (!res.headersSent) {
        res.writeHead(504, { "content-type": "application/json; charset=utf-8" });
      }
      res.end(JSON.stringify({ code: 504, message: "代理请求失败: " + err.message, data: null }));
      return;
    }
    const fbSub = req.url.slice(rule.prefix.length) || "/";
    const fbHeaders = { ...headers };
    fbHeaders.host = new URL(rule.fallback.target).host;
    forwardOnce(rule.fallback, fbSub, req, fbHeaders, body, (err2, upstreamRes) => {
      if (err2) {
        if (!res.headersSent) {
          res.writeHead(504, { "content-type": "application/json; charset=utf-8" });
        }
        res.end(JSON.stringify({ code: 504, message: "代理请求失败: " + err2.message, data: null }));
        return;
      }
      respond(upstreamRes, res, req, false);
    });
  };

  // 带 fallback 的规则先缓冲请求体，便于失败重放
  const needBuffer = !!rule.fallback && !["GET", "HEAD", "OPTIONS"].includes(req.method);
  const start = body => {
    const primaryHeaders = { ...headers };
    primaryHeaders.host = new URL(rule.target).host;
    forwardOnce(rule, sub, req, primaryHeaders, body, (err, upstreamRes) => {
      if (err) return sendFallback(err);
      // 5xx 触发降级
      if (rule.fallback && upstreamRes.statusCode >= 500) {
        upstreamRes.resume();
        return sendFallback(new Error("upstream " + upstreamRes.statusCode));
      }
      respond(upstreamRes, res, req, rule.rewriteCookie);
    });
  };
  let body = null;
  if (needBuffer) {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size <= 1048576) chunks.push(chunk);
    });
    req.on("end", () => {
      body = Buffer.concat(chunks);
      start(body);
    });
    req.on("error", () => start(null));
  } else {
    start(null);
  }
}

function respond(upstreamRes, res, req, rewriteCookie) {
  const outHeaders = { ...upstreamRes.headers };
  // 上游 identity 未压缩，删掉压缩相关头避免客户端误解
  delete outHeaders["content-encoding"];
  delete outHeaders["content-length"];
  delete outHeaders["transfer-encoding"];
  if (rewriteCookie && outHeaders["set-cookie"]) {
    const cookies = [].concat(outHeaders["set-cookie"]).map(c =>
      c.replace(/;\s*domain=[^;]+/gi, "").replace(/;\s*path=[^;]+/gi, "; Path=/")
    );
    outHeaders["set-cookie"] = cookies;
  }
  res.writeHead(upstreamRes.statusCode || 502, outHeaders);
  upstreamRes.pipe(res);
}

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(req.url.split("?")[0]);
  if (urlPath === "/") urlPath = "/index.html";
  const filePath = path.join(PUBLIC_DIR, path.normalize(urlPath).replace(/^(\.\.[/\\])+/, ""));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // SPA 回退到 index.html
      return streamFile(res, path.join(PUBLIC_DIR, "index.html"));
    }
    streamFile(res, filePath);
  });
}

function streamFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME[ext] || "application/octet-stream";
  const stream = fs.createReadStream(filePath);
  stream.on("open", () => {
    res.writeHead(200, { "content-type": mime, "cache-control": ext === ".html" ? "no-cache" : "public, max-age=86400" });
    stream.pipe(res);
  });
  stream.on("error", () => {
    if (!res.headersSent) res.writeHead(404);
    res.end("Not Found");
  });
}

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": req.headers.origin || "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type, authorization, token",
    });
    return res.end();
  }
  const rule = PROXIES.find(r => req.url === r.prefix || req.url.startsWith(r.prefix + "/"));
  if (rule) return proxyRequest(req, res, rule);
  serveStatic(req, res);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("基金股票助手 H5 服务已启动, port=" + PORT);
});
