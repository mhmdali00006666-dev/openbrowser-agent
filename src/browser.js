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
    this.stateFile = path.join(this.dataDir, "browser-state.json");
    this.stateWrite = Promise.resolve();
    this.lastAction = "Browser starting";
    this.lastError = null;
    this.startedAt = null;
    this.paused = false;
    this.stopped = false;
    this.events = [];
    this.recordAction("Browser starting");
  }

  recordAction(action) {
    this.lastAction = String(action);
    this.events.unshift({ at: new Date().toISOString(), type: "action", action: this.lastAction.slice(0, 160) });
    if (this.events.length > 25) this.events.length = 25;
  }

  recordError(error) {
    this.lastError = error instanceof Error ? error.message : String(error);
    this.events.unshift({ at: new Date().toISOString(), type: "error", action: "Browser action failed" });
    if (this.events.length > 25) this.events.length = 25;
  }

  async persistSessionState() {
    if (!this.context) return;
    const pages = this.context.pages().filter((page) => !page.isClosed());
    const urls = pages.map((page) => page.url()).filter((url) => /^https?:\\/\\//i.test(url));
    const activeIndex = Math.max(0, pages.indexOf(this.page));
    const state = { urls, activeIndex, savedAt: new Date().toISOString() };
    const operation = this.stateWrite.then(async () => {
      const temporary = this.stateFile + ".tmp";
      await fs.writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
      await fs.rename(temporary, this.stateFile);
    });
    this.stateWrite = operation.catch((error) => this.recordError(error));
    await operation;
  }

  async restoreSessionState() {
    let state;
    try {
      state = JSON.parse(await fs.readFile(this.stateFile, "utf8"));
    } catch {
      return;
    }
    if (!Array.isArray(state?.urls) || state.urls.length === 0) return;

    const existing = this.context.pages();
    const restored = [];
    for (const [index, rawUrl] of state.urls.slice(0, 12).entries()) {
      if (typeof rawUrl !== "string" || !/^https?:\\/\\//i.test(rawUrl)) continue;
      const page = existing[index] || await this.context.newPage();
      try {
        const safeUrl = await assertSafeHttpUrl(rawUrl);
        if (page.url() !== safeUrl.href) {
          await page.goto(safeUrl.href, { waitUntil: "domcontentloaded", timeout: 10000 });
        }
        restored.push(page);
      } catch (error) {
        this.recordError(error);
      }
    }
    if (restored.length > 0) {
      this.page = restored[state.activeIndex] || restored[0];
      await this.persistSessionState();
    }
  }

  attachPage(page) {
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        this.recordAction("Page navigated");
        void this.persistSessionState().catch(() => {});
      }
    });
  }

  async pause() {
    if (!this.context) throw new Error("Browser is not started.");
    this.paused = true;
    this.recordAction("Browser paused");
    return { paused: true };
  }

  async resume() {
    if (this.stopped || !this.context) {
      await this.start();
    } else {
      this.paused = false;
      this.recordAction("Browser resumed");
    }
    return { paused: false, ready: Boolean(this.context) };
  }

  async stop() {
    this.paused = false;
    this.stopped = true;
    await this.close();
    this.recordAction("Browser stopped");
    return { stopped: true };
  }

  async start() {
    this.stopped = false;
    this.paused = false;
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
        this.recordError(error);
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
        this.recordError(error);
        await socket.close({ code: 1008, reason: "Blocked by browser network policy" });
      }
    });

    this.page = this.context.pages()[0] || await this.context.newPage();
    this.attachPage(this.page);
    this.context.on("page", (page) => {
      this.page = page;
      this.recordAction("New tab opened");
      this.attachPage(page);
    });
    await this.restoreSessionState();
    this.startedAt = new Date().toISOString();
    this.recordAction("Browser ready");
    return this.status();
  }

  async currentPage() {
    if (!this.context) {
      if (!this.stopped) throw new Error("Browser is not started.");
      await this.start();
    }
    if (this.paused) throw new Error("Browser is paused. Call browser_resume before continuing.");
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
    this.recordAction("Navigated to " + new URL(page.url()).hostname);
    this.lastError = null;
    await this.persistSessionState();
    return { url: page.url(), title: await page.title(), status: response?.status() ?? null };
  }

  async snapshot(maxChars = 14000) {
    const page = await this.currentPage();
    const title = await page.title().catch(() => "");
    const text = await page.locator("body").innerText({ timeout: 10000 }).catch(() => "");
    this.recordAction("Page text captured");
    return { url: page.url(), title, text: text.slice(0, maxChars), truncated: text.length > maxChars };
  }

  async extractLinks(maxLinks = 80) {
    const page = await this.currentPage();
    const limit = Math.max(1, Math.min(Number(maxLinks) || 80, 200));
    const links = await page.locator("a[href]").evaluateAll((elements) => elements.map((element) => {
      const rawHref = element.getAttribute("href") || "";
      let url = "";
      try {
        url = new URL(rawHref, document.baseURI).href;
      } catch {
        return null;
      }
      if (!["http:", "https:"].includes(new URL(url).protocol)) return null;
      return {
        text: (element.innerText || element.textContent || "").trim().replace(/\s+/g, " ").slice(0, 240),
        url,
        title: (element.getAttribute("title") || "").slice(0, 160),
        ariaLabel: (element.getAttribute("aria-label") || "").slice(0, 160)
      };
    }));
    const unique = [];
    const seen = new Set();
    for (const link of links) {
      if (!link || seen.has(link.url)) continue;
      seen.add(link.url);
      unique.push(link);
      if (unique.length >= limit) break;
    }
    this.recordAction("Extracted page links");
    return { url: page.url(), count: unique.length, links: unique };
  }

  async inspect(selector) {
    const page = await this.currentPage();
    const locator = page.locator(selector).first();
    await locator.waitFor({ state: "attached" });
    const element = await locator.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const tag = el.tagName.toLowerCase();
      return {
        tag,
        text: (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 500),
        id: el.id || "",
        className: typeof el.className === "string" ? el.className.slice(0, 300) : "",
        role: el.getAttribute("role") || "",
        ariaLabel: el.getAttribute("aria-label") || "",
        placeholder: el.getAttribute("placeholder") || "",
        title: el.getAttribute("title") || "",
        type: el.getAttribute("type") || "",
        name: el.getAttribute("name") || "",
        href: el.getAttribute("href") || "",
        disabled: "disabled" in el ? Boolean(el.disabled) : false,
        checked: "checked" in el ? Boolean(el.checked) : null,
        visible: Boolean(rect.width && rect.height && getComputedStyle(el).visibility !== "hidden"),
        bounds: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        }
      };
    });
    this.recordAction("Inspected page element");
    return element;
  }

  async scroll(direction = "down", amount = 650) {
    const page = await this.currentPage();
    const distance = Math.max(0, Math.min(Number(amount) || 650, 2000));
    const vector = {
      down: [0, distance],
      up: [0, -distance],
      right: [distance, 0],
      left: [-distance, 0]
    }[String(direction).toLowerCase()];
    if (!vector) throw new Error("Direction must be up, down, left, or right.");
    const position = await page.evaluate(([x, y]) => {
      window.scrollBy({ left: x, top: y, behavior: "instant" });
      return {
        x: Math.round(window.scrollX),
        y: Math.round(window.scrollY),
        viewportHeight: window.innerHeight,
        documentHeight: document.documentElement.scrollHeight,
        viewportWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth
      };
    }, vector);
    this.recordAction("Scrolled page " + String(direction).toLowerCase());
    return position;
  }

  async waitForSelector(selector, state = "visible", timeout = 10000) {
    const page = await this.currentPage();
    const allowedStates = ["attached", "detached", "visible", "hidden"];
    if (!allowedStates.includes(state)) throw new Error("Unsupported selector wait state.");
    const boundedTimeout = Math.max(100, Math.min(Number(timeout) || 10000, 15000));
    await page.locator(selector).first().waitFor({ state, timeout: boundedTimeout });
    this.recordAction("Waited for selector state: " + state);
    return { selector, state, ready: true };
  }

  async hover(selector) {
    const page = await this.currentPage();
    await page.locator(selector).first().hover();
    this.recordAction("Hovered page element");
    return { hovered: true, selector };
  }

  async selectOption(selector, value) {
    const page = await this.currentPage();
    const selected = await page.locator(selector).first().selectOption(String(value));
    this.recordAction("Selected an option");
    return { selected: Array.isArray(selected) ? selected : [selected], selector };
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
    this.recordAction("Clicked selector: " + selector.slice(0, 100));
    return { clicked: true, element: meta };
  }

  async fill(selector, value) {
    const page = await this.currentPage();
    await page.locator(selector).first().fill(String(value));
    this.recordAction("Filled a form field");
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
    this.recordAction("Pressed a keyboard key");
    return { pressed: key };
  }

  async typeText(text) {
    const page = await this.currentPage();
    await page.keyboard.type(String(text));
    this.recordAction("Typed text into the focused page");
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
    this.recordAction("Human dashboard clicked the page");
    return { clicked: true, x: px, y: py };
  }

  async back() {
    const page = await this.currentPage();
    await page.goBack({ waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => null);
    this.recordAction("Navigated back");
    await this.persistSessionState();
    return { url: page.url(), title: await page.title().catch(() => "") };
  }

  async refresh() {
    const page = await this.currentPage();
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
    this.recordAction("Page refreshed");
    await this.persistSessionState();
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

  async screenshotJpeg() {
    const page = await this.currentPage();
    return page.screenshot({ type: "jpeg", quality: 72, fullPage: false, animations: "disabled" });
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
    this.recordAction("Prepared an upload file");
    return { filename: name, bytes: bytes.length };
  }

  async uploadFile(selector, filename) {
    const name = safeFileName(filename);
    const target = path.join(this.uploadDir, name);
    await fs.access(target);
    const page = await this.currentPage();
    await page.locator(selector).first().setInputFiles(target);
    this.recordAction("Attached a prepared file");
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
    this.recordAction("Downloaded " + filename);
    return { filename, path: target, url: download.url() };
  }

  async downloadUrl(rawUrl) {
    const url = await assertSafeHttpUrl(rawUrl);
    const page = await this.currentPage();
    const downloadPromise = page.waitForEvent("download", { timeout: 30000 });
    const navigationPromise = page.goto(url.href, {
      waitUntil: "commit",
      timeout: 30000
    }).catch(() => null);
    const [download] = await Promise.all([downloadPromise, navigationPromise]);
    const filename = safeFileName(download.suggestedFilename());
    const target = path.join(this.downloadDir, filename);
    await download.saveAs(target);
    this.recordAction("Downloaded " + filename);
    return { filename, path: target, url: download.url() };
  }

  async wait(milliseconds) {
    const ms = Math.max(0, Math.min(Number(milliseconds) || 0, 10000));
    await (await this.currentPage()).waitForTimeout(ms);
    this.recordAction("Waited " + ms + " ms");
    return { waitedMs: ms };
  }

  async status() {
    const page = this.context && this.page && !this.page.isClosed() ? this.page : null;
    return {
      ready: Boolean(this.context && page && !this.paused),
      connected: Boolean(this.context),
      paused: this.paused,
      stopped: this.stopped,
      url: page?.url() || null,
      title: page ? await page.title().catch(() => "") : "",
      tabs: this.context?.pages().length || 0,
      lastAction: this.lastAction,
      lastError: this.lastError,
      recentEvents: this.events.slice(0, 10),
      liveView: {
        available: Boolean(this.context),
        dashboardPort: Number(process.env.DASHBOARD_PORT || 8788),
        path: "/dashboard"
      },
      startedAt: this.startedAt,
      headless: process.env.HEADLESS !== "false"
    };
  }

  async close() {
    if (this.context) {
      await this.persistSessionState().catch((error) => this.recordError(error));
      await this.context.close();
    }
    this.context = null;
    this.page = null;
  }
}
