# Local API guest browser journeys

Install the API's dependencies and this directory's pinned Playwright dev dependencies (`npm ci` at the repository root and `npm --prefix browser-tests ci`). Install the pinned Chromium revision with the Playwright CLI from this directory if it is not already available. From the repo root, run `NETWORK=preview npm --prefix browser-tests run test:guest`, then the same with `NETWORK=preprod`. The suite is opt-in; do not add it to GitHub Actions. For offline qualification use a preinstalled Chromium and the npm cache, with a network namespace that has loopback only.

The tests start the actual Express application on an owned, ephemeral `127.0.0.1` listener with scanning disabled. Only public documentation paths are admitted in the browser or at that listener. There is no Valkey or provider fixture for the guest journeys. Use the rendered Home links and Swagger controls, and do not enable Try it out or execute a Swagger operation. A production URL in the downloaded canonical contract is data, not a test destination.

- **Swagger:** Home → Swagger UI → Handles → `GET /handles/{handle}`; assert required `handle` and optional `hex`, the visible 200 example and Handle schema; reload the deep link without reopening the operation manually.
- **Catalog:** Home → visible OpenAPI JSON → browser Back → real YAML download; validate the JSON Handle contract and require the completed YAML to describe the same document.

Playwright output defaults to the ignored `tmp/guest-browser` directory. Browser coverage complements, and does not replace, the unit/controller or Valkey integration suites.
