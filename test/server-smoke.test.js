import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MCP_PORT = 18765;
const DASHBOARD_PORT = 18788;
const BASE = "http://127.0.0.1:" + MCP_PORT;
const DASHBOARD = "http://127.0.0.1:" + DASHBOARD_PORT;

async function waitForServer(child, timeoutMs = 30000) {
  const start = Date.now();
  let lastError;
  while (Date.now() - start < timeoutMs) {
    if (child.exitCode !== null) throw new Error("Server exited early with code " + child.exitCode);
    try {
      const response = await fetch(BASE + "/healthz");
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Server did not become healthy: " + (lastError?.message || "timeout"));
}

test("server starts, serves dashboard, and exposes working MCP tools", { timeout: 90000 }, async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "openbrowser-smoke-"));
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: process.cwd(),
    stdio: "ignore",
    env: {
      ...process.env,
      MCP_PORT: String(MCP_PORT),
      DASHBOARD_PORT: String(DASHBOARD_PORT),
      DATA_DIR: dataDir,
      HEADLESS: "true"
    }
  });

  t.after(async () => {
    if (child.exitCode === null) child.kill("SIGTERM");
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const timeout = setTimeout(resolve, 3000);
      child.once("exit", () => { clearTimeout(timeout); resolve(); });
    });
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  await waitForServer(child);

  const health = await (await fetch(BASE + "/readyz")).json();
  assert.equal(health.ready, true);
  assert.equal(health.browser.ready, true);

  const dashboard = await fetch(DASHBOARD + "/");
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /OpenBrowser Agent/);

  const samePortDashboard = await fetch(BASE + "/");
  assert.equal(samePortDashboard.status, 200);
  assert.match(await samePortDashboard.text(), /OpenBrowser Agent/);
  const liveStream = await fetch(BASE + "/live.mjpg");
  assert.equal(liveStream.status, 200);
  assert.ok(liveStream.headers.get("content-type").includes("multipart/x-mixed-replace"));
  await liveStream.body.cancel();

  const screenshot = await fetch(DASHBOARD + "/api/screenshot");
  assert.equal(screenshot.status, 200);
  const screenshotBytes = Buffer.from(await screenshot.arrayBuffer());
  assert.deepEqual([...screenshotBytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

  const init = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "accept": "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "openbrowser-smoke-test", version: "1.0.0" }
      }
    })
  });
  assert.equal(init.status, 200, "MCP initialize failed: " + await init.clone().text());
  const initBody = await init.json();
  assert.equal(initBody.jsonrpc, "2.0");
  assert.ok(initBody.result?.protocolVersion);

  const protocolVersion = initBody.result.protocolVersion;
  const sessionId = init.headers.get("mcp-session-id");
  const mcpHeaders = {
    "content-type": "application/json",
    "accept": "application/json, text/event-stream",
    "mcp-protocol-version": protocolVersion,
    ...(sessionId ? { "mcp-session-id": sessionId } : {})
  };

  const initialized = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: mcpHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
  });
  assert.ok([200, 202].includes(initialized.status), "MCP initialized notification failed: " + await initialized.clone().text());

  const toolsResponse = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: mcpHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
  });
  const toolsResponseText = await toolsResponse.text();
  assert.equal(toolsResponse.status, 200, "MCP tools/list failed: " + toolsResponseText);
  const toolsBody = JSON.parse(toolsResponseText);
  const toolNames = toolsBody.result?.tools?.map((tool) => tool.name) || [];
  assert.ok(toolNames.includes("browser_navigate"));
  assert.ok(toolNames.includes("browser_open"));
  assert.ok(toolNames.includes("web_search"));
  assert.ok(toolNames.includes("browser_type"));
  assert.ok(toolNames.includes("browser_press"));
  assert.ok(toolNames.includes("browser_download"));
  assert.ok(toolNames.includes("browser_upload"));
  assert.ok(toolNames.includes("browser_pause"));
  assert.ok(toolNames.includes("browser_resume"));
  assert.ok(toolNames.includes("browser_stop"));
  assert.ok(toolNames.includes("browser_screenshot"));
  assert.ok(toolNames.includes("browser_upload_file"));
  for (const name of [
    "browser_extract_links",
    "browser_inspect",
    "browser_scroll",
    "browser_wait_for",
    "browser_hover",
    "browser_select_option"
  ]) {
    assert.ok(toolNames.includes(name), "Missing MCP tool: " + name);
  }

  const callResponse = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: mcpHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "browser_navigate", arguments: { url: "https://example.com" } }
    })
  });
  const callText = await callResponse.text();
  assert.equal(callResponse.status, 200, "MCP browser_navigate failed: " + callText);
  const callBody = JSON.parse(callText);
  assert.notEqual(callBody.result?.isError, true);
  assert.match(JSON.stringify(callBody.result), /example\.com/i);

  async function callTool(id, name, args) {
    const response = await fetch(BASE + "/mcp", {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args }
      })
    });
    const responseText = await response.text();
    assert.equal(response.status, 200, name + " failed: " + responseText);
    const body = JSON.parse(responseText);
    assert.notEqual(body.result?.isError, true, name + " returned an MCP tool error: " + (body.result?.content?.[0]?.text || responseText));
    return JSON.parse(body.result.content[0].text);
  }

  const waitResult = await callTool(4, "browser_wait_for", { selector: "body", state: "visible" });
  assert.equal(waitResult.ready, true);

  const inspected = await callTool(5, "browser_inspect", { selector: "body" });
  assert.equal(inspected.tag, "body");
  assert.ok(inspected.text.length > 20, "Inspect should return page text.");
  assert.equal("value" in inspected, false, "Inspect must not disclose input values.");

  const links = await callTool(6, "browser_extract_links", { maxLinks: 10 });
  assert.equal(links.links.length, links.count);
  assert.ok(links.count <= 10);

  const position = await callTool(7, "browser_scroll", { direction: "down", amount: 100 });
  assert.equal(typeof position.y, "number");

  const hovered = await callTool(8, "browser_hover", { selector: "body" });
  assert.equal(hovered.hovered, true);

  const aliasOpen = await callTool(9, "browser_open", { url: "https://example.com" });
  assert.match(aliasOpen.url, /example\.com/);

  const status = await callTool(10, "browser_status", {});
  assert.equal(status.ready, true);
  assert.equal(status.paused, false);
  assert.ok(Array.isArray(status.recentEvents));

  const paused = await callTool(11, "browser_pause", {});
  assert.equal(paused.paused, true);
  const blockedDuringPause = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: mcpHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "browser_snapshot", arguments: {} }
    })
  });
  const pausedBody = await blockedDuringPause.json();
  assert.equal(pausedBody.result?.isError, true, "Browser operations must be blocked while paused.");

  const resumed = await callTool(13, "browser_resume", {});
  assert.equal(resumed.paused, false);

  const pressed = await callTool(14, "browser_press", { key: "Escape" });
  assert.equal(pressed.pressed, "Escape");

  const stopped = await callTool(15, "browser_stop", {});
  assert.equal(stopped.stopped, true);
  const stoppedStatus = await callTool(16, "browser_status", {});
  assert.equal(stoppedStatus.ready, false);
  const reopened = await callTool(17, "browser_open", { url: "https://example.com" });
  assert.match(reopened.url, /example\.com/);
});
