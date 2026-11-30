import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));

const PORT = Number(process.env.PORT || 3000);
const MODEL_TIMEOUT_MS = 300;
const TOPICS = new Set(["delivery", "pricing", "other"]);
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Имитатор получает signal, чтобы прервать работу, но ждать его дольше
// MODEL_TIMEOUT_MS не будем и в том случае, если он signal игнорирует.
function callModel(text) {
  const signal = AbortSignal.timeout(MODEL_TIMEOUT_MS);
  const timeout = new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  return Promise.race([classify(text, { signal }), timeout]);
}

// Ответ модели считаем готовым, только если это JSON с допустимой темой
// и непустым черновиком. Всё остальное — повод передать заявку человеку.
function parseModelReply(raw) {
  const { topic, draft } = JSON.parse(raw);
  if (!TOPICS.has(topic)) throw new Error(`Unexpected topic: ${topic}`);
  if (typeof draft !== "string" || !draft.trim()) throw new Error("Draft is empty");
  return { topic, draft };
}

async function handleTriage(request, response) {
  const body = await readJson(request).catch(() => null);
  const text = body?.text;
  if (typeof text !== "string" || !text.trim()) {
    return json(response, 400, { status: "invalid_input" });
  }

  let reply;
  try {
    reply = parseModelReply(await callModel(text));
  } catch {
    return json(response, 200, MANUAL_REVIEW);
  }
  json(response, 200, { status: "ready", topic: reply.topic, draft: reply.draft });
}

export function createApp() {
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(request, response);
    } catch {
      if (!response.headersSent) json(response, 500, { status: "server_error" });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createApp();
  server.on("error", (error) => {
    console.error(error.code === "EADDRINUSE"
      ? `Порт ${PORT} занят. Запустите с другим портом, например: PORT=${PORT + 1} node server.mjs`
      : error.message);
    process.exit(1);
  });
  server.listen(PORT, "127.0.0.1", function () {
    console.log(`Входящие заявки: http://127.0.0.1:${this.address().port}`);
  });
}
