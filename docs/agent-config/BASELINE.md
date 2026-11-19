# BASELINE: форк 1mcp-agent, ветка agent-config (тег v0.40.0)

Снято до любых наших правок: коммит 3a5253a5 (тег v0.40.0, "chore: update version and changelog to 0.40.0").

## 1. Модульные тесты апстрима (до правок)

- Окружение: Node v22.16.0 (macOS, Darwin 25.5). В `.nvmrc` апстрима указан Node 24. Это важно, см. ниже.
- Команда: `node_modules/.bin/vitest run` (это и есть `pnpm test:unit` = `vitest run`; pnpm через corepack не
  запустился из-за отсутствия кэша `pnpm@12.10.1`, глобально ничего не ставил, вызвал vitest напрямую).
- Время: 907 с (около 15 минут), не зависло, завершилось штатно.
- Итог: Test Files 38 failed | 501 passed (539); Tests 366 failed | 8230 passed | 3 skipped (8599).
- Порты 3050 и 3000 тестами не занимались (шлюз на 3050 не трогали).
- Админские (`test:admin`), e2e и `test:sdk-boundary` не гонялись (вне задачи).

### Причина падений

Подтверждено (проверено на `schemaBoundary.test.ts`): `src/core/validation/schemaBoundary.ts` запускает
`new Worker(.../schemaWorker.ts)` напрямую из `.ts`-файла. На Node 22.16.0 это даёт
`ERR_UNKNOWN_FILE_EXTENSION: Unknown file extension ".ts"` (воспроизведено голым `node -e` с `worker_threads`),
валидатор схем возвращает `schema_evaluation_unavailable`. Апстрим рассчитан на Node 24 (`.nvmrc`), где
`.ts` грузится нативно.

Предположение (не перепроверено прогоном на Node 24): остальные падения имеют ту же причину. Они все в
коде, который проходит через границу схем (каталог возможностей, lazy-loading, метатулы, маршруты API
инструментов, интеракции). Типичные сообщения: `schema_evaluation_unavailable` (24+10 шт),
`Test timed out` (36), `Server startup failed...` (20), `Gateway internal failure` (10),
`Tool inventory not available for this server` (6). Попытка получить Node 24 через `npx node@24` была
заблокирована системой разрешений; перепрогон на Node 24 не делался.

Следствие для следующих задач: Задача 2 (тесты патчей) должна гоняться на Node 24, иначе тесты
транспорта/маршрутизации будут красными по постороннему поводу. Критерий «число упавших не выросло»
сравнивать с этим файлом только при том же Node 22.16; лучше снять второй baseline на Node 24.

### Упавшие файлы (упало тестов из всего)

| Файл                                                                       | Упало / всего |
| -------------------------------------------------------------------------- | ------------- |
| `src/application/backendPreparationAdmission.test.ts`                      | 7 / 42        |
| `src/commands/run/run.rest-errors.test.ts`                                 | 1 / 9         |
| `src/commands/run/run.rest-primary.test.ts`                                | 1 / 40        |
| `src/commands/run/runUtils.schema.test.ts`                                 | 2 / 2         |
| `src/core/capabilities/capabilityAggregator.test.ts`                       | 12 / 18       |
| `src/core/capabilities/capabilityCatalog.test.ts`                          | 42 / 60       |
| `src/core/capabilities/internalToolsIntegration.test.ts`                   | 3 / 12        |
| `src/core/capabilities/lazyLoadingOrchestrator.test.ts`                    | 51 / 64       |
| `src/core/capabilities/lazyLoadingPerformance.test.ts`                     | 5 / 10        |
| `src/core/capabilities/metaToolProvider-template-servers.test.ts`          | 8 / 9         |
| `src/core/capabilities/metaToolProvider.test.ts`                           | 21 / 53       |
| `src/core/capabilities/runtimeCapabilityCatalog.test.ts`                   | 55 / 74       |
| `src/core/protocol/capabilityPaginationHandlers.test.ts`                   | 4 / 24        |
| `src/core/protocol/requestHandlerUtils.test.ts`                            | 1 / 5         |
| `src/core/protocol/requestHandlers-disabledTools.test.ts`                  | 5 / 5         |
| `src/core/protocol/requestHandlers.test.ts`                                | 1 / 52        |
| `src/core/protocol/toolRequestHandlers.visibility.test.ts`                 | 8 / 8         |
| `src/core/server/serverManager.schema-cleanup.test.ts`                     | 1 / 1         |
| `src/core/validation/schemaBoundary.test.ts`                               | 24 / 28       |
| `src/core/validation/schemaJourneys.test.ts`                               | 8 / 8         |
| `src/domains/project-selection/projectBinding.test.ts`                     | 1 / 3         |
| `src/gateway/interactions/validateInteractionResponse.test.ts`             | 5 / 13        |
| `src/sdk/legacy/client/runtime/modernSdkClientAdapter.test.ts`             | 5 / 67        |
| `src/sdk/legacy/server/protocol/requestInteractionScope.test.ts`           | 9 / 22        |
| `src/sdk/legacy/shared/schemaProjection.test.ts`                           | 4 / 9         |
| `src/sdk/legacy/transport/http/modernInboundLifecycle.integration.test.ts` | 1 / 2         |
| `src/server.test.ts`                                                       | 1 / 19        |
| `src/transport/http/routes/apiRoutes.inspect-session.test.ts`              | 6 / 8         |
| `src/transport/http/routes/apiRoutes.inspect-template.test.ts`             | 6 / 25        |
| `src/transport/http/routes/apiRoutes.test.ts`                              | 5 / 26        |
| `src/transport/http/routes/apiRoutes.tool-invocations-context.test.ts`     | 1 / 5         |
| `src/transport/http/routes/apiRoutes.tool-invocations.test.ts`             | 11 / 36       |
| `src/transport/http/routes/apiRoutes.tools.test.ts`                        | 5 / 13        |
| `src/transport/http/routes/modernHttpRoutes.headerAdmission.test.ts`       | 3 / 3         |
| `src/transport/http/routes/modernHttpRoutes.paramHeaders.test.ts`          | 30 / 35       |
| `src/transport/http/routes/modernInteractionBinding.test.ts`               | 6 / 9         |
| `src/transport/http/routes/requestBindingRace.test.ts`                     | 5 / 18        |
| `src/transport/http/routes/toolRoutes.test.ts`                             | 2 / 3         |

Файлы, где упали все или почти все тесты, целиком завязаны на границу схем:
`schemaBoundary`, `schemaJourneys`, `requestHandlers-disabledTools`, `toolRequestHandlers.visibility`,
`modernHttpRoutes.paramHeaders` (30 из 35), `runtimeCapabilityCatalog` (55 из 74), `lazyLoadingOrchestrator` (51 из 64).
Полный лог прогона: `/tmp/vitest-baseline.log` (не в репозитории).

## 2. Изменения 0.39.8 -> 0.40.0

Тег `v0.39.8` есть (1 ноября 2026); между ним и 0.40.0 85 коммитов, 378 файлов в `src`.
Заметка: после 0.39.8 существуют ещё теги 0.39.9 и 0.39.10 (16 ноября), 0.40.0 идёт от ветки, где
они не отражены в CHANGELOG (CHANGELOG пропускает 0.39.3-0.39.10).

### OAuth и продление токенов (refresh)

- **#753 `fix(auth): coordinate upstream OAuth refresh ownership`** (957ba573): главное для нас.
  Новый `src/sdk/legacy/auth/coordinatedOAuth.ts`. `transportFactory.ts` больше НЕ передаёт `authProvider` в
  SDK-транспорт: вместо этого `createCoordinatedOAuthFetch(oauthProvider, legacy, url)` оборачивает fetch и сам
  обрабатывает 401/403 (insufficient_scope): повтор с актуальным токеном, одно продление, затем
  `invalidateRejectedTokens` и терминальная ошибка; `bindCoordinatedOAuthTransport` перехватывает `start()` и
  `finishAuth()`. В `clientSessionRepository.ts` добавлен `invalidateBoundTokens` (отзыв токена только той ревизии,
  что была отправлена) и `signal` в блокировках. `sdkOAuthClientProvider.ts` +235 строк (владение refresh,
  `credentialSnapshot`, `invalidateRejectedTokens`).
  Следствие: любой 401 (в том числе на GET потока событий и DELETE) теперь запускает `authorizeUpstream`.
  Для серверов со статичным `Authorization` и 401 на GET/DELETE (knowledgebase) это ровно тот сценарий,
  против которого был `static-auth-patch`.
- **#654** `send a user-agent on OAuth endpoint requests` (oauthEndpointFetch.ts).
- **#655** `preserve OAuth discovery roles and safe failure diagnostics`: правки discovery, `oauthDiagnostics.ts`.
- **#720** `add explicit discovery compatibility options`: новые опции конфигурации upstream OAuth
  (`core/types/transport.ts`, схема `mcp-config.json`, ADR 0033).
- **#754** `require operator authority for token issuance` (входящая авторизация 1MCP, `auth login`).
- Отдельно про `oauthAuthority.ts`: в диапазоне не менялся (см. таблицу ниже).

### Async-loading, список инструментов, tools/list_changed

- Отдельного коммита про async-loading в диапазоне нет. Флаги `--enable-async-loading`, `--async-*` существовали
  и в 0.39.8; в 0.40.0 `--async-min-servers`, `--async-timeout`, `--async-notify-on-ready` помечены
  "Deprecated compatibility no-op" (слушатель не ждёт порога по числу серверов).
- Список/каталог инструментов затронут через backend preparation и project selection (#635, #636, #640, #652):
  `capabilityCatalog.ts` (+77), `capabilityPagination.ts`, `runtimeCapabilityCatalog.ts`, `toolRequestHandlers.ts`
  (+108), `resourceSubscriptions.ts` (+285). `tools/call` по-прежнему перечисляет все видимые серверы (см. таблицу).
- #752 `reclaim idle sessions and expose admission capacity`: освобождение простаивающих HTTP-сессий.
- #722: POST без `Mcp-Session-Id` теперь отвечает 400.
- #751: `--inbound-http-era dual|legacy-only`.

### Телеметрия

- **#705 Product Usage Telemetry** (b137a4a1), #716, #738: агрегированная телеметрия использования.
  Глобальный флаг (в `src/globalOptions.ts`): "Collect aggregate product usage (env: `ONE_MCP_PRODUCT_TELEMETRY`);
  stored disable always wins", плюс `ONE_MCP_PRODUCT_TELEMETRY_CI`; `ONE_MCP_PRODUCT_TELEMETRY_TEST_SUPPRESSED`
  для тестов. Есть команда `telemetry` (docs/site/en/commands/telemetry.md). Значение по умолчанию (включено или
  выключено) в этой выписке не проверялось: Задача 3/докер-окружение должны явно выставить
  `ONE_MCP_PRODUCT_TELEMETRY=false`.

### Флаги `serve`

Добавлены: `--inbound-http-era` (dual | legacy-only), `--http-body-limit` (env `ONE_MCP_HTTP_BODY_LIMIT`, #759),
`--allow-unauthenticated-network` (подтверждение доступа без авторизации на не-loopback хосте, #754),
группировка help (Transport / Filtering / Deprecated). Deprecated no-op: `--async-min-servers`,
`--async-timeout`, `--async-notify-on-ready`, `--lazy-mode`, `--lazy-direct-expose`, `--auth`.
Прочее в 0.40.0: `run` умеет сбрасывать большие результаты в каталог (#725), backend preparation (#635, #640,
#652), project selection (#636), навык установки и compact bootstrap (#761).

## 3. Карта: собранный файл -> исходник -> статус патча

Все шесть исходников существуют по тому же пути с заменой `build/` -> `src/` и `.js` -> `.ts`.
Сборка (`tsc` + `tsc-alias`) не меняет структуру; в `.ts` отступ 2 пробела, в `.js` 4.

| Собранный файл                                            | Исходник                                                                                                          | Патч (patch-1mcp.sh)              | Статус в 0.40.0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build/sdk/legacy/transport/transportFactory.js`          | `src/sdk/legacy/transport/transportFactory.ts` (HTTP: стр. 222-262, функция `createHTTPTransport`)                | UA_OLD (ua-patch)                 | **Есть как в патче.** Блок `headers: { ...validatedTransport.headers, 'User-Agent': \`1MCP/${MCP_SERVER_VERSION}\` }` на стр. 232-236, апстрим не исправил.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| то же                                                     | то же                                                                                                             | STATIC_OLD (static-auth-patch-v2) | **Изменён (#753).** Строки `createOAuthProvider(...)`, `httpOptions.authProvider = oauthProvider`, `registerSseWireLimitOwner(transport, oauthProvider.fetch)` больше не такие: теперь `createCoordinatedOAuthFetch(...)` как `oauthFetch`, `authProvider` не выставляется, добавлены `transport.oauthProvider` и `bindCoordinatedOAuthTransport`. Проблема (OAuth-discovery после 401 на GET/DELETE) по смыслу осталась и стала шире: `coordinatedOAuth` реагирует на любой 401. Патч надо переписать, а не переносить как есть. Аналогичный код есть и в `createSSETransport` (стр. 190-215). |
| `build/sdk/legacy/server/protocol/toolRequestHandlers.js` | `src/sdk/legacy/server/protocol/toolRequestHandlers.ts` (`acquire` стр. 65-98, вызов в `tools/call` стр. 197-199) | ROUTE_OLD_1                       | **Есть как в патче по смыслу.** `acquire(cursor, signal, { upstream = true } = {})`, затем `lazy ? resolveLazyCapabilityVisibility : resolveCapabilityVisibility(..., 'tools')` и `const visibility = upstream ? resolved : {...serverCandidates: new Map()}`. Отличия только в оформлении: `getRequestSession(inboundConn)` вместо `sessionId`, добавлены `attachCatalogCursorOwner`, `serverConfigs`. Ограничения `only` нет.                                                                                                                                                                 |
| то же                                                     | то же                                                                                                             | ROUTE_OLD_2                       | **Есть как в патче по смыслу.** `await acquire(undefined, extra?.signal, { upstream: !toolListContinuation })` на стр. 197-199, `toolListContinuation` как в патче. Перечисление всех серверов на каждый `tools/call` не исправлено апстримом (не проверялось поведенческим тестом, только чтением кода).                                                                                                                                                                                                                                                                                       |
| `build/sdk/legacy/auth/sdkOAuthClientProvider.js`         | `src/sdk/legacy/auth/sdkOAuthClientProvider.ts`                                                                   | нет патча                         | Сильно изменён (#753, #655, #720).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `build/auth/oauthEndpointFetch.js`                        | `src/auth/oauthEndpointFetch.ts`                                                                                  | нет патча                         | Изменён (#654, #655, #720).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `build/auth/oauthAuthority.js`                            | `src/auth/oauthAuthority.ts`                                                                                      | нет патча                         | В диапазоне 0.39.8..0.40.0 не менялся (по `git diff --stat`). Не проверялось подробно.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `build/auth/storage/clientSessionRepository.js`           | `src/auth/storage/clientSessionRepository.ts`                                                                     | нет патча                         | Изменён (#753): `invalidateBoundTokens`, `signal`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## Что проверено, что предположение

Проверено: число и список тестов, причина падений `schemaBoundary` (воспроизведена), версия Node и `.nvmrc`,
наличие всех шести исходников, тексты блоков UA/ROUTE/STATIC в `.ts` (прочитаны), содержание коммита #753,
список флагов `serve`, имена env телеметрии.
Предположение: что остальные 37 файлов падают по той же причине (Node 22 и `.ts`-воркер); значение телеметрии по
умолчанию; что `tools/call` реально по-прежнему обходит все серверы (по коду, без запуска).

## 4. Прогон на Node 24

Снят до наших правок на коммите 5fcaf6eb (v0.40.0 + BASELINE).

- Окружение: Node v24.22.3 (`/opt/homebrew/opt/node@24/bin`, как в `.node-version`), `node_modules` без переустановки.
- Команда: `node_modules/.bin/vitest run`. Время: 200 с.
- Итог: Test Files 539 passed (539); Tests 8596 passed | 3 skipped (8599); упавших нет.
- Вывод: все 366 падений из раздела 1 были следствием Node 22 (воркер схем из `.ts`). Базой для критерия
  «число упавших не выросло» служит этот прогон: 0 упавших.
- Лог: `/tmp/vitest-n24-base.log` (не в репозитории).
