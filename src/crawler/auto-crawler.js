const { chromium } = require('playwright');
const { NetworkInterceptor } = require('./interceptor');

const DEFAULT_CONFIG = {
  depth: 2,
  durationMs: 3 * 60 * 1000,
  pageTimeoutMs: 30_000,
  minPageTimeMs: 20_000,
  headless: false,
  cookie: null,
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  waitAfterInteractionMs: 2500,
  waitAfterNetworkIdleMs: 1500,
  maxClicksPerSelector: 12,
  interactionRounds: 3,
};

class AutoCrawler {
  constructor(targetUrl, options = {}) {
    this.targetUrl = targetUrl;
    this.config = { ...DEFAULT_CONFIG, ...options };
    this.interceptor = new NetworkInterceptor();
    this.visitedUrls = new Set();
    this.siteTitle = '';
    this._browser = null;
    this._context = null;
    this._startTime = 0;
    this._onProgress = null;
  }

  onProgress(fn) {
    this._onProgress = fn;
  }

  _emit(msg) {
    if (this._onProgress) this._onProgress(msg);
  }

  _isTimeUp() {
    return Date.now() - this._startTime >= this.config.durationMs;
  }

  _isSameOrigin(url) {
    try {
      const base = new URL(this.targetUrl);
      const target = new URL(url);
      return base.origin === target.origin;
    } catch {
      return false;
    }
  }

  _normalizeUrl(url) {
    try {
      const u = new URL(url);
      u.hash = '';
      return u.href;
    } catch {
      return null;
    }
  }

  async launch() {
    this._startTime = Date.now();

    const launchOptions = {
      headless: this.config.userDataDir ? false : this.config.headless,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--disable-dev-shm-usage',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-web-security',
        '--disable-features=IsolateOrigins,site-per-process',
        '--disable-infobars',
        '--window-size=1920,1080',
        '--disable-notifications',
        '--disable-popup-blocking',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
      ],
    };

    if (this.config.userDataDir) {
      launchOptions.channel = 'chrome';
      launchOptions.userDataDir = this.config.userDataDir;
    }

    this._browser = await chromium.launch(launchOptions);

    const contextOptions = {
      viewport: { width: 1920, height: 1080 },
      userAgent: this.config.userAgent,
      locale: 'en-US',
      timezoneId: 'America/New_York',
      extraHTTPHeaders: {
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Upgrade-Insecure-Requests': '1',
      },
    };

    this._context = await this._browser.newContext(contextOptions);

    if (this.config.cookie) {
      const cookies = this._parseCookieString(this.config.cookie, this.targetUrl);
      if (cookies.length) {
        await this._context.addCookies(cookies);
      }
    }

    await this._context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
      window.chrome = { runtime: {} };
    });
  }

  _parseCookieString(cookieStr, targetUrl) {
    try {
      const domain = new URL(targetUrl).hostname;
      return cookieStr.split(';').map((part) => {
        const [name, ...rest] = part.trim().split('=');
        return {
          name: name.trim(),
          value: rest.join('=').trim(),
          domain,
          path: '/',
        };
      }).filter((c) => c.name);
    } catch {
      return [];
    }
  }

  async crawl() {
    const queue = [{ url: this.targetUrl, depth: 0 }];

    while (queue.length > 0 && !this._isTimeUp()) {
      const { url, depth } = queue.shift();
      const normalized = this._normalizeUrl(url);
      if (!normalized || this.visitedUrls.has(normalized)) continue;
      if (depth > 0 && !this._isSameOrigin(normalized)) continue;

      this.visitedUrls.add(normalized);
      this._emit(`[${this.visitedUrls.size}] Crawling (depth=${depth}): ${normalized}`);

      const discoveredLinks = await this._crawlPage(normalized);

      if (depth < this.config.depth) {
        for (const link of discoveredLinks) {
          const norm = this._normalizeUrl(link);
          if (norm && !this.visitedUrls.has(norm) && this._isSameOrigin(norm)) {
            queue.push({ url: norm, depth: depth + 1 });
          }
        }
      }
    }

    return this.interceptor.getResults();
  }

  async _crawlPage(url) {
    const page = await this._context.newPage();
    const discoveredLinks = new Set();
    const pageStart = Date.now();

    try {
      await this.interceptor.attach(page);

      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: this.config.pageTimeoutMs,
      }).catch(() => {});

      await page.waitForTimeout(2000);

      if (!this.siteTitle) {
        try {
          this.siteTitle = await page.title();
        } catch {}
      }

      try {
        await page.waitForLoadState('networkidle', { timeout: 12_000 });
      } catch {}
      await page.waitForTimeout(this.config.waitAfterNetworkIdleMs || 1500);

      const links = await this._extractLinks(page);
      links.forEach((l) => discoveredLinks.add(l));

      const rounds = this.config.interactionRounds ?? 3;
      for (let r = 0; r < rounds && !this._isTimeUp(); r++) {
        this._emit(`  Interaction round ${r + 1}/${rounds} on ${url}`);
        await this._autoInteract(page);
        try {
          await page.waitForLoadState('networkidle', { timeout: 8000 });
        } catch {}
        await page.waitForTimeout(this.config.waitAfterInteractionMs || 2500);
        const moreLinks = await this._extractLinks(page);
        moreLinks.forEach((l) => discoveredLinks.add(l));
      }

      const minPageTime = this.config.minPageTimeMs || 0;
      const elapsed = Date.now() - pageStart;
      if (minPageTime > 0 && elapsed < minPageTime) {
        await page.waitForTimeout(minPageTime - elapsed);
      }
    } catch (err) {
      this._emit(`  Error on ${url}: ${err.message}`);
    } finally {
      await this.interceptor.detach();
      await page.close().catch(() => {});
    }

    return [...discoveredLinks];
  }

  async _extractLinks(page) {
    try {
      return await page.evaluate(() => {
        return Array.from(document.querySelectorAll('a[href]'))
          .map((a) => {
            try {
              return new URL(a.href, document.baseURI).href;
            } catch {
              return null;
            }
          })
          .filter(Boolean);
      });
    } catch {
      return [];
    }
  }

  async _autoInteract(page) {
    if (this._isTimeUp()) return;

    await this._scrollToBottom(page);
    await this._clickInteractiveElements(page);
    await this._triggerDropdownsAndSelects(page);
    await this._triggerSearchInputs(page);
    await this._hoverElements(page);
    await this._scrollToBottom(page);
  }

  async _scrollToBottom(page) {
    try {
      await page.evaluate(async () => {
        const delay = (ms) => new Promise((r) => setTimeout(r, ms));
        const maxScrolls = 12;
        let last = -1;
        for (let i = 0; i < maxScrolls; i++) {
          window.scrollBy(0, window.innerHeight);
          await delay(400);
          if (document.documentElement.scrollTop === last) break;
          last = document.documentElement.scrollTop;
        }
      });
      await page.waitForTimeout(1200);
    } catch {}
  }

  async _clickInteractiveElements(page) {
    const maxPerSelector = this.config.maxClicksPerSelector ?? 12;
    const selectors = [
      'button:not([disabled])',
      '[role="button"]',
      '[role="tab"]',
      '[aria-haspopup="true"]',
      '[data-testid]',
      '[data-cy]',
      'details > summary',
      '[data-toggle]',
      '[class*="dropdown"]',
      '[class*="Dropdown"]',
      '[class*="menu"]',
      '[class*="Menu"]',
      '[class*="tab"]',
      '[class*="Tab"]',
      '.accordion-header',
      'nav a',
      'a[href*="#"]',
      '[class*="connect"]',
      '[class*="Connect"]',
      '[class*="select"]',
      '[class*="Select"]',
      '[class*="swap"]',
      '[class*="Swap"]',
      '[class*="token"]',
      '[class*="Token"]',
      '[class*="chain"]',
      '[class*="Chain"]',
      '[class*="expand"]',
      '[class*="Expand"]',
      '[class*="more"]',
      '[class*="More"]',
      '[class*="trigger"]',
      '[role="menuitem"]',
      '[role="option"]',
    ];

    for (const selector of selectors) {
      if (this._isTimeUp()) break;
      try {
        const elements = await page.$$(selector);
        const clickable = elements.slice(0, maxPerSelector);
        for (const el of clickable) {
          if (this._isTimeUp()) break;
          try {
            const isVisible = await el.isVisible();
            if (!isVisible) continue;
            await el.scrollIntoViewIfNeeded().catch(() => {});
            await page.waitForTimeout(200);
            await el.click({ timeout: 4000, force: true }).catch(() => {});
            await page.waitForTimeout(600);
          } catch {}
        }
      } catch {}
    }
  }

  async _triggerDropdownsAndSelects(page) {
    if (this._isTimeUp()) return;
    try {
      const selects = await page.$$('select');
      for (const el of selects.slice(0, 5)) {
        if (this._isTimeUp()) break;
        try {
          if (!(await el.isVisible())) continue;
          const options = await el.$$('option');
          if (options.length > 1) {
            await el.selectOption({ index: 1 }).catch(() => {});
            await page.waitForTimeout(1200);
          }
        } catch {}
      }
      const dropdownTriggers = await page.$$('[aria-haspopup="true"], [aria-expanded], [role="listbox"]');
      for (const el of dropdownTriggers.slice(0, 8)) {
        if (this._isTimeUp()) break;
        try {
          if (!(await el.isVisible())) continue;
          await el.click({ timeout: 2000 }).catch(() => {});
          await page.waitForTimeout(1000);
          const option = await page.$('[role="option"]');
          if (option) {
            await option.click().catch(() => {});
            await page.waitForTimeout(800);
          }
        } catch {}
      }
    } catch {}
  }

  async _triggerSearchInputs(page) {
    if (this._isTimeUp()) return;
    try {
      const inputs = await page.$$('input[type="text"]:not([readonly]), input[type="search"], input[placeholder*="earch" i], input[placeholder*="elect" i], input[placeholder*="oken" i], input[placeholder*="Search" i]');
      for (const input of inputs.slice(0, 6)) {
        if (this._isTimeUp()) break;
        try {
          if (!(await input.isVisible())) continue;
          await input.click({ timeout: 2000 }).catch(() => {});
          await page.waitForTimeout(300);
          await input.fill('a', { timeout: 2000 }).catch(() => {});
          await page.waitForTimeout(1500);
          await input.press('Backspace').catch(() => {});
          await page.waitForTimeout(800);
        } catch {}
      }
    } catch {}
  }

  async _hoverElements(page) {
    const selectors = [
      '[data-tooltip]',
      '[title]',
      '[class*="dropdown"]',
      '[class*="menu"]',
      '[class*="tooltip"]',
      '[aria-describedby]',
      '[class*="hover"]',
    ];
    const maxPerSelector = 8;
    for (const selector of selectors) {
      if (this._isTimeUp()) break;
      try {
        const elements = await page.$$(selector);
        for (const el of elements.slice(0, maxPerSelector)) {
          if (this._isTimeUp()) break;
          try {
            const isVisible = await el.isVisible();
            if (!isVisible) continue;
            await el.hover({ timeout: 2500 }).catch(() => {});
            await page.waitForTimeout(700);
          } catch {}
        }
      } catch {}
    }
  }

  async close() {
    if (this._browser) {
      await this._browser.close().catch(() => {});
      this._browser = null;
    }
  }

  getSiteTitle() {
    return this.siteTitle;
  }

  getVisitedPages() {
    return [...this.visitedUrls];
  }
}

module.exports = { AutoCrawler };
