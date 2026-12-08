/**
 * 404 线路自愈验证（Node polyfill 跑真实 bundle）:
 * 1. 当前 API base 返回 nginx 404 HTML 时, 必须切到池内健康线路并成功返回;
 * 2. 坏线路必须被剔除, 后续请求不再命中;
 * 3. 404 HTML 不能原样透传给 UI, 只允许回退为固定文案.
 *
 * 本脚本自带本地假 API, 不依赖外网:
 *   node --import tsx scripts/verify-404-failover.mjs
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { createRequire } from "node:module";
import { installNodePolyfill } from "breeze-plugin-kit/node";
import { probeDomain } from "../src/endpoint-pool.ts";
import { resolveServerMessage } from "../src/errors.ts";

const JM_SECRET = "185Hcomic3PAPP7R";
const HTML_404 = [
  "<html>",
  "<head><title>404 Not Found</title></head>",
  "<body>",
  "<center><h1>404 Not Found</h1></center>",
  "<hr><center>nginx</center>",
  "</body>",
  "</html>",
].join("\r\n");

installNodePolyfill();
const require = createRequire(import.meta.url);
const plugin = require("../dist/breeze-plugin-jm-comic.bundle.cjs").default;

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

/** 按插件请求头里的 ts 生成与宿主一致的加密响应. */
function encodeJmPayload(ts, payload) {
  const key = crypto
    .createHash("md5")
    .update(`${ts}${JM_SECRET}`)
    .digest("hex");
  const cipher = crypto.createCipheriv("aes-256-ecb", Buffer.from(key, "utf8"), null);
  const body = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  return JSON.stringify({ code: 200, data: body.toString("base64") });
}

async function seedEndpoints(input) {
  await globalThis.bridge.call("cache.set", "JmComic::runtime:endpoints", {
    updatedAt: Date.now(),
    ...input,
  });
}

const imageBase = "https://cdn-msp3.jmdanjonproxy.vip";
const bad = await listen((_req, res) => {
  bad.hits += 1;
  res.writeHead(404, { "content-type": "text/html; charset=utf-8", server: "nginx" });
  res.end(HTML_404);
});
bad.hits = 0;

// 2xx + code=200 但章节 images 为空的降级线路
const empty = await listen((req, res) => {
  empty.hits += 1;
  const ts =
    String(req.headers.tokenparam || "").split(",")[0] || String(Math.floor(Date.now() / 1000));
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  res.end(encodeJmPayload(ts, { id: "1446778", name: "empty chapter", images: [], series: [] }));
});
empty.hits = 0;

const good = await listen((req, res) => {
  good.hits += 1;
  const ts =
    String(req.headers.tokenparam || "").split(",")[0] || String(Math.floor(Date.now() / 1000));
  const url = String(req.url || "");
  const isSetting = url.startsWith("/setting");
  const isChapter = url.startsWith("/chapter");
  const payload = isSetting
    ? { img_host: imageBase }
    : isChapter
      ? { id: "1446778", name: "offline chapter", images: ["00001.jpg", "00002.jpg"], series: [] }
      : [{ id: "1", name: "offline test comic", author: "tester", image: "" }];
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  res.end(encodeJmPayload(ts, payload));
});
good.hits = 0;

try {
  // 0) HTML 错误页不能当业务错误文案
  const friendly = resolveServerMessage(HTML_404, "服务器响应异常 (404)");
  assert.equal(friendly, "服务器响应异常 (404)");
  assert.doesNotMatch(friendly, /<html|404 Not Found/i);

  // 1) 选中坏线路 + 池内有健康线路 => 一次 404 后自动切换成功
  await seedEndpoints({
    apiBaseUrl: bad.baseUrl,
    imageBaseUrl: imageBase,
    imagePool: [imageBase],
    hostPool: [bad.baseUrl, good.baseUrl],
  });
  bad.hits = 0;
  good.hits = 0;
  const first = await plugin.getLatestData({ page: 1 });
  assert.equal(first.data.items.length, 1, "failover 后应返回健康线路数据");
  assert.equal(bad.hits, 1, `坏线路应只被命中 1 次, 实际 ${bad.hits}`);
  assert.equal(good.hits, 1, `健康线路应被请求 1 次, 实际 ${good.hits}`);

  // 2) 坏线路已出池: 下一次请求不再碰它
  const second = await plugin.getLatestData({ page: 1 });
  assert.equal(second.data.items.length, 1);
  assert.equal(bad.hits, 1, `坏线路不应再被命中, 实际 ${bad.hits}`);

  // 3) 200 + 空 images 也是线路级失败: 换线返回真实章节
  await seedEndpoints({
    apiBaseUrl: empty.baseUrl,
    imageBaseUrl: imageBase,
    imagePool: [imageBase],
    hostPool: [empty.baseUrl, good.baseUrl],
  });
  empty.hits = 0;
  good.hits = 0;
  const chapter = await plugin.getChapter({ comicId: "1446778", chapterId: "1446778" });
  assert.equal(chapter.data.chapter.pages.length, 2, "空章节响应后应换线拿到图片");
  assert.equal(empty.hits, 1, `空载荷线路应只被命中 1 次, 实际 ${empty.hits}`);
  assert.equal(good.hits, 1, `健康线路应被请求 1 次, 实际 ${good.hits}`);

  // 4) 测速层: setting 正常但固定章节 images 为空的线路必须判死, 不能进首选池
  const emptyProbe = await probeDomain(empty.baseUrl, 1000);
  assert.equal(emptyProbe.outcome.status, "dead", "空章节线路测速必须判死");
  const goodProbe = await probeDomain(good.baseUrl, 1000);
  assert.equal(goodProbe.outcome.status, "ok", "健康线路测速应通过");

  console.log(
    `OK endpoint failover: 404 badHits=${bad.hits}, emptyHits=${empty.hits}, pages=${chapter.data.chapter.pages.length}, probe=${emptyProbe.outcome.status}/${goodProbe.outcome.status}`,
  );
} finally {
  bad.server.close();
  empty.server.close();
  good.server.close();
}
