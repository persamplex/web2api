# Web2API

Run an authorized text chat website through Chromium and expose its verified model through an OpenAI-compatible API. The Integration Lab combines a browser preview, declarative adapter editor, live validation checks, and session status.

## Run with Docker Compose

```bash
read -rsp 'Web2API administrator password: ' ADMIN_PASSWORD
export ADMIN_PASSWORD
docker compose up --build -d
```

Open [the dashboard](http://127.0.0.1:8080). The default Compose listener binds to loopback. Set `PUBLIC_BASE_URL` to an HTTPS origin when using a reverse proxy. Cookies are marked Secure for HTTPS deployments. The Chromium sandbox is on by default and Compose applies the [Playwright Chromium seccomp profile](https://github.com/microsoft/playwright/blob/v1.58.2/utils/docker/seccomp_profile.json).

The `data` volume contains the SQLite database and encryption key. Back up the volume as a unit. Administrative login sessions expire after eight hours and are invalidated on process restart. Browser website sessions are separate and are retained with each approved adapter.

## Onboard a website

1. Enter an authorized URL in the Integration Lab and open it. Log in using the live Chromium preview if required.
2. Enter a model ID and its displayed website label. Use **Discover** for candidate selectors or **Inspect** to copy a selector. The **Copy repair prompt** action summarizes the adapter and check states for manual sharing.
3. Edit the adapter JSON and select **Validate**. Wait for navigation, model, input, sending, new conversation, response, delta, and session restoration checks to finish.
4. Select **Add Website** after all required checks pass. Create a bearer token in **API Management**.

The adapter uses CSS selectors only. It has no executable JavaScript, filesystem, or shell capability. The adapter's `origins` array may include the exact HTTPS origins of supporting assets or sign-in services. Enter this list before opening the browser. The browser network proxy checks every destination against the context allowlist and connects to an explicitly resolved IP. A separate `PRIVATE_BROWSER_ORIGINS` process setting is necessary for exact private-network origins, including local test fixtures.

```json
{
  "url": "https://your-authorized-service.example/chat",
  "model": "my-chat",
  "modelLabel": "My Chat",
  "origins": [],
  "selectors": {
    "input": "textarea",
    "send": "button[type=submit]",
    "user": "[data-role=user]",
    "response": "[data-role=assistant]",
    "generating": "[aria-busy=true]",
    "newChat": "#new-chat",
    "model": "#model-name",
    "signedIn": "#account-menu"
  }
}
```

Use a generation selector that is visible throughout generation and hidden once complete. Configure message selectors to count only actual conversation messages. The optional `signedIn` selector identifies a recognizable authenticated UI state. Validate only sites whose responses append text in order and whose new-conversation control can establish an empty conversation.

## API behavior

Use the `/v1` base URL shown in API Management. Supported endpoints include Models, Chat Completions, Responses, and stored Responses retrieval, deletion, and input item listing. Chat Completions and Responses stream browser-observed text via SSE. Requests use a fresh Chromium context with restored encrypted state. The same website origin runs one generation at a time.

```python
import os
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8080/v1", api_key=os.environ["WEB2API_KEY"])
answer = client.responses.create(model="my-chat", input="Hello", store=False)
print(answer.output_text)
```

Messages and role labels are rendered as text in the provider's chat input. Responses chaining replays stored conversation text. Provider system instructions and role guarantees vary. Token counts are unavailable. The gateway rejects unsupported fields, including tools, multimodal inputs, sampling options, and stream usage options. API key isolation covers response ownership and access. Provider accounts may still impose request and session limits.

## Development and verification

```bash
npm ci
npx playwright install chromium
npm run build
npm test
```

The test fixture is served only by the test runner. It exercises real Chromium, including blocked destinations, secure administrator authentication, invalid selector failures, backend approval, API key separation, live deltas, database reopening, and the dashboard. To run the Python SDK contract as part of the same suite, set `PYTHON_SDK_CHECK` to a Python executable with `openai==2.24.0` installed. A browser screenshot can be saved by setting `WEB2API_SCREENSHOT` to a writable path.

## Diagnose a request

Use **API Management → API playground** to send a text request with an API key. The key field clears when the request starts. Open its trace directly from the result.

Every response includes a server-generated `X-Request-ID`. Capture it from your client, including for errors. The service creates a new ID at the HTTP boundary and uses it throughout validation or API processing. SDKs may expose the response header through their raw-response API.

### Dashboard

1. Open **Logs**, paste the request ID and apply the filter. Select **Trace** to see events in chronological order with offsets relative to the first retained event. The Lab's **View validation trace** opens the same timeline for the most recent validation.
2. Follow the request from HTTP receipt and authentication through queue admission, dequeue, context creation, navigation, model selection, input/send, first output, generation and cleanup. An HTTP `200` with `api.failed` means a stream had already begun when execution failed. Review the terminal SSE error event before relying on the response.
3. Filter **Diagnostics** by `warn` or `error` for rejected requests and operation failures. Use **Performance** to compare Node CPU, resident memory, Chromium context count and queue depth across the last hour, day or week.
4. Save the sanitized timeline with **Download JSON** for a bug report. Include the commit/image identifier, website model, and browser behavior you observed. Share adapter settings separately after removing session-related selectors or URLs.

### Docker commands

```bash
docker compose ps
curl -fsS http://127.0.0.1:8080/health
curl -fsS http://127.0.0.1:8080/ready
docker compose logs --since 30m --tail 200 web2api

# Search Docker logs by the response header value
read -r -p 'X-Request-ID: ' WEB2API_REQUEST_ID
docker compose logs --no-log-prefix --since 2h web2api | grep -F "$WEB2API_REQUEST_ID"
```

Use the published host port if `WEB2API_PORT` is set. `/health` indicates that the HTTP service is alive. `/ready` also requires a connected Chromium process.

### Chromium sandbox blocked by AppArmor

If `/health` is 200, `/ready` is 503, and `browser.startup_failed` reports `sandbox_denied`, check the host's Linux audit log. Run these read-only commands on the Docker host with the required journal access.

```bash
docker compose logs --since 15m web2api | grep -F browser.startup_failed
docker info --format '{{json .SecurityOptions}}'
sudo journalctl -k --since '15 minutes ago' --no-pager | grep -E 'apparmor=.*DENIED.*userns_create'
```

A denial for `userns_create` under `docker-default` means the host profile blocked a user namespace Chromium needs for its sandbox. Hand the audit entry to the host administrator to review a service-specific [AppArmor profile for Docker](https://docs.docker.com/engine/security/apparmor/). Keep Chromium's sandbox and the Compose seccomp profile enabled. Once the approved host configuration is active, verify `/ready`, the running container's profile, and access to a trace created before a container recreation.

| Symptom | Events to inspect | What to check |
| --- | --- | --- |
| HTTP 401 or 403 | `auth.denied`, `http.rejected` | Bearer key status, dashboard session, configured origin, HTTPS proxy and CSRF header |
| HTTP 429 or slow admission | `api.queued`, `api.dequeued` | Queue depth, provider concurrency and API key request limits |
| HTTP 503 at readiness | `browser.startup_failed` | Chromium installation, required shared libraries and Docker seccomp support |
| Browser target failed to load | `operation.failed`, `browser.egress_denied` | The exact allowed origins, DNS, HTTP status, private-origin configuration and provider availability |
| Provider returns the wrong model | `operation.failed` with `select_model`, failing `validation.check` | Current-model selector, exact displayed label and provider model menu |
| Empty output or interrupted stream | `api.first_output`, `api.generated`, `api.failed`, `http.disconnected` | Assistant selector, generation indicator, timeouts, streaming proxy buffering and the client connection |
| Missing trace events | `logging.persistence_failed` | Log level, retention, disk space and write permissions on the data volume |

Log lines are JSON on stdout and stderr. The authenticated dashboard keeps a separate SQLite index over the same events. Configure `LOG_LEVEL=debug` temporarily to include browser request/response types, HTTP statuses, console severity, static traffic, and polling. Restore `LOG_LEVEL=info` after diagnosis. Logs retain 14 days by default and are capped at approximately 100,000 indexed records, with overflow trimmed in batches. Metrics retain 30 days by default. Change these with `LOG_RETENTION_DAYS` and `METRICS_RETENTION_DAYS`. Docker rotates its own output independently.

The trace records stages, durations, counters and fixed categories. It excludes prompts, answer text, bodies, query strings, provider URLs, browser console text, stack traces, cookies, credentials and authorization headers. Browser events are bounded per context. The dashboard timeline exports the newest 299 lines for the selected request. Use the filtered log pagination or Docker output for earlier retained entries.

### Adapter revisions and multiple models

Use the Monaco JSON editor for schema diagnostics, find and replace, undo and formatting. **Websites → Open in lab** loads the approved adapter and its stored website session. **Adapter versions → Version history** opens a previous revision or compares it against the active revision. Revalidate and approve a draft to register a new version. Version approval and the model registry change in one SQLite transaction. Existing single-model integrations migrate on startup.

For a native model `select`, point `selectors.model` to the control. For a custom menu, use `selectors.model` for the displayed selection, `selectors.modelMenu` for the button that opens it, and `selectors.modelOption` for the visible options. **Discover models** reads displayed labels. Add approved candidates to `models` with distinct `id` and `label` values. Before exposing any of them, validation selects each configured model and runs a full test message and delta check. Only declared, validated models are advertised.

## Current limitations

The gateway handles text messages, and the adapter editor accepts declarative JSON. DOM discovery operates in the main document and the browser preview uses screenshots. Target WebSockets and service workers are disabled. Provider-specific authentication and selectors need individual validation. Trace exports contain operational metadata. Full browser snapshots, arbitrary JavaScript execution, and automatic provider repair are outside the current adapter capabilities.

Use a dedicated deployment and test authorized providers before making the API available to others. See [SECURITY.md](SECURITY.md) for deployment boundaries.
