import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { readCredentials, saveCredentials, clearCredentials, modelStatus, SettingsError } from "./credentials.mjs";

const host = "127.0.0.1";
const port = Number(process.env.YEROOM_PORT || 4178);
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript",
  ".wasm": "application/wasm", ".ttf": "font/ttf", ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream", ".icc": "application/octet-stream", ".gz": "application/octet-stream" };
const assets = new Set(["index.html", "style.css", "app.js", "data.js", "ink.js", "epub.js", "pdf.js", "pdf-selection.js", "ocr.js", "samples.js"]);
const pdfAsset = /^pdfjs\/(?:pdf(?:\.worker)?\.min\.mjs|(?:cmaps|standard_fonts|iccs|wasm)\/[A-Za-z0-9_-]+\.(?:bcmap|ttf|pfb|icc|wasm|js))$/;
const ocrAsset = /^ocr\/(?:tesseract\.min\.js|worker\.min\.js|core\/[a-z0-9-]+\.wasm(?:\.js)?|lang\/[a-z_]+\.traineddata\.gz)$/;

const expectedOrigin = "http://" + host + ":" + port;

function json(response, status, data) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(data));
}

async function readJson(request, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new SettingsError("提交的内容太长。");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); }
  catch { throw new SettingsError("提交的内容格式有误。"); }
}

async function settings(request, response) {
  try {
    if (request.method === "GET") return json(response, 200, modelStatus(await readCredentials()));
    if (request.method === "PUT") return json(response, 200, await saveCredentials(await readJson(request, 12_000)));
    if (request.method === "DELETE") return json(response, 200, await clearCredentials());
    json(response, 405, { error: "暂不支持此操作。" });
  } catch (error) {
    json(response, error instanceof SettingsError ? 400 : 500, {
      error: error instanceof SettingsError ? error.message : "本机加密凭据无法读取或写入，请重新填写密钥后保存。"
    });
  }
}

async function answer(request, response) {
  try {
    const { messages } = await readJson(request, 190_000);
    if (!Array.isArray(messages)) return json(response, 400, { error: "请求格式有误。" });
    const credentials = await readCredentials();
    if (!credentials) return json(response, 400, { error: "请先在设置中接入 AI 模型。" });
    const { endpoint, model, key } = credentials;
    const upstream = await fetch(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(29000),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      body: JSON.stringify({ model, messages, stream: false })
    });
    if (!upstream.ok) return json(response, 502, { error: "模型接口返回 " + upstream.status + "，请检查地址、模型与密钥。" });
    const text = (await upstream.json()).choices?.[0]?.message?.content?.trim();
    if (!text) return json(response, 502, { error: "模型没有返回文字回答。" });
    json(response, 200, { text: text.slice(0, 16000) });
  } catch (error) {
    if (error instanceof SettingsError) return json(response, 400, { error: error.message });
    const message = error.name === "TimeoutError" ? "模型响应超时，请再试一次。" : "无法连接模型，请检查网络和模型设置。";
    json(response, 502, { error: message });
  }
}

http.createServer(async (request, response) => {
  if (request.url === "/api/model" || request.url === "/api/answer") {
    const readOnly = request.url === "/api/model" && request.method === "GET";
    if (request.headers.host !== host + ":" + port || (!readOnly && (request.headers.origin !== expectedOrigin ||
      !request.headers["content-type"]?.startsWith("application/json")))) {
      return json(response, 403, { error: "请从本机阅读器发起请求。" });
    }
    if (request.url === "/api/model") return settings(request, response);
    if (request.method === "POST") return answer(request, response);
    return json(response, 405, { error: "暂不支持此操作。" });
  }
  const name = request.url === "/" ? "index.html" : request.url?.slice(1);
  if (request.method !== "GET" || (!assets.has(name) && !pdfAsset.test(name) && !ocrAsset.test(name))) {
    response.writeHead(404).end();
    return;
  }
  try {
    const content = await readFile(new URL("web/" + name, import.meta.url));
    const type = types[extname(name)];
    response.writeHead(200, { "Content-Type": type.startsWith("text/") ? type + "; charset=utf-8" : type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    response.end(content);
  } catch {
    response.writeHead(500).end();
  }
}).listen(port, host, () => console.log("页间预览 http://" + host + ":" + port));
