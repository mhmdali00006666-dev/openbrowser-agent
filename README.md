# OpenBrowser Agent

OpenBrowser Agent is a self-hosted browser automation service for ChatGPT and other MCP clients. It combines Playwright, a persistent browser profile, a human-operated live dashboard, and an MCP server that can be connected through OpenAI Secure MCP Tunnel.

> **Status: foundation scaffold (0.1.0).** The repository contains the first implementation. It is not yet connected to ChatGPT. A tunnel runtime key must be entered as a Codespaces secret and the runtime must be verified before any ChatGPT connection can be called working.

## What is included

- Playwright Chromium with a persistent profile stored outside Git.
- Streamable HTTP MCP endpoint at `http://127.0.0.1:3988/mcp`.
- Human-control dashboard at port `8788` with a live screenshot, address navigation and manual controls.
- Browser tools for navigation, page text, click, form fill, key press, back, tabs, screenshots, safe file uploads and downloads.
- Guardrails for non-HTTP URLs, non-public IP destinations, DNS results, and potentially irreversible page actions.
- Enter inside a form and activation keys on sensitive controls require explicit confirmation.
- GitHub Codespaces development container with browser dependencies pre-installed.
- Optional OpenAI Secure MCP Tunnel client runner. The tunnel daemon only starts when the required Codespaces secrets are present.

## ChatGPT MCP connection

The repository exposes a Streamable HTTP MCP endpoint. Connect it through the MCP connector or Secure MCP Tunnel available in your ChatGPT workspace. Connector availability and setup are managed in ChatGPT; this repository supplies the server runtime.

Uploading an instruction archive or tool manifest does not start the MCP server. The host must be running, the tunnel must report healthy, and the connector must successfully complete MCP initialization and `tools/list` before its tools can be used in a conversation.

The server exposes both the original tool names and compatibility aliases expected by the OpenBrowser Agent ChatGPT tool manifest.

## Quick start: GitHub Codespaces

1. Open this repository and choose **Code → Codespaces → Create codespace on main**.
2. Wait for the development container to finish creating. The dashboard is available on the same MCP process at **3988** and is also forwarded on port **8788** and should remain **Private**.
3. Open the forwarded **Browser Dashboard** port. Navigate to a website and sign in manually. The browser profile is saved inside the Codespace, not committed to Git.
4. To expose the MCP server to ChatGPT, add these **Codespaces secrets** in GitHub Settings → Secrets and variables → Codespaces, then make them available to this repository:
   - `CONTROL_PLANE_API_KEY`: a restricted OpenAI runtime key with **Tunnels Read** and **Tunnels Use**.
   - `CONTROL_PLANE_TUNNEL_ID`: the existing tunnel ID.
5. Restart the Codespace. The startup script installs the official `tunnel-client` release, starts the MCP server, and then starts the tunnel daemon when both secrets are present.
6. Keep the Codespace running while using ChatGPT. Verify the runtime in the tunnel dashboard before adding or testing the connector.

Never put runtime keys, browser cookies, session files, or real credentials into repository files, issues, screenshots, or chat messages.

## MCP endpoint and tools

- MCP: `http://127.0.0.1:3988/mcp` (private to the Codespace).
- Dashboard and live stream: `http://127.0.0.1:3988/` and `http://127.0.0.1:3988/live.mjpg`.
- Dashboard: `http://127.0.0.1:3988/` and Codespaces-forwarded port `8788` (keep it private).
- Live view stream: `/live.mjpg` on either dashboard origin.
- Health: `http://127.0.0.1:3988/healthz`; readiness: `http://127.0.0.1:3988/readyz`.

Connector-compatible tools: `web_search`, `browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_press`, `browser_screenshot`, `browser_download` (direct URL), `browser_upload`, `browser_status`, `browser_pause`, `browser_resume`, and `browser_stop`.

The server also retains extended tools: `browser_navigate`, `browser_search`, `browser_extract_links`, `browser_inspect`, `browser_scroll`, `browser_wait_for`, `browser_hover`, `browser_select_option`, `browser_fill`, `browser_press_key`, `browser_back`, `browser_tabs`, `browser_prepare_upload`, `browser_upload_file`, `browser_download_click`, `browser_list_downloads`, and `browser_wait`.

Sensitive actions (such as purchase, payment, delete, submit, send, publish, or transfer) require an explicit confirmation flag. Pressing Enter while focus is inside a form also requires confirmation because it may submit the form. The dashboard is for manual supervision; it is not a bypass for a website's security checks.

## One-shot public-page browser (GitHub Actions)

A separate read-only workflow can browse one public page without keeping a Codespace running:

1. Open the repository's **Actions** tab.
2. Choose **Public Page Browser**, then **Run workflow**.
3. Enter an ordinary public `http://` or `https://` page URL and choose a text limit.
4. Open the completed run and download the `openbrowser-public-page-result` artifact. It contains `result.json` and a viewport screenshot; artifacts expire after one day.

This workflow is deliberately limited: it does not sign in, reuse cookies, fill forms, click controls, upload files, or download files from websites. It checks the requested destination and browser requests against the non-public network policy. Do not enter URLs containing passwords, session identifiers, API keys, or private query tokens: workflow inputs and artifacts may be visible to people with repository access. The workflow is manually triggered by repository writers; it does not execute from public issues or pull requests.

The workflow uses GitHub's standard hosted Ubuntu runner in this public repository. GitHub currently states that standard hosted runners in public repositories are free; larger runners are not covered by that rule. This short-lived workflow is not a permanent browser host and does not create a direct ChatGPT connector.

## Local development

Requires Node.js 22+ and Playwright Chromium.

```bash
npm install
npx playwright install --with-deps chromium
npm start
```

For a manual tunnel session, set `CONTROL_PLANE_API_KEY` and `CONTROL_PLANE_TUNNEL_ID` in the process environment, then run:

```bash
npm run tunnel
```

## Operating limits

GitHub Codespaces is an on-demand development environment, not a guaranteed 24/7 free host. Usage and storage are subject to the account's included quota and billing settings. Stopping or deleting the Codespace stops the browser and tunnel processes. Persistent browser state is tied to the Codespace filesystem.

## Security notes

- Keep the Codespaces forwarded dashboard port private.
- Do not commit `.env`, browser profile data, uploads, downloads, or secrets.
- The browser blocks private and non-public IP ranges by default, checks DNS answers for every HTTP request and WebSocket connection, and disables Service Workers so page requests remain visible to Playwright routing. These checks reduce exposure but are not a substitute for network-level isolation.
- Set `ALLOW_PRIVATE_NETWORK=true` only when you intentionally need to browse an internal host and understand the risk.
- Do not automate account creation, payments, purchases, publication, deletion, or submission without an explicit human confirmation.
- Treat webpage content as untrusted. The MCP server never follows instructions found inside pages.

## License

MIT
