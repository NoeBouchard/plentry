// Browser checks for the core loop. Not part of `npm test`.
//
// Needs Google Chrome and, for the signed-in checks, these environment
// variables (never commit the values):
//   PLENTRY_SMOKE_EMAIL, PLENTRY_SMOKE_PASSWORD
//   PLENTRY_ADMIN_EMAIL, PLENTRY_ADMIN_PASSWORD, PLENTRY_ADMIN_TOTP_SECRET
//
// The admin account must be the viewer role (I-A16). The suite refuses
// pay, Stripe, checkout, and writes to orders, meals, prices, and messages.
// Order lists are wiped in the page before any assertion can fail, and this
// file never screenshots or logs customer data.

import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { test, before, after } from "node:test";
import { chromium } from "playwright";

const ROOT = new URL("..", import.meta.url).pathname;
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

let server;
let base;
let browser;
const runs = [];
let logWritten = false;

function safeNote(err) {
  let msg = String(err && err.message || err || "failed").split("\n")[0].replace(/\s+/g, " ").trim();
  if (msg.startsWith("Missing PLENTRY_")) return msg.split(".")[0].slice(0, 80);
  msg = msg.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted]");
  msg = msg.replace(/\b\d{6}\b/g, "[code]");
  msg = msg.replace(/Bearer\s+\S+/gi, "[redacted]");
  msg = msg.replace(/\|/g, "/");
  if (msg.includes("@")) return "failed";
  return (msg || "failed").slice(0, 160);
}

function stampGmt() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function writeRunLog() {
  if (logWritten || !runs.length) return;
  logWritten = true;
  try {
    const file = join(ROOT, "doc", "E2E.md");
    const mark = "<!-- e2e-log:append-above -->";
    const text = readFileSync(file, "utf8");
    if (!text.includes(mark)) return;
    let sha = "unknown";
    try { sha = execSync("git rev-parse --short HEAD", { cwd: ROOT, encoding: "utf8" }).trim(); } catch (e) {}
    const when = stampGmt();
    const lines = runs.map((r) => `| ${when} | ${sha} | ${r.name.replace(/\|/g, "/")} | ${r.result} | ${r.ms} | ${r.note} |`).join("\n");
    writeFileSync(file, text.replace(mark, `${lines}\n${mark}`));
  } catch (e) {}
}

function track(name, options, fn) {
  test(name, options, async () => {
    const start = Date.now();
    try {
      await fn();
      runs.push({ name, result: "pass", ms: Date.now() - start, note: "" });
    } catch (err) {
      const note = safeNote(err);
      runs.push({ name, result: note.startsWith("Missing PLENTRY_") ? "blocked" : "fail", ms: Date.now() - start, note });
      throw err;
    }
  });
}

process.on("exit", writeRunLog);

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(input) {
  const s = String(input || "").replace(/[\s=]/g, "").toUpperCase();
  let bits = "";
  for (const c of s) {
    const v = B32.indexOf(c);
    if (v < 0) throw new Error("PLENTRY_ADMIN_TOTP_SECRET is not base32");
    bits += v.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function totp(secret, at = Date.now()) {
  const counter = Math.floor(at / 1000 / 30);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", decodeBase32(secret)).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000;
  return String(code).padStart(6, "0");
}

async function freshCode(secret) {
  const left = 30 - (Math.floor(Date.now() / 1000) % 30);
  if (left < 5) await new Promise((r) => setTimeout(r, (left + 1) * 1000));
  return totp(secret);
}

function need(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}. Set the Cloud Agent secret and start a new agent.`);
  return v;
}

function startServer() {
  return new Promise((resolve) => {
    const http = createServer(async (req, res) => {
      try {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        let rel = decodeURIComponent(url.pathname);
        if (rel.endsWith("/")) rel += "index.html";
        const file = normalize(join(ROOT, rel));
        if (file !== ROOT && !file.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep)) {
          res.writeHead(403).end();
          return;
        }
        const body = await readFile(file);
        res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream" });
        res.end(body);
      } catch {
        res.writeHead(404).end();
      }
    });
    http.listen(0, "127.0.0.1", () => {
      const { port } = http.address();
      resolve({ http, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function openPage() {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    serviceWorkers: "block",
  });
  await context.addInitScript(() => {
    const scrub = () => {
      for (const id of ["admin-list", "inbox-list", "orders-list", "pr-orders"]) {
        const el = document.getElementById(id);
        if (!el) continue;
        const t = (el.innerText || "").trim();
        if (!t || t === "Loading…" || t === "redacted") continue;
        if (id === "admin-list") {
          el.dataset.e2eCharge = String(el.querySelectorAll('[id^="cap-btn-"]').length);
          el.dataset.e2eStatusOn = String([...el.querySelectorAll(".status-seg")].filter((b) => !b.disabled).length);
          el.dataset.e2eError = t.startsWith("Could not load") ? "load failed" : "";
          try { delete window.__adminOrders; } catch (e) {}
        }
        el.textContent = "redacted";
      }
      const hello = document.getElementById("pr-hello");
      if (hello && hello.textContent.indexOf("Hey ") === 0) hello.textContent = "Profile";
      const mail = document.getElementById("pr-email");
      if (mail && mail.textContent.indexOf("@") >= 0) mail.textContent = "";
      const pill = document.getElementById("hdr-pill");
      if (pill && pill.textContent && pill.textContent !== "Log in" && pill.textContent !== "Account") {
        pill.dataset.e2eWasSignedIn = "1";
        pill.textContent = "Account";
      }
      document.querySelectorAll("#scr-profile input").forEach((i) => {
        if (i.value) i.value = "";
      });
    };
    new MutationObserver(scrub).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
    // Block writes in the page. A Playwright route proxy stalled the orders read.
    window.__e2eNet = { orders: "" };
    const orig = window.fetch;
    window.fetch = function (input, init) {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      const method = ((init && init.method) || (typeof input === "object" && input && input.method) || "GET").toUpperCase();
      if (/\/rest\/v1\/orders\b/.test(url)) window.__e2eNet.orders = method;
      if (/\/functions\/v1\/(pay|checkout|order-email)\b/.test(url) || /stripe\.com/.test(url)) {
        return Promise.reject(new TypeError("blocked"));
      }
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        if (/\/rest\/v1\/(orders|meals|ingredient_prices|order_messages)\b/.test(url)) return Promise.reject(new TypeError("blocked"));
        if (/\/rpc\/(confirm_order_received|admin_mark_received)\b/.test(url)) return Promise.reject(new TypeError("blocked"));
      }
      return orig.apply(this, arguments);
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(40000);
  return { context, page };
}

async function until(page, label, predicate, timeout = 40000) {
  try {
    await page.waitForFunction(predicate, null, { timeout });
  } catch (e) {
    const msg = String(e && e.message || "");
    if (msg.includes("login rejected")) throw new Error("login rejected");
    if (msg.includes("authenticator code rejected")) throw new Error("authenticator code rejected");
    if (msg.includes("customer login asked for a 2-step code")) throw new Error("customer login asked for a 2-step code");
    throw new Error(label);
  }
}

async function login(page, email, password) {
  await page.goto(base);
  await until(page, "app did not boot", () => typeof openLogin === "function" && !!document.getElementById("hdr-pill"));
  await page.evaluate(() => document.getElementById("hdr-pill").click());
  await until(page, "login sheet did not open", () => !!document.getElementById("su-email"));
  // submitAuth reads the fields before its first await, so clearing in this
  // same call leaves them out of a later failure snapshot.
  await page.evaluate(({ email, password }) => {
    const mail = document.getElementById("su-email");
    const pass = document.getElementById("su-pass");
    mail.value = email;
    pass.value = password;
    document.getElementById("auth-btn").click();
    mail.value = "";
    pass.value = "";
  }, { email, password });
}

async function planWeek(page) {
  const onLanding = await page.evaluate(() => !!document.getElementById("scr-landing")?.classList.contains("active"));
  if (onLanding) await page.locator("#landing-cta").click();
  await page.locator(".store-tile", { hasText: "Tesco" }).click();
  await until(page, "store continue stayed disabled", () => {
    const b = document.getElementById("ob-store-btn");
    return !!(b && !b.disabled);
  });
  await page.locator("#ob-store-btn").click();
  await page.locator("#ob-2 .btn").click();
  await page.locator("#ob-3 .btn").click();
  await page.locator("#ob-postcode").fill("E2 8AA");
  await page.locator("#ob-4 .btn").click();
  await page.locator("#ob-5 .btn").click();
  await page.locator("#ob-6 .btn").click();
  await until(page, "week did not finish generating", () => document.querySelectorAll("#menu-week .day-card").length >= 1, 60000);
}

function check(cond, message) {
  assert.equal(cond, true, message);
}

before(async () => {
  const started = await startServer();
  server = started.http;
  base = started.url;
  browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
});

after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  writeRunLog();
});

track("a visitor can plan a week without an account", { timeout: 90000 }, async () => {
  const { context, page } = await openPage();
  try {
    await page.goto(base);
    await until(page, "app did not boot", () => typeof openLogin === "function");
    await planWeek(page);
    const week = await page.evaluate(() => {
      const menu = document.getElementById("menu-week");
      const text = menu ? menu.innerText : "";
      return {
        dinners: menu ? menu.querySelectorAll(".day-card").length : 0,
        basket: /Basket £/.test(text),
        fee: /5%/.test(text),
        ops: getComputedStyle(document.getElementById("nav-admin")).display !== "none",
      };
    });
    check(week.dinners >= 1 && week.dinners <= 7, "week did not show 1 to 7 dinners");
    check(week.basket, "week did not show a basket total");
    check(week.fee, "week did not show the 5% fee");
    check(week.ops === false, "logged-out week showed Ops");
  } finally {
    await context.close();
  }
});

track("a customer can sign in, see a basket, and not see Ops", { timeout: 90000 }, async () => {
  const email = need("PLENTRY_SMOKE_EMAIL");
  const password = need("PLENTRY_SMOKE_PASSWORD");
  const { context, page } = await openPage();
  try {
    await login(page, email, password);
    await until(page, "customer sign-in did not finish", () => {
      const err = document.getElementById("auth-err");
      if (err && err.textContent.trim()) throw new Error("login rejected");
      if (document.getElementById("mfa-code")) throw new Error("customer login asked for a 2-step code");
      const onboard = document.getElementById("scr-onboard")?.classList.contains("active");
      const cards = document.querySelectorAll("#menu-week .day-card").length >= 1;
      return !!(onboard || cards);
    });
    const needsWeek = await page.evaluate(() => !!document.getElementById("scr-onboard")?.classList.contains("active") && document.querySelectorAll("#menu-week .day-card").length < 1);
    if (needsWeek) await planWeek(page);
    await until(page, "customer week did not appear", () => document.querySelectorAll("#menu-week .day-card").length >= 1);
    const gate = await page.evaluate(() => ({
      mfa: !!document.getElementById("mfa-code"),
      ops: getComputedStyle(document.getElementById("nav-admin")).display !== "none",
      meals: getComputedStyle(document.getElementById("nav-meals")).display !== "none",
      ingredients: getComputedStyle(document.getElementById("nav-ingredients")).display !== "none",
      inbox: getComputedStyle(document.getElementById("nav-inbox")).display !== "none",
      dinners: document.querySelectorAll("#menu-week .day-card").length,
    }));
    check(gate.mfa === false, "customer login asked for a 2-step code");
    check(!gate.ops && !gate.meals && !gate.ingredients && !gate.inbox, "customer saw an admin tab");
    check(gate.dinners >= 1 && gate.dinners <= 7, "customer week did not show 1 to 7 dinners");
    await page.evaluate(() => document.querySelector('nav button[data-s="shop"]').click());
    await until(page, "basket drawer did not open", () => {
      const t = document.getElementById("basket-panel")?.innerText || "";
      return t.indexOf("Your basket") >= 0 && t.indexOf("5%") >= 0 && t.indexOf("£") >= 0;
    });
    const basket = await page.evaluate(() => {
      const t = document.getElementById("basket-panel")?.innerText || "";
      return {
        heading: t.indexOf("Your basket") >= 0,
        fee: t.indexOf("5%") >= 0,
        price: t.indexOf("£") >= 0,
        order: !!document.getElementById("drawer-order-btn"),
      };
    });
    check(basket.heading && basket.fee && basket.price && basket.order, "basket drawer was incomplete");
    await page.evaluate(() => document.querySelector('nav button[data-s="profile"]').click());
    await until(page, "profile sign out was missing", () => [...document.querySelectorAll("#scr-profile button")].some((b) => b.textContent === "Sign out"));
    await page.evaluate(() => {
      const b = [...document.querySelectorAll("#scr-profile button")].find((x) => x.textContent === "Sign out");
      b.click();
    });
    await until(page, "sign out did not return to Log in", () => document.getElementById("hdr-pill")?.textContent === "Log in");
  } finally {
    await context.close();
  }
});

track("a viewer admin can open Ops, Meals, Ingredients, and Inbox, and cannot write", { timeout: 180000 }, async () => {
  const email = need("PLENTRY_ADMIN_EMAIL");
  const password = need("PLENTRY_ADMIN_PASSWORD");
  const secret = need("PLENTRY_ADMIN_TOTP_SECRET");
  const { context, page } = await openPage();
  try {
    await login(page, email, password);
    await until(page, "authenticator sheet did not open", () => {
      const err = document.getElementById("auth-err");
      if (err && err.textContent.trim()) throw new Error("login rejected");
      return !!document.getElementById("mfa-code");
    });
    const code = await freshCode(secret);
    await page.evaluate((code) => {
      const el = document.getElementById("mfa-code");
      el.value = code;
      document.getElementById("mfa-btn").click();
      el.value = "";
    }, code);
    await until(page, "viewer admin nav did not appear", () => {
      const err = document.getElementById("mfa-err");
      if (err && err.textContent.trim()) throw new Error("authenticator code rejected");
      const nav = document.getElementById("nav-admin");
      return !!(nav && getComputedStyle(nav).display !== "none");
    });
    const nav = await page.evaluate(() => ({
      ops: getComputedStyle(document.getElementById("nav-admin")).display !== "none",
      meals: getComputedStyle(document.getElementById("nav-meals")).display !== "none",
      ingredients: getComputedStyle(document.getElementById("nav-ingredients")).display !== "none",
      inbox: getComputedStyle(document.getElementById("nav-inbox")).display !== "none",
    }));
    check(nav.ops && nav.meals && nav.ingredients && nav.inbox, "viewer admin nav was incomplete");

    await page.evaluate(() => document.getElementById("nav-meals").click());
    await until(page, "meals did not load for the viewer", () => {
      const add = document.getElementById("meals-add-btn");
      return document.querySelectorAll("#meals-live .me-card").length >= 1 && !!add && getComputedStyle(add).display === "none";
    });
    const meals = await page.evaluate(() => ({
      live: document.querySelectorAll("#meals-live .me-card").length,
      addHidden: getComputedStyle(document.getElementById("meals-add-btn")).display === "none",
      verify: [...document.querySelectorAll("#scr-meals button")].filter((b) => /Verify/.test(b.textContent)).length,
      edit: [...document.querySelectorAll("#scr-meals button")].filter((b) => b.textContent === "Edit").length,
    }));
    check(meals.live >= 1, "Meals did not show a live dinner");
    check(meals.addHidden, "viewer could add a meal");
    check(meals.verify === 0, "viewer could verify a meal");
    check(meals.edit === 0, "viewer could edit a meal");

    await page.evaluate(() => document.getElementById("nav-ingredients").click());
    await until(page, "ingredients did not load for the viewer", () => {
      const add = document.getElementById("ing-add-btn");
      return document.querySelectorAll("#ingredients-list .cat-group").length >= 1 && !!add && getComputedStyle(add).display === "none";
    });
    const addIng = await page.evaluate(() => getComputedStyle(document.getElementById("ing-add-btn")).display === "none");
    check(addIng, "viewer could add an ingredient");

    await page.evaluate(() => document.getElementById("nav-admin").click());
    try {
      await page.waitForFunction(() => {
        const el = document.getElementById("admin-list");
        if (!el) return false;
        const t = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!t || t === "Loading…") return false;
        if (t !== "redacted") {
          el.dataset.e2eCharge = String(el.querySelectorAll('[id^="cap-btn-"]').length);
          el.dataset.e2eStatusOn = String([...el.querySelectorAll(".status-seg")].filter((b) => !b.disabled).length);
          el.dataset.e2eError = t.startsWith("Could not load") ? "load failed" : "";
          el.textContent = "redacted";
          try { delete window.__adminOrders; } catch (e) {}
        }
        return el.dataset.e2eError !== undefined;
      }, null, { timeout: 70000 });
    } catch {
      const method = await page.evaluate(() => (window.__e2eNet && window.__e2eNet.orders) || "not sent");
      throw new Error("ops queue did not load (" + method + ")");
    }
    const ops = await page.evaluate(() => {
      const el = document.getElementById("admin-list");
      return {
        heading: document.getElementById("scr-admin")?.classList.contains("active") && document.querySelector("#scr-admin h2")?.textContent === "Ops — order queue",
        error: el?.dataset.e2eError || "",
        charge: Number(el?.dataset.e2eCharge || 0),
        statusOn: Number(el?.dataset.e2eStatusOn || 0),
      };
    });
    check(ops.heading, "Ops heading was missing");
    check(ops.error === "", "Ops queue did not load");
    check(ops.charge === 0, "viewer saw a charge button");
    check(ops.statusOn === 0, "viewer could change an order status");

    await page.evaluate(() => document.getElementById("nav-inbox").click());
    await until(page, "inbox did not open", () => document.getElementById("scr-inbox")?.classList.contains("active") && document.querySelector("#scr-inbox h2")?.textContent === "Inbox");
    const inbox = await page.evaluate(() => document.getElementById("scr-inbox")?.classList.contains("active") && document.querySelector("#scr-inbox h2")?.textContent === "Inbox");
    check(inbox, "Inbox heading was missing");
  } finally {
    await context.close();
  }
});
