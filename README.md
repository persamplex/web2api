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

Messages and role labels are rendered as text in the provider's chat input. Responses chaining replays stored conversation text. Provider system instructions and role guarantees vary. Token counts are unavailable. The gateway rejects unsupported fields, including tools, multimodal inputs, sampling options, and stream usage options. One verified fixed model is supported per adapter. API key isolation covers response ownership and access. Provider accounts may still impose request and session limits.

## Development and verification

```bash
npm ci
npx playwright install chromium
npm run build
npm test
```

The test fixture is served only by the test runner. It exercises real Chromium, including blocked destinations, secure administrator authentication, invalid selector failures, backend approval, API key separation, live deltas, database reopening, and the dashboard. To run the Python SDK contract as part of the same suite, set `PYTHON_SDK_CHECK` to a Python executable with `openai==2.24.0` installed. A browser screenshot can be saved by setting `WEB2API_SCREENSHOT` to a writable path.

## Current limitations

This initial implementation has a text-only gateway, fixed-model adapters, main-document discovery, and a screenshot-driven browser with mouse clicks, keyboard input, tabs, and scrolling. Target WebSockets and service workers are disabled. Provider-specific authentication and selectors need individual validation. The editor supports JSON editing, formatting and drafts. It does not provide Monaco, executable TypeScript, adapter version history, or diffs. The diagnostic views expose recent events and operation durations without browser traces or historical resource charts.

Use a dedicated deployment and test authorized providers before making the API available to others. See [SECURITY.md](SECURITY.md) for deployment boundaries.
