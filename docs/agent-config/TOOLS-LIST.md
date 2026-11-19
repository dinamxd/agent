# TOOLS-LIST: полный список инструментов при раннем подключении и вход через OAuth

Снято 2026-11-19 на форке 0.40.0 (+ наши правки), Node 24, тестовый экземпляр на порту 3051
(`agent-config/scripts/1mcp-test-instance.sh`). Рабочий шлюз (3050) не использовался.

## 1. Протокол воспроизведения

Пробник `/tmp/probe/probe.mjs` (вне репозитория; Node 24 + `@modelcontextprotocol/sdk` из `node_modules` форка,
Streamable HTTP): `initialize` → `notifications/initialized` → `tools/list` со всей пагинацией, печатает число
инструментов и время; затем до N секунд ждёт `notifications/tools/list_changed` и после каждого повторяет `tools/list`.
Ключи: `--caps none|roots|sampling|all` (capabilities клиента), `--wait <с>`, `--retry` (повторять `initialize`, пока
шлюз отвечает 503), `--no-poll` (не ждать порт).

Сценарии (`/tmp/probe/scenario.sh early|late <caps>`; суть скрипта):

```bash
export PATH=/opt/homebrew/opt/node@24/bin:$PATH
S=~/cursor_projects/agent-config/scripts/1mcp-test-instance.sh
$S stop; ($S start &)                                  # 1) перезапуск
node /tmp/probe/probe.mjs --caps none --wait 20 --retry   #    опрос порта каждые 50 мс, подключение сразу
$S stop; ($S start &); sleep 20
node /tmp/probe/probe.mjs --caps none --wait 10 --no-poll #  2) контроль: подключение через 20 с
```

Состав тестового экземпляра: 6 серверов (`ai-marketplace`, `dap`, `squad-healthcheck`, `holst` — недоступны/падают на
OAuth-discovery; `knowledgebase` — 10 инструментов, HTTP; `meetings` — 4, stdio). Полный список готовых серверов: 14.

## 2. Результаты (проверено запуском)

До правки (коммит 43c054ef):

| Сценарий                               | Инструментов в первом ответе | list_changed                  | После |
| -------------------------------------- | ---------------------------- | ----------------------------- | ----- |
| 1 раннее, без capabilities             | 4 (только meetings)          | да, через ~1,7 с после ответа | 14    |
| 1 раннее, `roots`                      | 4                            | да, ~2,3 с                    | 14    |
| 1 раннее, `sampling`                   | 4                            | да, ~2,4 с                    | 14    |
| 1 раннее, `roots+sampling+elicitation` | 4                            | да, ~2,3 с                    | 14    |
| 2 контроль, через 20 с (none, roots)   | 14                           | нет                           | 14    |

После правки (`tools/list waits for ready backends`):

| Сценарий                             | Инструментов в первом ответе | list_changed                       | После |
| ------------------------------------ | ---------------------------- | ---------------------------------- | ----- |
| 1 раннее, none                       | 14 (ответ на 0,7 с)          | да (лишнее, безвредное), 1 с после | 14    |
| 1 раннее, roots                      | 14 (ждал 5,5 с)              | да                                 | 14    |
| 1 раннее, roots+sampling+elicitation | 14 (2,3 с)                   | да                                 | 14    |
| 1 раннее, sampling                   | 14 (1,6 с)                   | да                                 | 14    |

Наблюдения:

- Гипотеза подтверждена в части «первый `tools/list` неполный»: HTTP-слушатель принимает сессию, как только готов
  хотя бы один сервер, а `tools/list` отвечает тем, что подключено на этот момент. `list_changed` шлюз присылает
  (по SSE-потоку GET `/mcp`) независимо от capabilities клиента: различий между `none/roots/sampling/all` нет.
  Следовательно, пустой список у Claude Code возникает, если клиент `list_changed` не подхватывает (клиентская сторона;
  со стороны шлюза уведомление уходит).
- Ещё раньше шлюз отвечает на `initialize` кодом 503 `service_unavailable` («No MCP servers are currently
  available»), пока ни один сервер не готов (первые ~0,3–1 с после старта порта). Клиент без повтора это видит как
  недоступный сервер.
- Инструкции шлюза (поле `instructions` из `initialize`) тоже собираются на момент подключения: при раннем
  подключении в них только `meetings`. Правка `tools/list` их не обновляет.
- Ленивый режим выключен (`lazyLoading.enabled=false`, флаг `--enable-lazy-loading` не передаётся): `tools/list`
  возвращает реальные инструменты серверов (`<сервер>_1mcp_<инструмент>`), а не мета-инструменты. От клиента и
  заголовков это не зависит (проверено чтением кода: `lazy` берётся из конфигурации шлюза, не из запроса).
- Старая сессия после перезапуска шлюза (проверено `curl`): POST `tools/list` со старым `Mcp-Session-Id` →
  HTTP 404 `{"error":{"code":-32602,"message":"Session not found. Send an initialize request first..."}}`; GET с
  ним — 404; POST вовсе без `Mcp-Session-Id` — 400 (#722). Пустого списка нет: клиент получает ошибку и должен
  переинициализироваться. Клиент, который на 404 не переинициализируется, остаётся без инструментов, не получив и
  пустого списка. (Тело ответа не в формате JSON-RPC: нет `jsonrpc`/`id`; клиентские SDK это переживают, но не все.)

## 3. Правка: ожидание готовности (коммит `agent-config: tools/list waits for ready backends`)

Первый `tools/list` сессии (без `cursor`, не в ленивом режиме) ждёт, пока в состоянии `pending`/`loading` не останется
ни одного сервера, но не дольше `ONE_MCP_TOOLS_LIST_WAIT_MS` (по умолчанию 10000 мс; `0` — не ждать; неверное
значение → 10000). Серверы `failed`, `awaiting_oauth`, `cancelled` не блокируют. Последующие `tools/list` не ждут.
Код: `src/sdk/legacy/server/protocol/toolsListReadiness.ts`, врезка в `toolRequestHandlers.ts`; тест
`toolsListReadiness.test.ts`. Не затронуто: 503 на `initialize` и устаревшие `instructions` (см. выше).

## 4. Сервер, которому нужен вход (коммит `agent-config: actionable error for unauthorized backend`)

Было (проверено на подделке OAuth-сервера, `/tmp/probe/fake-oauth-mcp.mjs` + свой экземпляр на порту 3052 в
`/tmp/probe/gw2`): после потери токена (отозвана цепочка продления) апстрим отвечал 401, продление давало
`invalid_grant`, наружу шла `UnauthorizedError`. Сервер оставался в состоянии `connected` («Готово»), но его
инструменты пропадали из `tools/list`, а `tools/call` возвращал `-32603 "Error calling tool"`
(`data["app.1mcp/failure"].code = gateway_internal_error`; в логе `Unknown tool`). `bin/gw status` падал с
«Tool inventory not available for this server», `bin/gw call` — код 1.

Стало: сервер переходит в `awaiting_oauth` (и при листинге, и при вызове), его инструменты из последнего успешного
снимка остаются в `tools/list` (память процесса: после перезапуска шлюза у сервера, не прошедшего вход, снимка нет), а
`tools/call` отвечает ошибкой JSON-RPC:

```
code:    -32010
message: server_awaiting_oauth: authorization required: server '<сервер>' needs sign-in. Open <origin>/oauth/authorize/<сервер> in a browser, then retry. Recovery: open <origin>/oauth/authorize/<сервер>
data:    { "code": "server_awaiting_oauth",
           "recoveryCommand": "open <origin>/oauth/authorize/<сервер>",
           "details": { "server": "<сервер>", "status": "awaiting_oauth", "authorizationUrl": "<origin>/oauth/authorize/<сервер>" } }
```

`<origin>` — `externalUrl` шлюза или `http://<host>:<port>`. Тот же код и форма `data`, что у ошибки `1mcp run`
(`src/commands/run/run.ts`, `server_awaiting_oauth`), поэтому `bin/gw` (признаки `details.status == "awaiting_oauth"`,
слово `awaiting_oauth`) завершает вызов кодом 4 в обоих случаях; проверено: `bin/gw call fakeauth/echo` → код 4 и
ссылка. После повторного входа (`/oauth/authorize/<сервер>`) инструменты снова обычные.
