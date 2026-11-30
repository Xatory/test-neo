import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { createApp } from "../server.mjs";

// Playwright нужен только этим сценариям. Без него e2e пропускаются с причиной,
// и `node --test` без `npm install` остаётся зелёным.
let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  chromium = null;
}

function startApp() {
  const server = createApp();
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      origin: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => {
        server.closeAllConnections();
        server.close(done);
      }),
    }));
  });
}

describe("страница в браузере", {
  skip: chromium ? false : "нужен playwright: npm install && npx playwright install chromium",
}, () => {
  let browser;
  let app;
  let context;
  let page;
  // Запросы страницы к /api/triage: статус, время, тело.
  let apiCalls;

  before(async () => {
    app = await startApp();
    browser = await chromium.launch();
  });

  after(async () => {
    await browser?.close();
    await app?.close();
  });

  beforeEach(async () => {
    context = await browser.newContext();
    page = await context.newPage();
    page.setDefaultTimeout(5000);
    apiCalls = [];
    const sentAt = new Map();
    page.on("request", (request) => {
      if (request.url().endsWith("/api/triage")) sentAt.set(request, Date.now());
    });
    page.on("response", (response) => {
      const started = sentAt.get(response.request());
      if (started !== undefined) {
        apiCalls.push({
          status: response.status(),
          ms: Date.now() - started,
          body: response.request().postDataJSON(),
        });
      }
    });
    page.on("requestfailed", (request) => {
      if (sentAt.has(request)) apiCalls.push({ failed: true });
    });
    await page.goto(app.origin);
  });

  afterEach(async () => {
    await context.close();
  });

  // Ответ получен и обработан: кнопка блокируется на время запроса и
  // включается обратно уже после отрисовки результата.
  const settled = () => page.waitForFunction(() => !document.querySelector("#submit").disabled);

  async function submit(text) {
    await page.fill("#message", text);
    await page.click("#submit");
    await settled();
  }

  const readState = () => page.evaluate(() => ({
    topic: document.querySelector("#topic").textContent,
    draft: document.querySelector("#draft").value,
    answerHidden: document.querySelector("#answer").hidden,
    noticeHidden: document.querySelector("#notice").hidden,
    notice: document.querySelector("#notice").textContent,
    noticeKind: document.querySelector("#notice").className.replace("notice notice-", ""),
    submitDisabled: document.querySelector("#submit").disabled,
    focusedId: document.activeElement?.id,
    messageInvalid: document.querySelector("#message").getAttribute("aria-invalid"),
    selection: [document.querySelector("#draft").selectionStart, document.querySelector("#draft").selectionEnd],
  }));

  // Сверяет только перечисленные поля состояния; RegExp — для текстов сообщений.
  function expectState(actual, expected) {
    for (const [key, value] of Object.entries(expected)) {
      if (value instanceof RegExp) assert.match(actual[key], value, `${key}: ${actual[key]}`);
      else assert.deepEqual(actual[key], value, key);
    }
  }

  const DRAFT = "Спасибо за обращение. Уточним детали заявки.";
  const manualReview = {
    topic: "", draft: "", answerHidden: true,
    noticeHidden: false, noticeKind: "review", notice: /вручную/,
    submitDisabled: false,
  };

  test("новая страница: ни черновика, ни сообщения", async () => {
    expectState(await readState(), { draft: "", answerHidden: true, noticeHidden: true, submitDisabled: false });
    assert.deepEqual(apiCalls, []);
  });

  test("пустой ввод: ошибка на странице, запрос на сервер не уходит", async () => {
    await submit("   ");
    expectState(await readState(), {
      messageInvalid: "true",
      noticeHidden: false, noticeKind: "error", notice: /Введите текст заявки/,
      draft: "", answerHidden: true,
      focusedId: "message",
    });
    assert.deepEqual(apiCalls, []);
  });

  test("обычная заявка: тема и редактируемый черновик", async () => {
    const text = "Здравствуйте! Заказал у вас куртку на прошлой неделе, а её всё нет. Когда будет доставка в Казань?";
    await submit(text);
    expectState(await readState(), {
      topic: "Доставка",
      draft: DRAFT,
      answerHidden: false, noticeHidden: true, notice: "",
      submitDisabled: false,
    });
    assert.equal(apiCalls.length, 1);
    assert.equal(apiCalls[0].status, 200);
    assert.deepEqual(apiCalls[0].body, { text });

    await page.fill("#draft", "Правка менеджера");
    assert.equal((await readState()).draft, "Правка менеджера");
  });

  test("[timeout]: черновик прошлой заявки очищен, менеджеру — ручной разбор", async () => {
    await submit("Где моя посылка? Когда доставка?");
    const edited = "Здравствуйте! Куртка отправлена, придёт в Казань до пятницы.";
    await page.fill("#draft", edited);
    assert.equal((await readState()).draft, edited);

    // Журнал того, что видит менеджер от клика до ответа.
    await page.evaluate(() => {
      window.__states = [];
      const record = () => window.__states.push([
        document.querySelector("#submit").disabled ? "кнопка выключена" : "кнопка активна",
        document.querySelector("#notice").hidden ? "сообщение скрыто" : document.querySelector("#notice").textContent,
        document.querySelector("#answer").hidden ? "черновик скрыт" : "черновик виден",
      ].join(" | "));
      const changes = { subtree: true, childList: true, characterData: true, attributes: true };
      new MutationObserver(record).observe(document.querySelector("#result"), changes);
      new MutationObserver(record).observe(document.querySelector("#submit"), { attributes: true });
    });

    await submit("[timeout] Заказ №48213: где мой заказ и когда привезут?");

    const states = await page.evaluate(() => window.__states);
    assert.ok(
      states.includes("кнопка выключена | Разбираем заявку… | черновик скрыт"),
      `журнал состояний:\n${states.join("\n")}`,
    );
    expectState(await readState(), manualReview);
    // Имитатор молчит 1200 мс: ответ быстрее секунды значит, что сервер не стал его ждать.
    assert.ok(apiCalls.at(-1).ms < 1000, `сервер ждал модель ${apiCalls.at(-1).ms} мс`);
  });

  for (const tag of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    test(`${tag}: ручной разбор, черновик предыдущей заявки очищен`, async () => {
      await submit("Где моя посылка? Когда доставка?");
      assert.equal((await readState()).draft, DRAFT);

      await submit(`${tag} Где моя посылка?`);
      expectState(await readState(), manualReview);
      assert.equal(apiCalls.length, 2);
    });
  }

  test("после сбоя обычная заявка снова даёт черновик", async () => {
    await submit("[error] Где моя посылка?");
    expectState(await readState(), manualReview);

    await submit("Какая цена доставки?");
    expectState(await readState(), {
      topic: "Цены", draft: DRAFT, answerHidden: false, noticeHidden: true,
    });
  });

  test("Ctrl+Enter отправляет заявку из поля ввода", async () => {
    await page.fill("#message", "Здравствуйте, подскажите стоимость оптовой партии?");
    await page.keyboard.press("Control+Enter");
    await settled();
    expectState(await readState(), { topic: "Цены", draft: DRAFT, answerHidden: false });
    assert.equal(apiCalls.length, 1);
  });

  test("копирование черновика: текст попадает в буфер обмена", async () => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await submit("Здравствуйте, подскажите стоимость оптовой партии?");

    await page.click("#copy");
    await page.waitForFunction(() => document.querySelector("#copy").textContent === "Скопировано");
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), DRAFT);
    await page.waitForFunction(() => document.querySelector("#copy").textContent === "Скопировать черновик");
  });

  test("копирование черновика: буфер не отвечает — текст выделяется", async () => {
    // Буфер, который никогда не отвечает: нет прав или повис запрос разрешения.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: () => new Promise(() => {}) },
        configurable: true,
      });
    });
    await submit("Здравствуйте, подскажите стоимость оптовой партии?");

    await page.click("#copy");
    await page.waitForFunction(() => document.querySelector("#copy").textContent === "Текст выделен — нажмите Ctrl+C");
    const state = await readState();
    expectState(state, { focusedId: "draft", selection: [0, state.draft.length] });
    await page.waitForFunction(() => document.querySelector("#copy").textContent === "Скопировать черновик");
  });

  test("сервер недоступен: сообщение об ошибке, черновик очищен", async () => {
    // Отдельный сервер, который выключается при уже открытой странице.
    const other = await startApp();
    try {
      await page.goto(other.origin);
      await submit("Где моя посылка? Когда доставка?");
      await page.fill("#draft", "Черновик, который не должен остаться на экране");
      assert.equal((await readState()).draft, "Черновик, который не должен остаться на экране");
    } finally {
      await other.close();
    }

    await page.fill("#message", "Заказ №48213, где он?");
    await page.click("#submit");
    await settled();
    expectState(await readState(), {
      topic: "", draft: "", answerHidden: true,
      noticeHidden: false, noticeKind: "error", notice: /Сервер не отвечает/,
      submitDisabled: false,
    });
    assert.equal(apiCalls.length, 2);
    assert.equal(apiCalls[1].failed, true);
  });
});
