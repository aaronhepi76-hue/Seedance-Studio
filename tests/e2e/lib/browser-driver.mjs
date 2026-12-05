import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DRIVER_SCRIPT = path.join(__dirname, 'playwright_driver.py');

const activeDrivers = new Set();
let driverExitHook = false;

function installDriverCleanup() {
  if (driverExitHook) return;
  driverExitHook = true;
  process.once('exit', () => {
    for (const d of activeDrivers) {
      try {
        if (d.child && !d.child.killed) d.child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    activeDrivers.clear();
  });
}

export const DESKTOP_VIEWPORT = Object.freeze({
  viewport: { width: 1440, height: 900 },
  hasTouch: false,
  isMobile: false,
});

export const MOBILE_VIEWPORT = Object.freeze({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 3,
  userAgent:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36',
});

export class BrowserDriver {
  constructor(opts = {}) {
    installDriverCleanup();
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrLines = [];
  }

  start() {
    if (this.child) return;
    this.child = spawn('python3', ['-u', DRIVER_SCRIPT], {
      env: {
        ...process.env,
        PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/ms-playwright',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    activeDrivers.add(this);

    const child = this.child;
    child.stdin?.on('error', () => {});

    child.stderr?.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (line) {
          this.stderrLines.push(line);
          if (this.stderrLines.length > 80) this.stderrLines.shift();
        }
      }
    });

    this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(`Playwright driver error: ${msg.error}${msg.traceback ? `\n${msg.traceback}` : ''}`));
      }
    });

    const failPending = (err) => {
      activeDrivers.delete(this);
      if (this.child === child) this.child = null;
      try {
        this.rl?.close();
      } catch {
        // ignore
      }
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
    };

    child.on('error', (err) => {
      failPending(
        new Error(
          `Playwright worker spawn/process error (${err?.message || err}). Stderr:\n${this.stderrLines.slice(-20).join('\n')}`
        )
      );
    });

    child.on('exit', (code, signal) => {
      failPending(
        new Error(
          `Playwright worker exited unexpectedly (code=${code}, signal=${signal}). Stderr:\n${this.stderrLines.slice(-20).join('\n')}`
        )
      );
    });
  }

  send(cmd, params = {}, timeoutMs) {
    this.start();
    const id = this.nextId++;
    const limit = timeoutMs ?? this.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Playwright command "${cmd}" timed out after ${limit}ms. Stderr:\n${this.stderrLines.slice(-15).join('\n')}`
          )
        );
      }, limit);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ id, cmd, params })}\n`);
    });
  }

  openDesktop(opts = {}) {
    return this.send('open_context', { ...DESKTOP_VIEWPORT, ...opts });
  }

  openMobile(opts = {}) {
    return this.send('open_context', { ...MOBILE_VIEWPORT, ...opts });
  }

  openContext(opts = {}) {
    return this.send('open_context', opts);
  }

  goto(url, opts = {}) {
    return this.send('goto', { url, ...opts });
  }

  click(selector, opts = {}) {
    return this.send('click', { selector, ...opts });
  }

  tap(selector, opts = {}) {
    return this.send('tap', { selector, ...opts });
  }

  fill(selector, value, opts = {}) {
    return this.send('fill', { selector, value, ...opts });
  }

  press(key, selector, opts = {}) {
    return this.send('press', { key, selector, ...opts });
  }

  selectOption(selector, value, opts = {}) {
    return this.send('select_option', { selector, value, ...opts });
  }

  waitForSelector(selector, opts = {}) {
    return this.send('wait_for_selector', { selector, ...opts });
  }

  waitForText(text, opts = {}) {
    return this.send('wait_for_text', { text, ...opts });
  }

  waitForFunction(expr, arg, opts = {}) {
    const exprStr = typeof expr === 'function' ? expr.toString() : String(expr);
    const params = arg === undefined ? { expr: exprStr, ...opts } : { expr: exprStr, arg, ...opts };
    return this.send('wait_for_function', params);
  }

  async evaluate(expr, arg) {
    const exprStr = typeof expr === 'function' ? expr.toString() : String(expr);
    const params = arg === undefined ? { expr: exprStr } : { expr: exprStr, arg };
    const res = await this.send('evaluate', params);
    return res.value;
  }

  checkLayout(opts = {}) {
    return this.send('check_layout', opts);
  }

  getDiagnostics(opts = {}) {
    return this.send('get_diagnostics', opts);
  }

  requestGet(url, opts = {}) {
    return this.send('request_get', { url, ...opts });
  }

  screenshot(outPath, opts = {}) {
    return this.send('screenshot', { path: outPath, ...opts });
  }

  closeContext() {
    if (!this.child) return Promise.resolve({ closed: true });
    return this.send('close_context', {});
  }

  async shutdown() {
    if (!this.child) return;
    const child = this.child;
    const exitPromise =
      child.exitCode === null && child.signalCode === null
        ? new Promise((resolve) => {
            child.once('exit', () => resolve());
          })
        : Promise.resolve();

    try {
      await this.send('shutdown', {}, 5000);
    } catch {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      } catch {
        // ignore
      }
    } finally {
      activeDrivers.delete(this);
      try {
        this.rl?.close();
      } catch {
        // ignore
      }
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      if (this.child === child) this.child = null;
    }

    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          } catch {
            // ignore
          }
          const t2 = setTimeout(resolve, 300);
          exitPromise.then(() => {
            clearTimeout(t2);
            resolve();
          });
        }, 1500);
        exitPromise.then(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }
}
