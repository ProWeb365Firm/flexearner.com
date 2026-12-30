// Run with: node --test tests/contact.test.mjs
// All email delivery and Turnstile verification are mocked.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import crypto from "node:crypto";
import worker from "../worker/index.js";

const load = (p) => fs.readFile(new URL("../" + p, import.meta.url), "utf8");
const config = JSON.parse(await load("wrangler.jsonc"));
const staging = JSON.parse(await load("wrangler.staging.jsonc"));
const originalFetch = globalThis.fetch;
const originalError = console.error;
let sent, verified, env, tokenValid, verificationHost, emailFails, verificationDown;
let currentHost = "flexearner.com";

beforeEach(() => {
  sent = [];
  verified = [];
  tokenValid = true;
  verificationHost = null;
  emailFails = false;
  verificationDown = false;
  env = {
    ...config.vars,
    TURNSTILE_SECRET: "test-only-secret",
    EMAIL: {
      async send(message) {
        if (emailFails) throw Object.assign(new Error("send failed"), { code: "E_TEST" });
        sent.push(message);
        return { messageId: "test-message" };
      },
    },
    ASSETS: {
      async fetch(request) {
        return new Response("asset:" + new URL(request.url).pathname);
      },
    },
  };
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), "https://challenges.cloudflare.com/turnstile/v0/siteverify");
    assert.equal(options.method, "POST");
    const params = new URLSearchParams(options.body);
    verified.push(Object.fromEntries(params));
    if (verificationDown) throw new Error("unavailable");
    return Response.json({ success: tokenValid, hostname: verificationHost || currentHost });
  };
  console.error = () => {};
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.error = originalError;
});

function fields(overrides = {}) {
  return {
    website_url: "",
    _back: "/contact/",
    _wpcf7: "1713",
    _wpcf7_version: "6.1.7",
    _wpcf7_locale: "en_US",
    _wpcf7_unit_tag: "wpcf7-f1713-p1695-o1",
    _wpcf7_container_post: "1695",
    _wpcf7_posted_data_hash: "",
    "your-name": "Jane Doe",
    "your-email": "jane@example.com",
    "your-subject": "Partnership",
    "your-message": "Hello FlexEarner.\nI would like to know more.",
    "cf-turnstile-response": "valid-token",
    ...overrides,
  };
}

async function submit(data = fields(), options = {}) {
  const site = options.site || "https://flexearner.com";
  currentHost = new URL(site).hostname;
  const headers = { Accept: options.json ? "application/json" : "text/html" };
  if (options.origin !== null) headers.Origin = options.origin || site;
  if (options.referer) headers.Referer = options.referer;
  let body;
  if (options.body !== undefined) {
    body = options.body;
    if (options.contentType) headers["Content-Type"] = options.contentType;
  } else if (data instanceof FormData) {
    body = data;
  } else if (options.multipart) {
    body = new FormData();
    for (const [k, v] of Object.entries(data)) body.append(k, v);
  } else {
    body = new URLSearchParams(data);
  }
  const method = options.method || "POST";
  const response = await worker.fetch(new Request(site + (options.path || "/api/contact"), {
    method, headers, ...(method === "GET" ? {} : { body }),
  }), env);
  return {
    status: response.status,
    location: response.headers.get("Location"),
    body: await response.text(),
  };
}

test("successful submission sends the lead email and redirects back to /contact/", async () => {
  const r = await submit();
  assert.equal(r.status, 303);
  assert.equal(r.location, "/contact/?sent=1");
  assert.equal(sent.length, 1);
  const m = sent[0];
  assert.deepEqual(m.from, { name: "FlexEarner Website", email: "leads@flexearner.com" });
  assert.equal(m.to, "info@flexearner.com");
  assert.equal(m.replyTo, "jane@example.com");
  assert.equal(m.cc, undefined);
  assert.equal(m.bcc, undefined);
  assert.equal(m.subject, "New lead – FlexEarner: Partnership");
  for (const line of [
    "Name: Jane Doe",
    "Email: jane@example.com",
    "Subject: Partnership",
    "Message: Hello FlexEarner.\nI would like to know more.",
    "Page: https://flexearner.com/contact/",
  ]) assert.ok(m.text.includes(line), line);
  assert.ok(!m.text.includes("valid-token"));
  assert.ok(!m.text.includes("1713"), "Contact Form 7 hidden fields are not listed");
  assert.equal(verified.length, 1);
  assert.equal(verified[0].secret, "test-only-secret");
  assert.equal(verified[0].response, "valid-token");
});

test("optional subject, multipart posts and comma-separated recipients", async () => {
  env.LEAD_TO = "one@example.com, two@example.com";
  const r = await submit(fields({ "your-subject": "" }), { multipart: true });
  assert.equal(r.status, 303);
  assert.equal(r.location, "/contact/?sent=1");
  assert.deepEqual(sent[0].to, ["one@example.com", "two@example.com"]);
  assert.equal(sent[0].subject, "New lead – FlexEarner");
  assert.ok(sent[0].text.includes("Subject: (not given)"));
});

test("missing required fields are rejected before Turnstile", async () => {
  for (const key of ["your-name", "your-email", "your-message"]) {
    const r = await submit(fields({ [key]: "   " }), { json: true });
    assert.equal(r.status, 400, key);
  }
  const normal = await submit(fields({ "your-name": "" }));
  assert.equal(normal.status, 303);
  assert.equal(normal.location, "/contact/?sent=0");
  assert.equal(sent.length, 0);
  assert.equal(verified.length, 0);
});

test("invalid email and oversized fields are rejected", async () => {
  for (const email of ["bad", "a@example.com\r\nBcc: b@example.com", "a<b@example.com"]) {
    assert.equal((await submit(fields({ "your-email": email }), { json: true })).status, 400, email);
  }
  for (const [key, max] of [["your-name", 200], ["your-subject", 200], ["your-message", 5000]]) {
    assert.equal((await submit(fields({ [key]: "a".repeat(max + 1) }), { json: true })).status, 400, key);
  }
  assert.equal(sent.length, 0);
});

test("bad or missing Turnstile token is rejected", async () => {
  tokenValid = false;
  let r = await submit(fields({ "cf-turnstile-response": "bad" }));
  assert.equal(r.location, "/contact/?sent=0");
  r = await submit(fields({ "cf-turnstile-response": "" }), { json: true });
  assert.equal(r.status, 400);
  tokenValid = true;
  verificationHost = "other.example";
  r = await submit(fields(), { json: true });
  assert.equal(r.status, 400);
  assert.equal(sent.length, 0);
});

test("honeypot submissions are silently dropped", async () => {
  for (const key of ["website_url", "fx_hp"]) {
    const r = await submit(fields({ [key]: "spam", "your-name": "" }));
    assert.equal(r.status, 303);
    assert.equal(r.location, "/contact/?sent=1");
  }
  assert.equal(sent.length, 0);
  assert.equal(verified.length, 0);
});

test("foreign, null and missing origins are rejected", async () => {
  for (const origin of ["https://evil.example", "null", null, "https://forms.flexearner.com"]) {
    const r = await submit(fields(), { origin });
    assert.equal(r.status, 403, String(origin));
  }
  const foreign = await submit(fields(), { site: "https://evil.example" });
  assert.equal(foreign.status, 403);
  assert.equal(sent.length, 0);
  const ok = await submit(fields(), { origin: null, referer: "https://flexearner.com/contact/" });
  assert.equal(ok.location, "/contact/?sent=1");
  assert.equal(sent.length, 1);
});

test("apex, www and staging origins are accepted", async () => {
  for (const site of [
    "https://flexearner.com",
    "https://www.flexearner.com",
    "https://flexearner-com-staging.sharegiver.workers.dev",
  ]) {
    const r = await submit(fields(), { site });
    assert.equal(r.location, "/contact/?sent=1", site);
  }
  assert.equal(sent.length, 3);
});

test("redirects stay on the contact page and email HTML is escaped", async () => {
  const r = await submit(fields({ _back: "https://evil.example/", "your-name": "Jane\r\nBcc: x", "your-message": "<script>alert(1)<\/script>" }));
  assert.equal(r.location, "/contact/?sent=1");
  assert.ok(!/[\r\n]/.test(sent[0].subject));
  assert.ok(!sent[0].html.includes("<script>"));
  assert.ok(sent[0].html.includes("&lt;script&gt;"));
});

test("service failures return the failure state", async () => {
  emailFails = true;
  assert.equal((await submit()).location, "/contact/?sent=0");
  assert.equal((await submit(fields(), { json: true })).status, 502);
  emailFails = false;
  verificationDown = true;
  assert.equal((await submit(fields(), { json: true })).status, 503);
  verificationDown = false;
  delete env.TURNSTILE_SECRET;
  assert.equal((await submit(fields(), { json: true })).status, 503);
  env.TURNSTILE_SECRET = "test-only-secret";
  delete env.LEAD_TO;
  assert.equal((await submit(fields(), { json: true })).status, 503);
  assert.equal(sent.length, 0);
});

test("unsupported, malformed and oversized requests are rejected", async () => {
  assert.equal((await submit(fields(), { method: "GET" })).status, 405);
  assert.equal((await submit(fields(), { json: true, body: "{}", contentType: "application/json" })).status, 415);
  assert.equal((await submit(fields(), { json: true, body: "x", contentType: "multipart/form-data; boundary=abc" })).status, 400);
  assert.equal((await submit(fields({ "your-message": "a".repeat(70000) }), { json: true })).status, 413);
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields())) fd.append(k, v);
  fd.append("file", new Blob(["x"]), "x.txt");
  assert.equal((await submit(fd, { json: true })).status, 400);
  assert.equal(sent.length, 0);
});

test("other paths are served as static assets", async () => {
  for (const path of ["/", "/contact/?sent=1", "/leads"]) {
    const r = await worker.fetch(new Request("https://flexearner.com" + path), env);
    assert.equal(await r.text(), "asset:" + new URL("https://flexearner.com" + path).pathname);
  }
});

test("contact page posts to /api/contact and keeps every field", async () => {
  const html = await load("contact/index.html");
  const forms = html.match(/<form\b[^>]*>[\s\S]*?<\/form>/g) || [];
  assert.equal(forms.length, 1);
  assert.match(forms[0], /<form action="\/api\/contact" method="post" class="wpcf7-form init"/);
  const names = [...forms[0].matchAll(/<(?:input|textarea|select)\b[^>]*\bname="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(names, ["website_url", "_back", "_wpcf7", "_wpcf7_version", "_wpcf7_locale", "_wpcf7_unit_tag", "_wpcf7_container_post", "_wpcf7_posted_data_hash", "your-name", "your-email", "your-subject", "your-message"]);
  assert.ok(forms[0].includes('name="_back" value="/contact/"'));
  assert.ok(forms[0].includes('data-sitekey="0x4AAAAAAF3nwn6YnOm37mYa"'));
  assert.ok(html.includes('id="fx-sent-msg"'));
  assert.ok(!html.includes("forms.flexearner.com"));
});

test("existing page script still shows the success and failure messages", async () => {
  const html = await load("contact/index.html");
  const m = html.match(/<script id="fx-sent-msg">([\s\S]*?)<\/script>/);
  assert.ok(m);
  for (const [sentValue, expected] of [
    ["1", "Thank you for your message. It has been sent."],
    ["0", "There was an error trying to send your message. Please try again later."],
  ]) {
    let text = "";
    const output = { setAttribute() {}, style: {}, removeAttribute() {}, set textContent(v) { text = v; } };
    const form = {
      classList: { remove() {}, add() {} },
      querySelector() { return output; },
      appendChild() {},
    };
    const document = { querySelector() { return form; }, createElement() { return output; } };
    vm.runInNewContext(m[1], { document, location: { search: "?sent=" + sentValue } });
    assert.equal(text, expected);
  }
});

test("static pages are unchanged apart from the contact form action", async () => {
  const baseline = JSON.parse(await load("tests/static-baseline.json"));
  const changed = [];
  for (const [f, h] of Object.entries(baseline)) {
    let data = await fs.readFile(new URL("../" + f, import.meta.url));
    if (f === "contact/index.html") {
      data = Buffer.from(data.toString("utf8").replace('action="/api/contact"', 'action="https://forms.flexearner.com/send.php"'));
    }
    if (crypto.createHash("sha256").update(data).digest("hex") !== h) changed.push(f);
  }
  assert.deepEqual(changed, []);
  assert.ok(Object.keys(baseline).length > 100);
});

test("deployment configuration keeps production private and assets internal", async () => {
  assert.equal(config.name, "flexearner-com");
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.assets.html_handling, "auto-trailing-slash");
  assert.equal(staging.name, "flexearner-com-staging");
  for (const c of [config, staging]) {
    assert.equal(c.main, "worker/index.js");
    assert.equal(c.keep_vars, true);
    assert.equal(c.vars.LEAD_TO, "info@flexearner.com");
    assert.deepEqual(c.send_email, [{ name: "EMAIL" }]);
    assert.equal(c.assets.binding, "ASSETS");
    assert.deepEqual(c.assets.run_worker_first, ["/api/contact"]);
  }
  const ignored = (await load(".assetsignore")).split(/\r?\n/);
  for (const p of ["worker", "tests", "wrangler.jsonc", "wrangler.staging.jsonc", ".github", "*.php"]) {
    assert.ok(ignored.includes(p), p);
  }
});
