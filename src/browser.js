import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import {
  assertSafeHttpUrl,
  isSensitiveAction,
  requiresSensitiveKeyConfirmation,
  safeFileName
} from "./security.js";

export class BrowserController {
  constructor() {
    this.context = null;
    this.page = null;
    this.dataDir = path.resolve(process.env.DATA_DIR || ".runtime");
    this.uploadDir = path.join(this.dataDir, "uploads");
    this.downloadDir = path.join(this.dataDir, "downloads");
    this.lastAction = "Browser starting";
    this.lastError = null;
    this.startedAt = null;
  }

  async start() {
    await fs.mkdir(this.uploadDir, { recursive: true });
    await fs.mkdir(this.downloadDir, { recursive: true });
    const profileDir = path.join(this.dataDir, "browser-profile");
    await fs.mkdir(profileDir, { recursive: true });
    this.context = await chromium.launchPersistentContext(profileDir, {
      headless: process.env.HEADLESS !== "false",
      acceptDownloads: true,
      serviceWorkers: "block",
      viewport: { width: 1280, height: 850 },
      args: ["--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check"]
    });
    this.context.setDefaultTimeout(12000);

    // Re-check DNS for every HTTP request, including redirects and subresources.
    // This reduces DNS-rebinding exposure; it is not a substitute for network isolation.
    await this.context.route("**/*", async (route) => {
      const requestUrl = route.request().url();
      if (/^(about:|data:|blob:)/i.test(requestUrl)) return route.continue();
      try {
        await assertSafeHttpUrl(requestUrl, { resolveDns: true });
        await route.continue();
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        await route.abort("blockedbyclient");
      }
    });

    // Apply the same destination policy to WebSocket connections before forwarding them.
    await this.context.routeWebSocket("**/*", async (socket) => {
      try {
        const target = new URL(socket.url());
        if (target.protocol === "ws:") target.protocol = "http:";
        else if (target.protocol === "wss:") target.protocol = "https:";
        else throw new Error("Unsupported WebSocket protocol.");
        await assertSafeHttpUrl(target.href, { resolveDns: true });
        socket.connectToServer();
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        await socket.close({ code: 1008, reason: "Blocked by browser network policy" });
      }
    });

    this.page = this.context.pages()[0] || await this.context.newPage();
    this.context.on("page", (page) => {
      this.page = page;
      this.lastAction = "New tab opened";
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) this.lastAction = "Page navigated";
      });
    });
    this.page.on("framenavigated", (frame) => {
      if (frame === this.page.mainFrame()) this.lastAction = "Page navigated";
    });
    this.startedAt = new Date().toISOString();
    this.lastAction = "Browser ready";
    return this.status();
  }

  async currentPage() {
    if (!this.context) throw new Error("Browser is not started.");
    if (!this.page || this.page.isClosed()) {
      this.page = this.context.pages()[0] || await this.context.newPage();
    }
    return this.page;
  }

  async navigate(rawUrl) {
    const url = await assertSafeHttpUrl(rawUrl);
    const page = await this.currentPage();
    const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(500);
    this.lastAction = "Navigated to " + new URL(page.url()).hostname;
    this.lastError = null;
    return { url: page.url(), title: await page.title(), status: response?.status() ?? null };
  }

  async snapshot(maxChars = 14000) {
    const page = await this.currentPage();
    const title = await page.title().catch(() => "");
    const text = await page.locator("body").innerText({ timeout: 10000 }).catch(() => "");
    this.lastAction = "Page text captured";
    return { url: page.url(), title, text: text.slice(0, maxChars), truncated: text.length > maxChars };
  }

  async click(selector, confirmed = false) {
    const page = await this.currentPage();
    const locator = page.locator(selector).first();
    await locator.waitFor({ state: "visible" });
    const meta = await locator.evaluate((el) => ({
      text: (el.innerText || el.textContent || "").trim().slice(0, 180),
      label: el.getAttribute("aria-label") || "",
      title: el.getAttribute("title") || "",
      type: el.getAttribute("type") || "",
      name: el.getAttribute("name") || "",
      href: el.getAttribute("href") || ""
    }));
    if (isSensitiveAction(meta) && !confirmed) {
      throw new Error("This element may perform an irreversible action. Repeat with confirmSensitive=true only after human approval.");
    }
    await locator.click();
    this.lastAction = "Clicked selector: " + selector.slice(0, 100);
    return { clicked: true, element: meta };
  }

  async fill(selector, value) {
    const page = await this.currentPage();
    await page.locator(selector).first().fill(String(value));
    this.lastAction = "Filled a form field";
    return { filled: true, selector };
  }

  async pressKey(key, confirmed = false) {
    const page = await this.currentPage();
    const normalized = String(key).trim().toLowerCase();
    if (normalized === "enter" || normalized === "space") {
      const meta = await page.evaluate(() => {
        const element = document.activeElement;
        const form = element?.form || element?.closest?.("form") || null;
        return {
          inForm: Boolean(form),
          text: (element?.innerText || element?.textContent || "").trim().slice(0, 180),
          label: element?.getAttribute?.("aria-label") || "",
          title: element?.getAttribute?.("title") || "",
          type: element?.getAttribute?.("type") || "",
          name: element?.getAttribute?.("name") || "",
          value: element && "value" in element ? String(element.value).slice(0, 180) : "",
          href: element?.getAttribute?.("href") || ""
        };
      });
      if (requiresSensitiveKeyConfirmation(key, meta) && !confirmed) {
        throw new Error("This key may submit a form or activate a sensitive control. Repeat with confirmSensitive=true only after human approval.");
      }
    }
    await page.keyboard.press(key);
    this.lastAction = "Pressed a keyboard key";
    return { pressed: key };
  }

  async typeText(text) {
    const page = await this.currentPage();
    await page.keyboard.type(String(text));
    this.lastAction = "Typed text into the focused page";
    return { typed: true, length: String(text).length };
  }

  async clickPoint(x, y) {
    const page = await this.currentPage();
    const px = Number(x);
    const py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py) || px < 0 || py < 0 || px > 1280 || py > 850) {
      throw new Error("Click coordinates are outside the browser viewport.");
    }
    await page.mouse.click(px, py);
    this.lastAction = "Human dashboard clicked the page";
    return { clicked: true, x: px, y: py };
  }

  async back() {
    const page = await this.currentPage();
    await page.goBack({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => null);
    this.lastAction = "Navigated back";
    return { url: page.url(), title: await page.title().catch(() => "") };
  }

  async refresh() {
    const page = await this.currentPage();
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
    this.lastAction = "Page refreshed";
    return { url: page.url(), title: await page.title() };
  }

  async tabs() {
    const pages = this.context.pages();
    const result = [];
    for (let index = 0; index < pages.length; index += 1) {
      result.push({ index, url: pages[index].url(), title: await pages[index].title().catch(() => "") });
    }
    return result;
  }

  async screenshot() {
    const page = await this.currentPage();
    return page.screenshot({ type: "png", fullPage: false, animations: "disabled" });
  }

  async prepareUpload(filename, base64) {
    const name = safeFileName(filename);
    const encoded = String(base64 || "").replace(/^data:[^,]+,/, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length > 11000000) {
      throw new Error("Upload must be valid base64 and no larger than 8 MB.");
    }
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length > 8 * 1024 * 1024) throw new Error("Upload exceeds the 8 MB limit.");
    const target = path.join(this.uploadDir, name);
    await fs.writeFile(target, bytes, { mode: 0o600 });
    this.lastAction = "Prepared an upload file";
    return { filename: name, bytes: bytes.length };
  }

  async uploadFile(selector, filename) {
    const name = safeFileName(filename);
    const target = path.join(this.uploadDir, name);
    await fs.access(target);
    const page = await this.currentPage();
    await page.locator(selector).first().setInputFiles(target);
    this.lastAction = "Attached a prepared file";
    return { uploaded: true, filename: name };
  }

  async listDownloads() {
    const entries = await fs.readdir(this.downloadDir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const filename = safeFileName(entry.name);
      const stat = await fs.stat(path.join(this.downloadDir, filename));
      files.push({ filename, bytes: stat.size, modifiedAt: stat.mtime.toISOString() });
    }
    return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  async readDownload(filename) {
    const name = safeFileName(filename);
    const target = path.join(this.downloadDir, name);
    const bytes = await fs.readFile(target);
    return { filename: name, bytes };
  }

  async download(selector, confirmed = false) {
    const page = await this.currentPage();
    const locator = page.locator(selector).first();
    await locator.waitFor({ state: "visible" });
    const meta = await locator.evaluate((el) => ({
      text: (el.innerText || el.textContent || "").trim().slice(0, 180),
      label: el.getAttribute("aria-label") || "",
      title: el.getAttribute("title") || "",
      type: el.getAttribute("type") || "",
      name: el.getAttribute("name") || "",
      href: el.getAttribute("href") || ""
    }));
    if (isSensitiveAction(meta) && !confirmed) {
      throw new Error("This element may perform an irreversible action. Human approval is required.");
    }
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 30000 }),
      locator.click()
    ]);
    const filename = safeFileName(download.suggestedFilename());
    const target = path.join(this.downloadDir, filename);
    await download.saveAs(target);
    this.lastAction = "Downloaded " + filename;
    return { filename, path: target, url: download.url() };
  }

  async wait(milliseconds) {
    const ms = Math.max(0, Math.min(Number(milliseconds) || 0, 10000));
    await (await this.currentPage()).waitForTimeout(ms);
    this.lastAction = "Waited " + ms + " ms";
    return { waitedMs: ms };
  }

  async status() {
    const page = this.context ? await this.currentPage() : null;
    return {
      ready: Boolean(this.context && page),
      url: page?.url() || "about:blank",
      title: page ? await page.title().catch(() => "") : "",
      tabs: this.context?.pages().length || 0,
      lastAction: this.lastAction,
      lastError: this.lastError,
      startedAt: this.startedAt,
      headless: process.env.HEADLESS !== "false"
    };
  }

  async close() {
    if (this.context) await this.context.close();
    this.context = null;
    this.page = null;
  }
}
