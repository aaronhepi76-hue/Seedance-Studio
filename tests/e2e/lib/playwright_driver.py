#!/usr/bin/env python3
"""Persistent NDJSON-over-stdio Playwright 1.65.2 Chromium driver for Seedance E2E tests."""

import json
import os
import sys
import traceback
from playwright.sync_api import sync_playwright

os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", "/opt/ms-playwright")


class Driver:
    def __init__(self):
        self.pw = None
        self.browser = None
        self.context = None
        self.page = None
        self.console_errors = []
        self.console_warnings = []
        self.page_errors = []
        self.failed_requests = []
        self.dialogs = []

    def ensure_browser(self):
        if self.browser is None:
            self.pw = sync_playwright().start()
            self.browser = self.pw.chromium.launch(headless=True)

    def close_context(self):
        if self.context is not None:
            try:
                self.context.close()
            except Exception:
                pass
        self.context = None
        self.page = None

    def shutdown(self):
        self.close_context()
        if self.browser is not None:
            try:
                self.browser.close()
            except Exception:
                pass
            self.browser = None
        if self.pw is not None:
            try:
                self.pw.stop()
            except Exception:
                pass
            self.pw = None

    def open_context(self, params):
        self.ensure_browser()
        self.close_context()
        self.console_errors = []
        self.console_warnings = []
        self.page_errors = []
        self.failed_requests = []
        self.dialogs = []

        viewport = params.get("viewport") or {"width": 1440, "height": 900}
        ctx_kwargs = {
            "viewport": viewport,
            "has_touch": bool(params.get("hasTouch", False)),
            "is_mobile": bool(params.get("isMobile", False)),
        }
        if "deviceScaleFactor" in params and params["deviceScaleFactor"] is not None:
            ctx_kwargs["device_scale_factor"] = params["deviceScaleFactor"]
        if params.get("userAgent"):
            ctx_kwargs["user_agent"] = params["userAgent"]
        if params.get("baseUrl"):
            ctx_kwargs["base_url"] = params["baseUrl"]

        self.context = self.browser.new_context(**ctx_kwargs)
        if params.get("initScript"):
            self.context.add_init_script(params["initScript"])

        self.page = self.context.new_page()

        def on_console(msg):
            if msg.type == "error":
                self.console_errors.append(msg.text)
            elif msg.type == "warning":
                self.console_warnings.append(msg.text)

        def on_pageerror(err):
            self.page_errors.append(str(err))

        def on_requestfailed(req):
            self.failed_requests.append(
                {"url": req.url, "method": req.method, "failure": req.failure}
            )

        def on_dialog(dialog):
            self.dialogs.append({"type": dialog.type, "message": dialog.message})
            try:
                dialog.dismiss()
            except Exception:
                pass

        self.page.on("console", on_console)
        self.page.on("pageerror", on_pageerror)
        self.page.on("requestfailed", on_requestfailed)
        self.page.on("dialog", on_dialog)
        return {"ok": True, "viewport": viewport}

    def require_page(self):
        if self.page is None:
            raise RuntimeError("No active browser context. Call open_context first.")
        return self.page

    def handle(self, cmd, params):
        if cmd == "open_context":
            return self.open_context(params)
        if cmd == "close_context":
            self.close_context()
            return {"closed": True}
        if cmd == "shutdown":
            self.shutdown()
            return {"shutdown": True}

        page = self.require_page()
        timeout = int(params.get("timeoutMs", 15000))

        if cmd == "goto":
            resp = page.goto(
                params["url"],
                wait_until=params.get("waitUntil", "networkidle"),
                timeout=timeout,
            )
            return {
                "url": page.url,
                "status": resp.status if resp else None,
                "title": page.title(),
            }

        if cmd == "click":
            page.locator(params["selector"]).first.click(timeout=timeout)
            return {"clicked": params["selector"]}

        if cmd == "tap":
            page.locator(params["selector"]).first.tap(timeout=timeout)
            return {"tapped": params["selector"]}

        if cmd == "fill":
            page.locator(params["selector"]).first.fill(params.get("value", ""), timeout=timeout)
            return {"filled": params["selector"]}

        if cmd == "press":
            if params.get("selector"):
                page.locator(params["selector"]).first.press(params["key"], timeout=timeout)
            else:
                page.keyboard.press(params["key"])
            return {"pressed": params["key"]}

        if cmd == "select_option":
            val = page.locator(params["selector"]).first.select_option(params["value"], timeout=timeout)
            return {"selected": val}

        if cmd == "wait_for_selector":
            state = params.get("state", "visible")
            if state == "visible":
                page.locator(params["selector"]).locator("visible=true").first.wait_for(
                    state="visible", timeout=timeout
                )
            else:
                page.wait_for_selector(
                    params["selector"],
                    state=state,
                    timeout=timeout,
                )
            return {"found": params["selector"]}

        if cmd == "wait_for_text":
            text = params["text"]
            page.wait_for_function(
                "(needle) => (document.body?.innerText || '').toLowerCase().includes(needle.toLowerCase())",
                arg=text,
                timeout=timeout,
            )
            return {"foundText": text}

        if cmd == "wait_for_function":
            page.wait_for_function(params["expr"], arg=params.get("arg"), timeout=timeout)
            return {"ok": True}

        if cmd == "evaluate":
            if "arg" in params:
                res = page.evaluate(params["expr"], params["arg"])
            else:
                res = page.evaluate(params["expr"])
            return {"value": res}

        if cmd == "check_layout":
            nav_selector = params.get("navSelector")
            expected_vw = (page.viewport_size or {}).get("width")
            js = """({ navSelector, expectedVw }) => {
                const de = document.documentElement;
                const innerWidth = window.innerWidth;
                const innerHeight = window.innerHeight;
                const scrollWidth = Math.max(de.scrollWidth, document.body ? document.body.scrollWidth : 0);
                const clientWidth = de.clientWidth;
                const limitWidth = expectedVw ? Math.min(innerWidth, clientWidth, expectedVw) : Math.min(innerWidth, clientWidth);
                const hasHorizontalOverflow = scrollWidth > limitWidth + 1;

                const isVisible = (el) => {
                    const style = window.getComputedStyle(el);
                    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                };

                const interactiveSel = 'button, a, [role="tab"], [role="button"], input, select';
                const interactive = [];
                const undersized = [];
                for (const el of document.querySelectorAll(interactiveSel)) {
                    if (!isVisible(el)) continue;
                    const r = el.getBoundingClientRect();
                    const item = {
                        tag: el.tagName.toLowerCase(),
                        role: el.getAttribute('role') || '',
                        text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 60),
                        x: Math.round(r.x),
                        y: Math.round(r.y),
                        width: Math.round(r.width * 10) / 10,
                        height: Math.round(r.height * 10) / 10
                    };
                    interactive.push(item);
                    if (r.width < 44 || r.height < 44) {
                        undersized.push(item);
                    }
                }

                let navTargets = [];
                let navBox = null;
                let navEl = null;
                if (navSelector) {
                    const visible = [...document.querySelectorAll(navSelector)].filter(isVisible);
                    navEl = visible[0] || null;
                } else {
                    const prioritySelectors = [
                        'nav[aria-label*="mobile" i]',
                        'nav[data-mobile]',
                        'nav',
                        '[role="tablist"]'
                    ];
                    for (const sel of prioritySelectors) {
                        const visible = [...document.querySelectorAll(sel)].filter(isVisible);
                        if (visible.length > 0) {
                            if (innerWidth < 768 && visible.length > 1) {
                                visible.sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y);
                            }
                            navEl = visible[0];
                            break;
                        }
                    }
                }
                if (navEl && isVisible(navEl)) {
                    const nr = navEl.getBoundingClientRect();
                    navBox = { x: nr.x, y: nr.y, width: nr.width, height: nr.height };
                    for (const el of navEl.querySelectorAll('button, a, [role="tab"], [role="button"]')) {
                        if (!isVisible(el)) continue;
                        const r = el.getBoundingClientRect();
                        navTargets.push({
                            text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 60),
                            width: Math.round(r.width * 10) / 10,
                            height: Math.round(r.height * 10) / 10,
                            x: Math.round(r.x),
                            y: Math.round(r.y)
                        });
                    }
                }

                return {
                    innerWidth,
                    innerHeight,
                    scrollWidth,
                    clientWidth,
                    hasHorizontalOverflow,
                    maxTouchPoints: navigator.maxTouchPoints || 0,
                    landmarks: {
                        main: document.querySelectorAll('main').length,
                        nav: document.querySelectorAll('nav').length,
                        tablist: document.querySelectorAll('[role="tablist"]').length,
                        ariaLabeled: document.querySelectorAll('[aria-label]').length
                    },
                    navBox,
                    navTargets,
                    interactiveCount: interactive.length,
                    undersizedTargets: undersized
                };
            }"""
            return page.evaluate(js, {"navSelector": nav_selector, "expectedVw": expected_vw})

        if cmd == "get_diagnostics":
            diag = {
                "consoleErrors": list(self.console_errors),
                "consoleWarnings": list(self.console_warnings),
                "pageErrors": list(self.page_errors),
                "failedRequests": list(self.failed_requests),
                "dialogs": list(self.dialogs),
            }
            if params.get("clear"):
                self.console_errors.clear()
                self.console_warnings.clear()
                self.page_errors.clear()
                self.failed_requests.clear()
                self.dialogs.clear()
            return diag

        if cmd == "request_get":
            resp = self.context.request.get(params["url"], timeout=timeout)
            return {
                "status": resp.status,
                "headers": dict(resp.headers),
                "text": resp.text(),
            }

        if cmd == "screenshot":
            out_path = params["path"]
            page.screenshot(path=out_path, full_page=bool(params.get("fullPage", False)))
            return {"path": out_path}

        raise ValueError(f"Unknown command: {cmd}")


def main():
    driver = Driver()
    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            req_id = None
            try:
                req = json.loads(line)
                req_id = req.get("id")
                cmd = req.get("cmd")
                params = req.get("params") or {}
                result = driver.handle(cmd, params)
                sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": result}) + "\n")
                sys.stdout.flush()
                if cmd == "shutdown":
                    break
            except Exception as exc:
                sys.stdout.write(
                    json.dumps(
                        {
                            "id": req_id,
                            "ok": False,
                            "error": f"{type(exc).__name__}: {exc}",
                            "traceback": traceback.format_exc(limit=5),
                        }
                    )
                    + "\n"
                )
                sys.stdout.flush()
    finally:
        driver.shutdown()


if __name__ == "__main__":
    main()
