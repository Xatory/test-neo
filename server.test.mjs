import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createApp } from "./server.mjs";

let server;
let base;

before(async () => {
  server = createApp();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function triage(body) {
  return fetch(`${base}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };
const INVALID_INPUT = { status: "invalid_input" };

describe("сбой модели → HTTP 200, manual_review", () => {
  const failures = [
    ["[error]", "ошибка модели"],
    ["[bad-json]", "модель вернула не JSON"],
    ["[bad-topic]", "тема вне допустимых"],
    ["[empty-draft]", "пустой черновик"],
  ];
  for (const [tag, reason] of failures) {
    test(`${tag}: ${reason}`, async () => {
      const reply = await triage({ text: `${tag} Где моя посылка?` });
      assert.equal(reply.status, 200);
      assert.deepEqual(await reply.json(), MANUAL_REVIEW);
    });
  }

  test("[timeout]: ожидание модели ограничено 300 мс", async () => {
    const started = performance.now();
    const reply = await triage({ text: "[timeout] Где моя посылка?" });
    const waited = performance.now() - started;
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), MANUAL_REVIEW);
    // Имитатор молчит 1200 мс: если ответ пришёл раньше секунды, сервер не ждал его.
    assert.ok(waited < 1000, `ответ пришёл через ${Math.round(waited)} мс`);
  });

  test("после сбоя следующий запрос обрабатывается как обычно", async () => {
    await triage({ text: "[timeout] Где моя посылка?" });
    const reply = await triage({ text: "Как долго идёт доставка?" });
    assert.equal((await reply.json()).status, "ready");
  });
});

describe("некорректный ввод → HTTP 400, invalid_input", () => {
  const inputs = [
    ["пустая строка", { text: "" }],
    ["только пробелы", { text: " \n\t " }],
    ["нет поля text", {}],
    ["null вместо текста", { text: null }],
    ["число вместо текста", { text: 42 }],
    ["массив вместо текста", { text: ["Где посылка?"] }],
    ["не объект", "42"],
    ["битый JSON", "{ text: "],
    ["пустое тело", ""],
  ];
  for (const [name, body] of inputs) {
    test(name, async () => {
      const reply = await triage(body);
      assert.equal(reply.status, 400);
      assert.deepEqual(await reply.json(), INVALID_INPUT);
    });
  }
});

describe("корректный ввод → HTTP 200, ready", () => {
  const cases = [
    ["Как долго идёт доставка в Казань?", "delivery"],
    ["Какая цена?", "pricing"],
    ["Здравствуйте, как дела?", "other"],
  ];
  for (const [text, topic] of cases) {
    test(`«${text}» → тема ${topic}`, async () => {
      const reply = await triage({ text });
      assert.equal(reply.status, 200);
      assert.deepEqual(await reply.json(), {
        status: "ready",
        topic,
        draft: "Спасибо за обращение. Уточним детали заявки.",
      });
    });
  }

  test("страница отдаётся на /", async () => {
    const reply = await fetch(`${base}/`);
    assert.equal(reply.status, 200);
    assert.match(reply.headers.get("content-type"), /text\/html/);
    assert.match(await reply.text(), /\/api\/triage/);
  });
});
