# Стенд панели «Расходы»

Стенд загружает настоящий `client.js`, React 18 UMD из `vendor/` и мок `fetch` с данными
(`mock-data.js`). Он не требует DeepSeek Harness: используется только для визуальной
проверки и Playwright-тестов.

Откройте `docs/stand/index.html` через любой статический сервер (например, `npx serve .`)
или запустите проверку из корня репозитория:

```powershell
npm install --no-save playwright
node scripts/verify-layout.mjs
```

Параметры страницы:

- `state=data|loading|error|empty` — состояние панели;
- `state=pricing-error|rate-fallback` — успешный отчёт с ошибкой обновления тарифов или резервным курсом;
- `state=retry-success` — первая загрузка с ошибкой тарифов, затем успешное фоновое обновление;
- `state=schedule-fallback` — страница тарифов без распознанного расписания пиковых часов;
- `theme=light|dark` — тема стенда.

Для запуска скриншотов:

```powershell
$env:SCREENSHOTS = '1'
node scripts/verify-layout.mjs
```

Скриншоты сохраняются в `docs/screenshots/` и в npm-пакет не входят. Для Windows без
установленного браузера Playwright можно указать путь к Edge через `EDGE_PATH`.
