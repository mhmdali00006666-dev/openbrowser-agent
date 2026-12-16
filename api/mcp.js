import { Sandbox } from "@vercel/sandbox";
import { hasValidBearerToken } from "../src/runtime-auth.js";

const PORT = 3988;
const WORKDIR = "/vercel/sandbox";
const SANDBOX_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_REQUEST_BYTES = 3 * 1024 * 1024;
const READINESS_ATTEMPTS = 20;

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
      const error = new Error("MCP request is too large for the Hobby Function request limit.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

async function runChecked(sandbox, command, args, options = {}) {
  const result = await sandbox.runCommand({
    cmd: command,
    args,
    cwd: WORKDIR,
    timeoutMs: options.timeoutMs ?? 45_000,
    sudo: options.sudo ?? false
  });

  if (result.exitCode !== 0) {
    throw new Error(`Sandbox setup command failed: ${command} ${args[0] || ""}`);
  }

  return result;
}

function runtimeEnvironment() {
  const runtimeToken = process.env.OPENBROWSER_RUNTIME_TOKEN;
  if (!runtimeToken) throw new Error("The private browser runtime token is not configured.");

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
    throw new Error("The browser runtime process exited during startup.");
  }

  const healthCheck = "fetch('http://127.0.0.1:3988/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))";
  for (let attempt = 0; attempt < READINESS_ATTEMPTS; attempt += 1) {
    const result = await sandbox.runCommand("node", ["--input-type=module", "-e", healthCheck], { timeoutMs: 4_000 });
    if (result.exitCode === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }

  throw new Error("The browser runtime did not become ready inside the sandbox.");
}

async function provisionSandbox(sandbox) {
  await runChecked(sandbox, "npm", ["install", "--no-audit", "--no-fund"], { timeoutMs: 45_000 });
  await runChecked(
    sandbox,
    "npx",
    ["playwright", "install", "--with-deps", "chromium"],
    { sudo: true, timeoutMs: 45_000 }
  );
  await startRuntime(sandbox);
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
    onCreate: provisionSandbox,
    onResume: startRuntime
  });
}

async function ensureRuntimeReady(sandbox) {
  const healthCheck = "fetch('http://127.0.0.1:3988/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))";
  const result = await sandbox.runCommand("node", ["--input-type=module", "-e", healthCheck], { timeoutMs: 4_000 });
  if (result.exitCode === 0) return;
  await startRuntime(sandbox);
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
  if (!externalToken || !runtimeToken) {
    return sendJson(res, 503, { error: "OpenBrowser MCP is not configured." });
  }

  if (!hasValidBearerToken(req.headers.authorization, externalToken)) {
    return sendJson(res, 401, { error: "Unauthorized." });
  }

  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, error.statusCode || 400, { error: error.message });
  }

  try {
    const sandbox = await getRuntimeSandbox();
    await ensureRuntimeReady(sandbox);

    const endpoint = new URL("/mcp", sandbox.domain(PORT));
    const upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        "authorization": `Bearer ${runtimeToken}`,
        "content-type": req.headers["content-type"] || "application/json",
        "accept": req.headers.accept || "application/json, text/event-stream"
      },
      body
    });

    res.statusCode = upstream.status;
    for (const header of ["content-type", "cache-control", "mcp-session-id", "last-event-id"]) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    res.setHeader("cache-control", "no-store");
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    sendJson(res, 502, { error: "The private browser runtime is temporarily unavailable. Retry the MCP request." });
  }
}
