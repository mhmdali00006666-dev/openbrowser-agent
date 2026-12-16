import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { assertSafeHttpUrl } from "../src/security.js";

const outputDir = path.resolve(process.env.ARTIFACT_DIR || "artifacts");
const rawMaxChars = Number(process.env.TASK_MAX_CHARS || 12000);
const maxChars = Number.isInteger(rawMaxChars)
  ? Math.min(20000, Math.max(1000, rawMaxChars))
  : 12000;

async function main() {
  await fs.mkdir(outputDir, { recursive: true });

  let browser;
  let page;
  let result;
  let screenshotSaved = false;
  let blockedRequests = 0;

  try {
    const rawUrl = String(process.env.TASK_URL || "").trim();
    if (!rawUrl) throw new Error("TASK_URL is required.");

    // Never permit private, loopback, link-local, reserved, or credentialed URLs.
    const target = await assertSafeHttpUrl(rawUrl, {
      allowPrivate: false,
      resolveDns: true
    });

    browser = await chromium.launch({
      headless: true,
      args: ["--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check"]
    });

    const context = await browser.newContext({
      acceptDownloads: false,
      serviceWorkers: "block",
      viewport: { width: 1280, height: 850 }
    });
    context.setDefaultTimeout(10000);

    // Revalidate every HTTP request, including redirects and subresources.
    // This reduces SSRF/DNS-rebinding exposure but is not a replacement for network isolation.
    await context.route("**/*", async (route) => {
      const requestUrl = route.request().url();
      if (/^(about:|data:|blob:)/i.test(requestUrl)) {
        await route.continue();
        return;
      }
      try {
        await assertSafeHttpUrl(requestUrl, {
          allowPrivate: false,
          resolveDns: true
        });
        await route.continue();
      } catch {
        blockedRequests += 1;
        await route.abort("blockedbyclient");
      }
    });

    await context.routeWebSocket("**/*", async (socket) => {
      try {
        const targetUrl = new URL(socket.url());
        if (targetUrl.protocol === "ws:") targetUrl.protocol = "http:";
        else if (targetUrl.protocol === "wss:") targetUrl.protocol = "https:";
        else throw new Error("Unsupported WebSocket protocol.");

        await assertSafeHttpUrl(targetUrl.href, {
          allowPrivate: false,
          resolveDns: true
        });
        socket.connectToServer();
      } catch {
        await socket.close({ code: 1008, reason: "Blocked by public-network policy" });
      }
    });

    page = await context.newPage();
    page.setDefaultNavigationTimeout(30000);
    page.on("dialog", (dialog) => {
      void dialog.dismiss().catch(() => {});
    });

    const response = await page.goto(target.href, {
      waitUntil: "domcontentloaded",
      timeout: 30000
    });
    await page.waitForTimeout(800);

    const title = await page.title().catch(() => "");
    const finalUrl = page.url();
    const text = await page.locator("body").innerText({ timeout: 10000 }).catch(() => "");
    result = {
      ok: true,
      requestedUrl: target.href,
      finalUrl,
      title,
      httpStatus: response?.status() ?? null,
      capturedAt: new Date().toISOString(),
      maxChars,
      text: text.slice(0, maxChars),
      truncated: text.length > maxChars,
      blockedRequests
    };

    await page.screenshot({
      path: path.join(outputDir, "screenshot.png"),
      type: "png",
      fullPage: false,
      animations: "disabled"
    });
    screenshotSaved = true;
  } catch (error) {
    result = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      capturedAt: new Date().toISOString(),
      blockedRequests
    };

    if (page && !page.isClosed()) {
      try {
        await page.screenshot({
          path: path.join(outputDir, "screenshot.png"),
          type: "png",
          fullPage: false,
          animations: "disabled"
        });
        screenshotSaved = true;
      } catch {
        // Keep the JSON error report even when a screenshot is unavailable.
      }
    }
  } finally {
    await browser?.close().catch(() => {});
  }

  if (screenshotSaved) result.screenshot = "screenshot.png";
  await fs.writeFile(
    path.join(outputDir, "result.json"),
    JSON.stringify(result, null, 2) + "\n",
    { mode: 0o600 }
  );

  process.stdout.write(JSON.stringify({
    ok: result.ok,
    title: result.title || null,
    finalUrl: result.finalUrl || null,
    textCharacters: result.text?.length || 0,
    blockedRequests: result.blockedRequests,
    screenshotSaved
  }) + "\n");

  if (!result.ok) process.exitCode = 1;
}

await main();
