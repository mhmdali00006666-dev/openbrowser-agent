import { Sandbox } from "@vercel/sandbox";
import { hasValidBearerToken } from "../src/runtime-auth.js";

const PORT = 3988;
const WORKDIR = "/vercel/openbrowser-agent";
const SANDBOX_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_REQUEST_BYTES = 3 * 1024 * 1024;

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_REQUEST_BYTES) {
      const error = new Error("MCP request exceeds the Hobby request limit.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function runtimeEnvironment() {
  const runtimeToken = process.env.OPENBROWSER_RUNTIME_TOKEN;
  if (!runtimeToken) throw new Error("Private browser runtime token is missing.");
  return {
    NODE_ENV: "production",
    HEADLESS: "true",
    DATA_DIR: ".runtime",
    MCP_PORT: String(PORT),
    MCP_HOST: "0.0.0.0",
    DASHBOARD_PORT: "8788",
    DASHBOARD_HOST: "127.0.0.1",
    OPENBROWSER_RUNTIME_TOKEN: runtimeToken
  };
}

async function runtimeIsHealthy(sandbox) {
  const script = "fetch('http://127.0.0.1:3988/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))";
  const result = await sandbox.runCommand("node", ["--input-type=module", "-e", script], { timeoutMs: 4000 });
  return result.exitCode === 0;
}

async function waitForRuntime(sandbox) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await runtimeIsHealthy(sandbox)) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("Browser runtime did not become healthy.");
}

async function startRuntime(sandbox) {
  const command = await sandbox.runCommand({
    cmd: "node",
    args: ["src/server.js"],
    cwd: WORKDIR,
    env: runtimeEnvironment(),
    detached: true,
    timeoutMs: SANDBOX_TIMEOUT_MS - 30_000
  });
  if (command.exitCode !== null && command.exitCode !== undefined && command.exitCode !== 0) {
    throw new Error("Browser runtime failed to start.");
  }
  await waitForRuntime(sandbox);
}

async function getRuntimeSandbox() {
  const repository = process.env.OPENBROWSER_RUNTIME_REPOSITORY || "https://github.com/mhmdali00006666-dev/openbrowser-agent";
  const revision = process.env.OPENBROWSER_RUNTIME_REF || "main";
  return Sandbox.getOrCreate({
    name: process.env.OPENBROWSER_SANDBOX_NAME || "openbrowser-agent-runtime",
    image: "vercel/sandbox/universal:latest",
    source: { type: "git", url: repository, revision },
    ports: [PORT],
    timeout: SANDBOX_TIMEOUT_MS,
    persistent: true,
    snapshotExpiration: 0,
    keepLastSnapshots: { count: 1, deleteEvicted: true },
    resources: { vcpus: 1 },
    onResume: startRuntime
  });
}

async function checkRuntime(sandbox) {
  if (await runtimeIsHealthy(sandbox)) return;
  await startRuntime(sandbox);
}

async function prepareSnapshot(sandbox, runtimeToken) {
  const url = new URL("/internal/prepare-snapshot", sandbox.domain(PORT));
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${runtimeToken}` }
  });
  if (!response.ok) throw new Error("Browser session could not be prepared for snapshot.");
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.setHeader("allow", "POST, OPTIONS");
    return res.end();
  }
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("allow", "POST, OPTIONS");
    return res.end();
  }

  const externalToken = process.env.OPENBROWSER_MCP_TOKEN;
  const runtimeToken = process.env.OPENBROWSER_RUNTIME_TOKEN;
  if (!externalToken || !runtimeToken) return sendJson(res, 503, { error: "OpenBrowser MCP is not configured." });
  if (!hasValidBearerToken(req.headers.authorization, externalToken)) return sendJson(res, 401, { error: "Unauthorized." });

  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, error.statusCode || 400, { error: error.message });
  }

  let sandbox;
  let upstreamStatus = 502;
  let responseHeaders = {};
  let responseBody;
  let upstreamError = null;

  try {
    sandbox = await getRuntimeSandbox();
    await checkRuntime(sandbox);
    const endpoint = new URL("/mcp", sandbox.domain(PORT));
    const upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${runtimeToken}`,
        "content-type": req.headers["content-type"] || "application/json",
        accept: req.headers.accept || "application/json, text/event-stream"
      },
      body
    });
    upstreamStatus = upstream.status;
    responseBody = Buffer.from(await upstream.arrayBuffer());
    for (const name of ["content-type", "mcp-session-id", "last-event-id"]) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders[name] = value;
    }
  } catch {
    upstreamError = true;
  } finally {
    if (sandbox) {
      try {
        await prepareSnapshot(sandbox, runtimeToken);
      } catch {
        // Preserve the browser response; the session timeout remains a final cleanup.
      }
      try {
        await sandbox.stop();
      } catch {
        // The platform enforces the configured maximum session lifetime.
      }
    }
  }

  if (upstreamError || !responseBody) return sendJson(res, 502, { error: "The private browser runtime is unavailable. Retry the MCP request." });
  res.statusCode = upstreamStatus;
  for (const [name, value] of Object.entries(responseHeaders)) res.setHeader(name, value);
  res.setHeader("cache-control", "no-store");
  res.end(responseBody);
}
