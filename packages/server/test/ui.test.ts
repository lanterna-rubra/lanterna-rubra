/**
 * The web UI (M2 UI1–UI11, V10): how the server serves it, that it asks only for documented
 * operations, and — in a real browser, over an estate with nine days of history — that each
 * view shows what the API says, in every state a view can be in.
 *
 * The browser is the one Bun carries the driver for: the system's WebKit on macOS, an installed
 * Chrome elsewhere. `LR_BROWSER_TESTS=off` leaves the browser tests out, and says so.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { MemoryProvider } from "@lanterna-rubra/core";
import { OPERATIONS } from "@lanterna-rubra/ui/lib/api";

import { createApp } from "../src/api/app.ts";
import { openApiDocument } from "../src/api/openapi.ts";
import { CONTENT_SECURITY_POLICY } from "../src/api/ui.ts";
import { configYaml, providerKit, testInstallation, updateControlRepo, writeControlRepo } from "../src/testing.ts";
import { type UiEstate, uiEstate } from "./ui-estate.ts";

let estate: UiEstate;
beforeAll(async () => {
  estate = await uiEstate();
}, 240_000);
afterAll(async () => {
  await estate?.close();
});

const get = (path: string, init: RequestInit = {}) => fetch(`${estate.url}${path}`, { redirect: "manual", ...init });

describe("serving the UI", () => {
  test("UI1: every address that is not the server's own is the page, served fresh and under a strict policy", async () => {
    const bodies = new Set<string>();
    for (const path of ["/", "/repositories", "/repositories/3", "/groups/team/payments", "/sign-in?error=expired", "/no/such/page"]) {
      const response = await get(path);
      expect([path, response.status, response.headers.get("content-type")]).toEqual([path, 200, "text/html; charset=utf-8"]);
      expect(response.headers.get("cache-control")).toBe("no-cache");
      expect(response.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("referrer-policy")).toBe("same-origin");
      bodies.add(await response.text());
    }
    expect(bodies.size).toBe(1);
    // Nothing but its own origin: no script from anywhere else, none written into the page, no frame around it.
    expect(CONTENT_SECURITY_POLICY).toContain("default-src 'none'");
    expect(CONTENT_SECURITY_POLICY).toContain("script-src 'self'");
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/unsafe|https?:|\*/);
  });

  test("UI1: what the page loads is named by its content, kept for good, and compressed for whoever accepts it", async () => {
    const page = await (await get("/")).text();
    const assets = [...page.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1] as string);
    expect(assets.map((path) => path.replace(/-[a-z0-9]{8}\./, "-<hash>.")).sort()).toEqual([
      "/assets/index-<hash>.css",
      "/assets/index-<hash>.js",
    ]);
    for (const path of assets) {
      const plain = await get(path, { headers: { "accept-encoding": "identity" } });
      expect([path, plain.status, plain.headers.get("cache-control")]).toEqual([path, 200, "public, max-age=31536000, immutable"]);
      expect(plain.headers.get("content-type")).toBe(path.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8");
      expect(plain.headers.get("content-encoding")).toBeNull();
      expect(plain.headers.get("x-content-type-options")).toBe("nosniff");
      const text = await plain.text();

      const packed = await get(path, { headers: { "accept-encoding": "gzip" } });
      expect([packed.headers.get("content-encoding"), packed.headers.get("vary")]).toEqual(["gzip", "accept-encoding"]);
      // `fetch` unpacks what it is sent: the same bytes either way.
      expect(await packed.text()).toBe(text);

      const head = await get(path, { method: "HEAD", headers: { "accept-encoding": "identity" } });
      expect([head.status, Number(head.headers.get("content-length")), await head.text()]).toEqual([
        200,
        new TextEncoder().encode(text).length,
        "",
      ]);
    }
    // A name that is not a file of this build is not found, rather than answered with the page.
    const missing = await get("/assets/index-00000000.js");
    expect([missing.status, missing.headers.get("content-type")]).toEqual([404, "application/json"]);
  });

  test("the server's own addresses stay the server's, and only reading is answered with a page", async () => {
    for (const [path, status] of [
      // Under the API, whoever is not signed in learns nothing, not even what exists.
      ["/api/v1/nope", 401],
      ["/api", 404],
      ["/auth/nope", 404],
      ["/internal/v1/token", 404],
      ["/api/v1/repositories", 401],
    ] as const) {
      const response = await get(path);
      expect([path, response.status, response.headers.get("content-type")]).toEqual([path, status, "application/json"]);
    }
    expect((await get("/healthz")).headers.get("content-type")).toBe("application/json");
    const posted = await get("/repositories", { method: "POST" });
    expect([posted.status, posted.headers.get("content-type")]).toEqual([404, "application/json"]);
  });

  test("a server built without the UI serves the API alone", async () => {
    const bare = createApp({ db: estate.installation.db, log: estate.installation.log, api: { tokens: [] }, ui: {} });
    for (const path of ["/", "/repositories", "/assets/index-00000000.js"]) {
      const response = await bare.request(path);
      expect([path, response.status, response.headers.get("content-type")]).toEqual([path, 404, "application/json"]);
    }
    expect((await bare.request("/healthz")).status).toBe(200);
  });

  test("Z7, UI11: the UI asks for nothing that is not an operation of the documented API", () => {
    const paths = openApiDocument().paths as Record<string, Record<string, unknown>>;
    const undocumented = Object.entries(OPERATIONS)
      .filter(([, operation]) => paths[operation.path]?.[operation.method] === undefined)
      .map(([name, operation]) => `${name}: ${operation.method} ${operation.path}`);
    expect(undocumented).toEqual([]);
  });
});

const BROWSER = process.env.LR_BROWSER_TESTS !== "off";
if (!BROWSER) console.warn("LR_BROWSER_TESTS=off: the web UI's browser tests are NOT run.");

describe.skipIf(!BROWSER)("the UI in a browser", () => {
  let view: Bun.WebView;

  /** The value of an expression in the page. */
  const page = <T>(expression: string) => view.evaluate<T>(expression);
  /** Wait until an expression in the page is true. */
  const until = async (expression: string, what = expression, ms = 10_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      if (await page<boolean>(`Boolean(${expression})`).catch(() => false)) return;
      if (Date.now() > deadline) {
        throw new Error(
          `Waited ${ms} ms for: ${what}\nThe page shows: ${await page<string>("document.body.innerText.slice(0, 600)").catch(() => "(nothing)")}`,
        );
      }
      await Bun.sleep(20);
    }
  };
  const heading = (text: string) =>
    until(`document.querySelector("main h1")?.textContent === ${JSON.stringify(text)}`, `the heading "${text}"`);
  const open = async (path: string) => {
    await view.navigate(`${estate.url}${path}`);
    await until(`document.querySelector("main") !== null`, `the page ${path}`);
  };
  const address = () => page<string>("location.pathname + location.search");
  const texts = (selector: string) =>
    // As a reader sees it: cells and lines apart, whatever is hidden left out.
    page<string[]>(
      `[...document.querySelectorAll(${JSON.stringify(selector)})].map((element) => element.innerText.replace(/\\s+/g, " ").trim())`,
    );
  const count = (selector: string) => page<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
  const text = async (selector: string) => (await texts(selector))[0] ?? "";
  /** Pick a value in the nth filter of the page. */
  const choose = (index: number, value: string) =>
    page(
      `(() => { const control = document.querySelectorAll(".filters select")[${index}]; control.value = ${JSON.stringify(value)}; control.dispatchEvent(new Event("change", { bubbles: true })); })()`,
    );
  /** Follow a link wherever on the page it is. */
  const follow = async (selector: string) => {
    await view.scrollTo(selector);
    await view.click(selector);
  };
  const signIn = async (token: string) => {
    await until(`document.querySelector("input[name=token]") !== null`, "the sign-in form");
    await view.click("input[name=token]");
    await view.type(token);
    await view.click(".token-sign-in button[type=submit]");
  };

  /**
   * What every page must hold whatever it shows (UI9): one heading, landmarks, a name for every
   * control and picture, and text that can be read against what is behind it (WCAG AA).
   */
  const problemsOf = () =>
    page<string[]>(`(() => {
      const problems = [];
      const visible = (element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
      if (document.documentElement.lang === "") problems.push("the document names no language");
      if (document.querySelectorAll("h1").length !== 1) problems.push(document.querySelectorAll("h1").length + " h1 headings");
      if (document.querySelectorAll("main").length !== 1) problems.push("not exactly one main landmark");
      if (document.title.trim() === "" || document.title === "Lanterna Rubra") problems.push("the page has no title of its own");
      for (const control of document.querySelectorAll("input, select, textarea")) {
        if (!control.closest("label") && !control.getAttribute("aria-label") && !document.querySelector('label[for="' + control.id + '"]')) problems.push("a control without a label: " + control.outerHTML.slice(0, 80));
      }
      for (const element of document.querySelectorAll("button, a[href]")) {
        if (visible(element) && element.textContent.trim() === "" && !element.getAttribute("aria-label")) problems.push("nothing to call " + element.outerHTML.slice(0, 80));
      }
      for (const picture of document.querySelectorAll("svg")) {
        if (picture.getAttribute("aria-hidden") !== "true" && !picture.getAttribute("aria-label")) problems.push("a picture without a name: " + picture.outerHTML.slice(0, 60));
      }
      for (const table of document.querySelectorAll("table")) {
        if (table.querySelectorAll("thead th[scope=col]").length === 0) problems.push("a table without column headers");
      }
      // Contrast of every piece of text against the nearest background painted behind it.
      const channel = (value) => { const part = value / 255; return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4; };
      // A mixed colour is reported as color(srgb r g b), in fractions of one.
      const parse = (color) => { const parts = (color.replace(/^color\\(srgb/, "").match(/[\\d.]+/g) || []).map(Number); const scale = color.startsWith("color(srgb") ? 255 : 1; return { r: parts[0] * scale, g: parts[1] * scale, b: parts[2] * scale, a: parts.length > 3 ? parts[3] : 1 }; };
      const luminance = (color) => 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
      const behind = (element) => {
        for (let at = element; at; at = at.parentElement) {
          const style = getComputedStyle(at);
          const fill = at instanceof SVGElement ? null : parse(style.backgroundColor);
          if (fill && fill.a === 1) return fill;
          if (fill && fill.a > 0) return null;
          if (Number(style.opacity) < 1) return null;
        }
        return { r: 255, g: 255, b: 255, a: 1 };
      };
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const seen = new Set();
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const element = node.parentElement;
        if (!element || node.textContent.trim() === "" || seen.has(element) || !visible(element)) continue;
        seen.add(element);
        if (element.closest("svg, [aria-hidden=true], .visually-hidden, noscript, :disabled")) continue;
        const style = getComputedStyle(element);
        const back = behind(element);
        if (!back) continue;
        const ink = parse(style.color);
        const [light, dark] = [luminance(ink), luminance(back)].sort((a, b) => b - a);
        const ratio = (light + 0.05) / (dark + 0.05);
        const large = parseFloat(style.fontSize) >= 24 || (parseFloat(style.fontSize) >= 18.66 && Number(style.fontWeight) >= 700);
        if (ratio < (large ? 3 : 4.5)) problems.push("contrast " + ratio.toFixed(2) + " for " + JSON.stringify(node.textContent.trim().slice(0, 40)));
      }
      return problems;
    })()`);
  const accessible = async (name: string) => expect([name, await problemsOf()]).toEqual([name, []]);

  beforeAll(async () => {
    try {
      view = new Bun.WebView(
        process.platform === "darwin"
          ? { width: 1200, height: 900 }
          : { width: 1200, height: 900, backend: { type: "chrome", url: false } },
      );
      await view.navigate(`${estate.url}/healthz`);
    } catch (error) {
      throw new Error(
        `The web UI's browser tests need a browser: the system's WebKit on macOS, an installed Chrome elsewhere (BUN_CHROME_PATH names one). ` +
          `LR_BROWSER_TESTS=off leaves them out. (${(error as Error).message})`,
      );
    }
  }, 60_000);
  afterAll(() => {
    view?.close();
  });

  test("UI10: a visitor nobody knows is shown the way in; a wrong token is refused; the right one lands on the page that was asked for", async () => {
    await open("/findings?severity=high");
    await until(`document.title === "Sign in · Lanterna Rubra"`);
    // Only what this installation offers: no provider is configured in this estate.
    expect(await texts("main a.button")).toEqual([]);
    await accessible("sign-in");

    await signIn("not-a-token");
    await until(`document.querySelector("[role=alert]")?.textContent.includes("not a token this installation knows")`, "the refusal");
    expect(await address()).toBe("/findings?severity=high");

    await open("/findings?severity=high");
    await signIn(estate.token);
    await heading("Findings");
    expect(await address()).toBe("/findings?severity=high");
    expect(await text(".who-name")).toBe("admin");
    // The session is the browser's to send, not the page's to read.
    expect(await page<string>("document.cookie")).toBe("");
    // The page is drawn by the stylesheet it was served with: the policy let it load.
    expect(await page<string>(`getComputedStyle(document.querySelector(".brand-mark")).backgroundColor`)).toBe("rgb(200, 50, 43)");
  }, 60_000);

  test("UI6: findings are filtered in the address, counted by the server, and exported by the same operation", async () => {
    await until(`document.querySelectorAll("tbody tr").length === 3`, "three high findings");
    expect(await text(".summary strong")).toBe("3 findings");
    expect(await texts("tbody tr th")).toEqual(["acme/landing", "acme/observability", "acme/observability"]);
    await accessible("findings");

    // Changing a filter changes the address and the list, and leaves the page — and the filter in hand — where it was.
    await page(`document.querySelectorAll(".filters select")[1].dataset.kept = "yes"`);
    await choose(1, "critical");
    await until(`location.search === "?severity=critical"`, "the address to follow the filter");
    expect(await page<string>(`document.querySelectorAll(".filters select")[1].dataset.kept`)).toBe("yes");
    await until(`document.querySelector(".summary strong")?.textContent === "2 findings"`, "two critical findings");
    expect(await texts("tbody tr th")).toEqual(["acme/deploy-tools", "acme/billing-api"]);
    expect(await page<string>(`document.querySelector(".summary a").getAttribute("href")`)).toBe(
      "/api/v1/findings?state=open&severity=critical&format=csv&limit=500",
    );

    // A filter that matches nothing has a face of its own.
    await open("/findings?severity=low");
    await until(`document.querySelector(".empty-title")?.textContent === "No finding matches these filters"`, "the empty list");
  }, 60_000);

  test("UI2: the overview states the score, its history with the day nothing ran, the grades, and what fails most", async () => {
    await view.click(`nav a[href="/"]`);
    await heading("Overview");
    await until(`document.querySelector(".hero-value")?.textContent === "75"`, "the score");
    expect(await texts(".hero .stat-value")).toEqual(["10", "6", "0", "1"]);

    // Eight days have a snapshot; the fourth of the nine has none, and the line breaks there.
    await until(`document.querySelectorAll(".chart-plot .chart-line").length === 2`, "a line in two stretches");
    expect(await count(".chart-plot .chart-marker")).toBe(2);
    expect(await count(".chart-details table tbody tr")).toBe(8);
    // The same figures without a pointer: the arrow keys read one day at a time.
    await page(`document.querySelector(".chart-plot svg").focus()`);
    await until(`document.querySelector(".chart-tip-value")?.textContent === "75"`, "today's readout");
    await page(
      `document.querySelector(".chart-plot svg").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }))`,
    );
    await until(`document.querySelector(".chart-tip-value")?.textContent !== "75"`, "yesterday's readout");
    expect(await text(".chart [aria-live]")).toMatch(/^\d+ \w+ \d{4}: Score [\d.]+$/);

    expect(await texts(".legend li")).toEqual(["A 6", "B 0", "C 0", "D 3", "F 1"]);
    expect(await page<string>(`document.querySelector("svg[role=img][aria-label^=Repositories]").getAttribute("aria-label")`)).toBe(
      "Repositories by grade. A: 6, B: 0, C: 0, D: 3, F: 1",
    );
    await until(`document.querySelectorAll('[aria-label="Recipes that fail most"] tbody tr').length === 4`, "the failing recipes");
    expect((await texts('[aria-label="Recipes that fail most"] tbody tr'))[0]).toBe("Has a license Critical 2 0 77.8%");
    await until(`document.querySelectorAll(".mover").length === 3`, "the movers");
    expect((await texts(".mover"))[0]).toBe("acme/billing-api 100 → 54.5 (−45.5)");
    await until(`document.querySelectorAll('[aria-label="Groups"] tbody tr').length === 7`, "the groups");
    await accessible("overview");
  }, 60_000);

  test("UI2: a group has the same page, about its own repositories", async () => {
    await follow(`a[href="/groups/team/platform"]`);
    await heading("platform");
    expect(await address()).toBe("/groups/team/platform");
    await until(`document.querySelector(".hero-value")?.textContent === "65.2"`, "the group's score");
    await until(`document.querySelectorAll('[aria-label="Repositories of the group"] tbody tr').length === 3`, "its repositories");
    expect(await texts('[aria-label="Repositories of the group"] tbody th')).toEqual([
      "acme/deploy-tools",
      "acme/observability",
      "acme/gateway",
    ]);
    expect(await page<string>(`document.querySelector('nav a[aria-current="page"]').textContent`)).toBe("Overview");
    await accessible("group");

    // A group nobody has is said to have nothing, not shown as a broken page.
    await open("/groups/team/nobody");
    await until(`document.querySelector(".empty-title")?.textContent === "There are no figures for this group"`, "the empty group");
  }, 60_000);

  test("UI3: repositories are listed lowest score first, a page at a time, and narrowed by what is asked", async () => {
    await open("/repositories");
    await heading("Repositories");
    await until(`document.querySelectorAll("tbody tr").length === 10`, "the ten repositories in scope");
    expect((await texts("tbody tr th")).slice(0, 4)).toEqual([
      "acme/landing",
      "acme/deploy-tools",
      "acme/billing-api",
      "acme/observability",
    ]);
    expect(await text(".more p")).toBe("10 repositories shown — that is all there is.");
    await accessible("repositories");

    await view.click(`input[type=search]`);
    await view.type("ledger");
    await view.press("Enter");
    await until(`location.search === "?q=ledger" && document.querySelectorAll("tbody tr").length === 1`, "the search");
    expect(await text(".more p")).toBe("1 repository shown — that is all there is.");

    await open("/repositories?grade=D");
    await until(`document.querySelectorAll("tbody tr").length === 3`, "the repositories graded D");
    await open("/repositories?q=zzz");
    await until(`document.querySelector(".empty-title")?.textContent === "No repository matches"`, "the empty list");
  }, 60_000);

  let rescanned = 0;
  /** How many runs the estate has had; the tests below add to it. */
  let runs = 8;
  test("UI3: a repository says why it scores what it scores, and whoever may can ask for a rescan", async () => {
    await open("/repositories?q=billing");
    await until(`document.querySelectorAll("tbody tr").length === 1`, "the search");
    await view.click("tbody th a");
    await heading("acme/billing-api");
    await until(`document.querySelector(".hero-value")?.textContent.trim() === "54.5"`, "the score");
    expect(await text(".hero-text p")).toBe("3 enforced recipes pass and 1 fail.");
    await until(`document.querySelectorAll('[aria-label="Recipes applied to this repository"] tbody tr').length === 4`, "its results");
    const rows = await texts('[aria-label="Recipes applied to this repository"] tbody tr');
    // Failures first, with what was found and since when.
    expect(rows[0]).toMatch(/^has-license Failing Enforced · baseline Missing: LICENSE Evidence \(1\) \d+ \w+ \d{4}$/);
    expect(rows.slice(1).map((row) => row.split(" ").slice(0, 2).join(" "))).toEqual([
      "has-ci Passing",
      "has-codeowners Passing",
      "has-readme Passing",
    ]);
    expect(await texts(".section p strong")).toContain("baseline, tier-1");
    // HTTP8: the badge, drawn from the address a README would use, and the line that goes into the README.
    await until(`document.querySelector(".badge-preview")?.naturalWidth > 0`, "the badge, loaded");
    const readme = await text(".secret code");
    expect(readme).toMatch(
      new RegExp(`^\\[!\\[hygiene\\]\\(${estate.url}/badges/[0-9a-f]{32}\\.svg\\)\\]\\(${estate.url}/repositories/\\d+\\)$`),
    );
    const served = await fetch(/\((http[^)]+\.svg)\)/.exec(readme)?.[1] as string);
    expect(await served.text()).toContain(">D · 55</text>");
    await accessible("repository");

    await view.click(".page-actions button");
    await until(`document.querySelector(".notice-success a")?.textContent.startsWith("run ")`, "the rescan to be acknowledged");
    rescanned = Number((await text(".notice-success a")).replace("run ", ""));
    runs += 1;
    await estate.drive();
    const run = (await (await get(`/api/v1/runs/${rescanned}`, { headers: { authorization: `Bearer ${estate.token}` } })).json()) as Record<
      string,
      unknown
    >;
    expect([run.kind, run.status, run.requestedBy]).toEqual(["rescan", "completed", "admin"]);

    // What is not there is said not to be there.
    await open("/repositories/99999");
    await until(
      `document.querySelector("[role=alert]")?.textContent.includes("This does not exist, or you may not see it.")`,
      "the missing repository",
    );
  }, 60_000);

  test("UI4: a repository out of scope says why it is not evaluated", async () => {
    const archived = await estate.installation.db
      .selectFrom("repository")
      .select("id")
      .where("name", "=", "old-monolith")
      .executeTakeFirstOrThrow();
    await open(`/repositories/${archived.id}`);
    await heading("acme/old-monolith");
    await until(
      `document.querySelector(".notice-info")?.textContent.includes("This repository is not evaluated. It is archived.")`,
      "the reason",
    );
    expect(await count(".page-actions button")).toBe(0);
    expect(await text(".hero-label")).toBe("Not scored");
  }, 60_000);

  test("VW1, VW2: a failing recipe with a fix leads to its fix; the change is shown as a diff, and what cannot be done says why", async () => {
    const repository = await estate.installation.db
      .selectFrom("repository")
      .select("id")
      .where("name", "=", "observability")
      .executeTakeFirstOrThrow();
    await open(`/repositories/${repository.id}`);
    await heading("acme/observability");
    await until(`document.querySelectorAll(".row-action").length === 1`, "the one failing recipe that comes with a fix");
    const row = (await texts('[aria-label="Recipes applied to this repository"] tbody tr')).find((line) =>
      line.startsWith("has-codeowners"),
    );
    expect(row).toMatch(/^has-codeowners Failing Enforced · tier-1 Missing: CODEOWNERS Fix… Evidence \(1\)/);
    expect(await texts(".section p.muted")).toContain("No fix has been asked for here.");

    await follow(".row-action");
    await heading("Fix of has-codeowners");
    expect(await address()).toBe(`/repositories/${repository.id}/fixes/has-codeowners`);
    // This installation does not say it may write: the pull request cannot be asked for, and the page says why.
    await until(`document.querySelector(".notice-warning") !== null`, "why it cannot be proposed");
    expect(await text(".notice-warning")).toBe(
      'A pull request cannot be proposed now. The connection is not declared read-write in lanterna-rubra.yml (mode: "read-write"). The change itself can still be shown.',
    );
    expect(await texts(".page-actions button")).toEqual(["Propose fix", "Show the change first"]);
    expect(await page<boolean[]>(`[...document.querySelectorAll(".page-actions button")].map((button) => button.disabled)`)).toEqual([
      true,
      false,
    ]);
    expect(await text(".empty")).toContain("No fix has been asked for here");
    await accessible("a fix, before one is asked for");

    // The change, without delivering anything: followed while a worker makes it, without reloading.
    await view.click(".page-actions button:nth-of-type(2)");
    await until(`document.querySelector(".tag.fix-going") !== null`, "the fix, asked for");
    runs += 1;
    await estate.drive();
    await until(`document.querySelector(".tag.fix-quiet")?.textContent === "Change only"`, "the change, made");
    expect(await text(".section .facts")).toMatch(/^Asked for by admin · .* Checked on commit [0-9a-f]{10} Run run \d+$/);
    expect(await texts(".diff-file h3")).toEqual(["Added CODEOWNERS"]);
    expect(await text(".diff .section-note")).toBe("1 file: 1 line added, 0 removed.");
    // The mark, the words a screen reader is given for it, and the line. Browsers differ in the space between the first two.
    expect((await texts(".diff-line")).map((line) => line.replace(/^\+\s*added:/, "+added:"))).toEqual([
      "@@ -0,0 +1,1 @@",
      "+added: * @acme/platform",
    ]);
    expect(await count('.diff-scroll[role=region][tabindex="0"][aria-label="The change to CODEOWNERS"]')).toBe(1);
    await accessible("a fix, with its change");

    // The repository lists it.
    await view.click(".back");
    await heading("acme/observability");
    await until(`document.querySelectorAll('[aria-label="Fixes of this repository"] tbody tr').length === 1`, "the fix, listed");
    expect(await text('[aria-label="Fixes of this repository"] tbody tr')).toMatch(
      /^has-codeowners Change only — Only the change was asked for: nothing is delivered\. .* · admin$/,
    );
    await accessible("repository, with a fix");

    // Whoever may only read sees what was done and is offered nothing to do.
    // (The read-only token's page is covered with the other controls, in UI10.)
    // A recipe that is not in the catalog: said, and nothing can be asked for.
    await open(`/repositories/${repository.id}/fixes/no-such-recipe`);
    await until(`document.querySelector(".notice-warning") !== null`, "a recipe that does not exist");
    expect(await text(".notice-warning")).toBe('A pull request cannot be proposed now. The catalog has no recipe "no-such-recipe".');
    expect(await page<boolean[]>(`[...document.querySelectorAll(".page-actions button")].map((button) => button.disabled)`)).toEqual([
      true,
      true,
    ]);
  }, 60_000);

  test("UI5: recipes are listed with their compliance, and a recipe says where it fails and how it has run", async () => {
    await view.click(`nav a[href="/recipes"]`);
    await heading("Recipes");
    await until(`document.querySelectorAll("tbody tr").length === 4`, "the four recipes");
    expect(await texts("tbody tr")).toEqual([
      "Has a license has-license Critical 77.8% 2 0",
      "Runs CI has-ci High 80% 2 0",
      "Names its owners has-codeowners High 75% 1 0",
      "Has a README has-readme Medium 90% 1 0",
    ]);
    await accessible("recipes");

    await follow(`a[href="/recipes/has-license"]`);
    await heading("Has a license");
    expect(await text(".prose p")).toBe("The repository states the terms it is shared under, in a LICENSE file at its root.");
    await until(`document.querySelectorAll('[aria-label="Repositories where the recipe fails"] tbody tr').length === 2`, "where it fails");
    expect(await texts('[aria-label="Repositories where the recipe fails"] tbody th')).toEqual(["acme/billing-api", "acme/deploy-tools"]);
    expect((await texts("main > .stats .stat")).slice(0, 2)).toEqual([
      "77.8% Compliance of the repositories it is applied to",
      "2 Failing, enforced",
    ]);
    await until(`document.querySelectorAll(".section .stats .stat").length === 3`, "its health");
    expect((await texts(".section .stats .stat"))[0]).toMatch(/^0% Ended in an error 0 of \d+$/);
    expect(await count(".page-actions button")).toBe(1);
    await accessible("recipe");
  }, 60_000);

  test("UI7: exemptions say what they excuse, why, and until when", async () => {
    await view.click(`nav a[href="/exemptions"]`);
    await heading("Exemptions");
    await until(`document.querySelectorAll("tbody tr").length === 1`, "the exemption");
    const row = await text("tbody tr");
    expect(row).toContain("landing-license The agency that built it is choosing a license with legal. · GROW-112");
    expect(row).toContain("github:acme/landing");
    expect(row).toMatch(/Ends \d+ \w+ \d{4} \(in 1[12] days\)/);
    expect(row).toContain("1 result");
    await accessible("exemptions");
    await open("/exemptions?state=expired");
    await until(`document.querySelector(".empty-title")?.textContent === "No exemption matches"`, "the empty list");
  }, 60_000);

  test("UI7: runs are listed newest first, and a run shows its stages and what it counted", async () => {
    await view.click(`nav a[href="/runs"]`);
    await heading("Runs");
    await until(`document.querySelectorAll("tbody tr").length === ${runs}`, "eight daily runs and the rescan");
    // Newest first: the fix that was just shown, and before it the rescan.
    const [newest, first = ""] = await texts("tbody tr");
    expect(newest).toContain("A fix for one repository Completed admin");
    expect(first).toContain(`Run ${rescanned} Rescan of one repository Completed admin`);
    expect(await texts(".page-actions button")).toEqual(["Start an incremental run", "Start a full run"]);
    await accessible("runs");

    await follow(`a[href="/runs/${rescanned}"]`);
    await heading(`Run ${rescanned}`);
    await until(`document.querySelectorAll('[aria-label="Stages of the run"] tbody tr').length > 0`, "its stages");
    expect(await text(".lead")).toContain("Rescan of one repository · asked by admin");
    expect(await texts(".section h2")).toEqual(["Stages", "What the run counted"]);
    await accessible("run");
  }, 60_000);

  test("Z7: from the overview to the message, the evidence and the date of a failing recipe in one repository takes two clicks", async () => {
    await open("/");
    await heading("Overview");
    await follow(`[aria-label="Recipes that fail most"] a[href="/recipes/has-license"]`);
    await heading("Has a license");
    await until(`document.querySelectorAll('[aria-label="Repositories where the recipe fails"] tbody tr').length === 2`, "where it fails");
    await follow(`[aria-label="Repositories where the recipe fails"] tbody tr details summary`);
    const row = await text('[aria-label="Repositories where the recipe fails"] tbody tr');
    expect(row).toMatch(/^acme\/billing-api Failing Enforced · baseline Missing: LICENSE Evidence \(1\) .*LICENSE.* \d+ \w+ \d{4}$/);
  }, 60_000);

  test("UI7, UI8: a run that was asked for is shown waiting, followed while it runs, and shown ended — without reloading", async () => {
    await open("/runs");
    await heading("Runs");
    await view.click(".page-actions button");
    await until(`document.querySelector(".notice-success a")?.textContent.startsWith("Run ")`, "the run to be acknowledged");
    const id = Number((await text(".notice-success a")).replace("Run ", ""));
    runs += 1;
    await open(`/runs/${id}`);
    await heading(`Run ${id}`);
    await until(
      `document.querySelector("main .notice-info")?.textContent.includes("This run is waiting for its turn.")`,
      "the waiting run",
    );
    // Every page says so, not only the run's own.
    await until(
      `document.querySelector(".standing .notice-info")?.textContent.includes("A run is waiting to start")`,
      "the strip above the page",
    );
    await page(`document.querySelector("main h1").dataset.kept = "yes"`);
    await estate.drive();
    await until(`document.querySelector(".lead .tag")?.textContent === "Completed"`, "the page to follow the run to its end", 20_000);
    expect(await count("main .notice-info")).toBe(0);
    expect(await page<string>(`document.querySelector("main h1").dataset.kept`)).toBe("yes");
  }, 60_000);

  test("UI8: after a run that failed, the last good figures stay, under a notice that says so and leads to why", async () => {
    await updateControlRepo(estate.control, {
      "exemptions/bad.yml":
        "apiVersion: lanterna-rubra/v1\nkind: Exemption\nmetadata:\n  name: no-reason\nspec:\n  recipe: has-ci\n  repos: ['github:acme/landing']\n",
    });
    const failed = await estate.installation.run();
    runs += 1;
    expect(failed.status).toBe("failed");
    try {
      await open("/");
      await heading("Overview");
      await until(`document.querySelector(".standing .notice-warning")?.textContent.includes("The last run failed")`, "the notice");
      await until(`document.querySelector(".hero-value")?.textContent === "75"`, "the last good score");
      await follow(".standing .notice-warning a");
      await heading(`Run ${failed.id}`);
      await until(`document.querySelector("main .notice-error")?.textContent.includes("This run failed.")`, "the failed run");
      expect(await text("main .notice-error")).toContain("exemptions/bad.yml");
      await accessible("a failed run");
    } finally {
      await updateControlRepo(estate.control, { "exemptions/bad.yml": null });
    }
  }, 60_000);

  test("UI8: a suspended recipe and a repository without a score are said in words", async () => {
    // Given what the API would say in those states; reaching them through runs is the business of other suites.
    const db = estate.installation.db;
    const last = await db
      .selectFrom("run")
      .select(["id", "health"])
      .where("status", "in", ["completed", "failed"])
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("run")
      .set({ health: JSON.stringify({ ...(last.health as object), suspendedRecipes: ["has-ci"] }) })
      .where("id", "=", last.id)
      .execute();
    const ledger = await db.selectFrom("repository").select("id").where("name", "=", "ledger").executeTakeFirstOrThrow();
    const scored = await db
      .selectFrom("repository_score")
      .select(["score", "grade"])
      .where("repository_id", "=", ledger.id)
      .executeTakeFirstOrThrow();
    await db.updateTable("repository_score").set({ score: null, grade: null }).where("repository_id", "=", ledger.id).execute();
    try {
      await open("/recipes");
      await heading("Recipes");
      await until(
        `document.querySelector(".standing")?.textContent.includes("A recipe was suspended in the last run")`,
        "the notice above the page",
      );
      expect(await text(".standing")).toContain("after failing with errors too often: has-ci.");
      await until(
        `[...document.querySelectorAll("tbody tr")].some((row) => row.innerText.includes("has-ci") && row.innerText.includes("Suspended in the last run"))`,
        "the mark on the recipe",
      );
      await follow(`a[href="/recipes/has-ci"]`);
      await heading("Runs CI");
      await until(
        `document.querySelector("main .notice-warning")?.textContent.includes("This recipe was suspended in the last run")`,
        "the notice on the recipe",
      );

      await open(`/repositories/${ledger.id}`);
      await heading("acme/ledger");
      await until(`document.querySelector(".hero-text")?.textContent.includes("Not scored.")`, "the explanation");
      expect(await text(".hero-value")).toBe("—");
      expect(await text(".hero-label")).toBe("Not scored");
      await accessible("an unscored repository");
    } finally {
      await db
        .updateTable("run")
        .set({ health: JSON.stringify(last.health) })
        .where("id", "=", last.id)
        .execute();
      await db.updateTable("repository_score").set(scored).where("repository_id", "=", ledger.id).execute();
    }
  }, 60_000);

  test("UI9: the appearance can be chosen, is kept across a reload, and the dark one reads as well as the light", async () => {
    const settled = `document.querySelector("main h1") !== null && document.querySelector(".loading") === null`;
    await open("/");
    await heading("Overview");
    await until(`document.querySelector(".hero-value") !== null`, "the overview");
    expect(await page<string>(`getComputedStyle(document.body).backgroundColor`)).toBe("rgb(246, 247, 249)");
    await view.click('.theme button[aria-label="Dark appearance"]');
    await until(`document.documentElement.dataset.theme === "dark"`, "the dark appearance");
    expect(await page<string>(`getComputedStyle(document.body).backgroundColor`)).toBe("rgb(12, 13, 16)");
    expect(await page<string>(`document.querySelector('.theme button[aria-pressed="true"]').getAttribute("aria-label")`)).toBe(
      "Dark appearance",
    );
    try {
      // Links and buttons ease into their new colours.
      await Bun.sleep(400);
      await accessible("the overview, dark");
      // A reload is a new page: the choice was kept by the browser, not by the page.
      for (const path of ["/findings", "/repositories", "/exemptions", "/runs"]) {
        await open(path);
        await until(`${settled} && document.querySelector("main tbody tr") !== null`, `the page ${path}`);
        expect([path, await page<string>(`document.documentElement.dataset.theme`)]).toEqual([path, "dark"]);
        await accessible(`${path}, dark`);
      }
      await follow("main tbody th a");
      await until(
        `${settled} && document.querySelector(".hero-text") === null && document.querySelector("main tbody tr") !== null`,
        "a run",
      );
      await accessible("a run, dark");
    } finally {
      await view.click(`.theme button[aria-label="Follow the system's appearance"]`);
    }
    await until(`document.documentElement.dataset.theme === undefined`, "the system's appearance");
    expect(await page<string | null>(`localStorage.getItem("lr-theme")`)).toBeNull();
    expect(await page<string>(`getComputedStyle(document.body).backgroundColor`)).toBe("rgb(246, 247, 249)");
  }, 60_000);

  test("UI8: an address that is no page says so, inside the frame", async () => {
    await open("/no/such/page");
    await until(`document.querySelector(".empty-title")?.textContent === "There is no such page"`, "the not-found page");
    expect(await count("nav a")).toBe(7);
    expect(await count('nav a[aria-current="page"]')).toBe(0);
  }, 60_000);

  test("UI9: on a narrow screen nothing runs off the side; wide tables scroll inside their own frame", async () => {
    await view.resize(375, 800);
    try {
      for (const path of ["/", "/repositories", `/runs/${rescanned}`, "/findings"]) {
        await open(path);
        await until(`document.querySelector("main h1") !== null && document.querySelector(".loading") === null`, `the page ${path}`);
        expect([path, await page<boolean>("document.documentElement.scrollWidth <= document.documentElement.clientWidth")]).toEqual([
          path,
          true,
        ]);
      }
      expect(
        await page<boolean>(
          `[...document.querySelectorAll(".table-frame")].every((frame) => frame.tabIndex === 0 && frame.getAttribute("role") === "region")`,
        ),
      ).toBe(true);
    } finally {
      await view.resize(1200, 900);
    }
  }, 60_000);

  test("UI9: the check that every page passes does notice what it is there to notice", async () => {
    await open("/exemptions");
    await heading("Exemptions");
    await page(`(() => {
      const faint = document.createElement("p");
      faint.textContent = "Barely there";
      faint.style.color = "#c8c8c8";
      const nameless = document.createElement("input");
      const second = document.createElement("h1");
      second.textContent = "Another heading";
      document.querySelector("main").append(faint, nameless, second);
    })()`);
    const problems = await problemsOf();
    expect(problems.filter((problem) => problem.startsWith("contrast")).length).toBe(1);
    expect(problems.some((problem) => problem.startsWith("a control without a label"))).toBe(true);
    expect(problems).toContain("2 h1 headings");
  }, 60_000);

  test("UI9: the keyboard reaches the content first, and a new page starts at its top", async () => {
    await open("/");
    await heading("Overview");
    expect(await text("body a")).toBe("Skip to the content");
    expect(await page<string>(`document.querySelector(".skip-link").getAttribute("href")`)).toBe("#main");
    await view.click(`nav a[href="/recipes"]`);
    await heading("Recipes");
    // Focus moves with the page, so that a screen reader starts reading the new one.
    expect(await page<string>("document.activeElement.id")).toBe("main");
    expect(await page<string>("document.title")).toBe("Recipes · Lanterna Rubra");
    // The browser's own back button works: the address is the state.
    await page("history.back()");
    await heading("Overview");
  }, 60_000);

  test("AUT6: a token is made on its page, shown once, works, and is revoked there — after being asked twice", async () => {
    await view.click(`nav a[href="/tokens"]`);
    await heading("API tokens");
    await until(`document.querySelector(".empty-title")?.textContent === "No token has been made here"`, "the empty list");
    // What can be given is what the person has, without the making of tokens; reading is ticked to begin with.
    expect(await page<string[]>(`[...document.querySelectorAll("input[name=permission]")].map((box) => box.value)`)).toEqual([
      "status:read",
      "inventory:read",
      "catalog:read",
      "results:read",
      "scores:read",
      "runs:read",
      "scan:trigger",
      "audit:read",
      "fixes:read",
      "fix:propose",
      "remediation:control",
    ]);
    expect(await page<string[]>(`[...document.querySelectorAll("input[name=permission]:checked")].map((box) => box.value)`)).toEqual([
      "status:read",
      "inventory:read",
      "catalog:read",
      "results:read",
      "scores:read",
      "runs:read",
      "audit:read",
      "fixes:read",
    ]);
    // Nothing to make without a name.
    expect(await page<boolean>(`document.querySelector(".form button[type=submit]").disabled`)).toBe(true);
    await accessible("tokens, empty");

    await view.click("input[name=name]");
    await view.type("nightly report");
    await view.scrollTo("input[value='inventory:read']");
    await view.click("input[value='inventory:read']");
    await view.scrollTo(".form button[type=submit]");
    await view.click(".form button[type=submit]");
    await until(`document.querySelector(".secret code") !== null`, "the token, shown");
    const token = await text(".secret code");
    expect(token).toMatch(/^lr_[A-Za-z0-9_-]{43}$/);
    expect(await text(".notice-success strong")).toBe("The token “nightly report” was made.");
    await until(`document.querySelectorAll("main tbody tr").length === 1`, "the token in the list");
    const [row = ""] = await texts("main tbody tr");
    expect(row).toStartWith(`nightly report Ends in ${token.slice(-4)} · made by admin on `);
    expect(row).toContain("audit:read catalog:read fixes:read results:read runs:read scores:read status:read Active until ");
    expect(row).toContain("Never");
    expect(row).not.toContain("inventory:read");
    // The form is ready for the next one.
    expect(await page<string>(`document.querySelector("input[name=name]").value`)).toBe("");
    await accessible("tokens, one made");

    // It works, for what it was given.
    const asToken = (path: string) => fetch(`${estate.url}/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } });
    expect((await asToken("/runs")).status).toBe(200);
    expect((await asToken("/repositories")).status).toBe(403);

    // Leaving the page and coming back: the token is not shown again, and it has been used.
    await open("/tokens");
    await heading("API tokens");
    await until(`document.querySelectorAll("main tbody tr").length === 1`, "the token in the list");
    expect(await count(".secret")).toBe(0);
    expect(await page<string>("document.body.innerHTML")).not.toContain(token);
    expect((await texts("main tbody tr"))[0]).not.toContain("Never");

    // Revoking asks once more, and can be backed out of.
    await view.scrollTo("main tbody .actions button");
    await view.click("main tbody .actions button");
    await until(`document.querySelectorAll("main tbody .actions button").length === 2`, "the question");
    expect(await texts("main tbody .actions button")).toEqual(["Revoke it now", "Keep it"]);
    await view.click("main tbody .actions button:last-child");
    await until(`document.querySelectorAll("main tbody .actions button").length === 1`, "the question withdrawn");
    expect((await asToken("/runs")).status).toBe(200);
    await view.click("main tbody .actions button");
    await until(`document.querySelectorAll("main tbody .actions button").length === 2`, "the question");
    await view.click("main tbody .actions button");
    await until(`document.querySelector("main tbody .tag")?.textContent === "Revoked"`, "the token, revoked");
    expect(await count("main tbody .actions button")).toBe(0);
    expect((await texts("main tbody tr"))[0]).toContain(" by admin");
    expect((await asToken("/runs")).status).toBe(401);
    await accessible("tokens, one revoked");
  }, 60_000);

  test("UI10: signing out ends the session; someone who may only read is offered nothing they may not do", async () => {
    await view.click(".who button");
    await until(`document.querySelector("input[name=token]") !== null`, "the sign-in page");
    expect((await get("/api/v1/session")).status).toBe(401);
    expect(await estate.installation.db.selectFrom("session").select("id_hash").execute()).toEqual([]);

    await signIn(estate.readOnlyToken);
    await heading("Overview");
    expect(await text(".who-name")).toBe("viewer");
    // Not the page of what they may not do, nor the way to it.
    expect(await count(`nav a[href="/tokens"]`)).toBe(0);
    await open("/tokens");
    await until(`document.querySelector(".empty-title")?.textContent === "There is no such page"`, "the not-found page");
    await open("/runs");
    await heading("Runs");
    await until(`document.querySelectorAll("tbody tr").length === ${runs}`, "the runs");
    expect(await count(".page-actions button")).toBe(0);
    await open("/recipes/has-license");
    await heading("Has a license");
    expect(await count(".page-actions button")).toBe(0);
    // Not offering is a courtesy; the refusal is the server's.
    const refused = await page<{ status: number; code: string }>(
      `fetch("/api/v1/runs", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then(async (response) => ({ status: response.status, code: (await response.json()).error.code }))`,
    );
    expect(refused).toEqual({ status: 403, code: "forbidden" });
  }, 60_000);

  test("UI10: when the session ends under an open page, the next thing asked for leads back to the way in — and then on", async () => {
    await estate.installation.db.deleteFrom("session").execute();
    await view.click(`nav a[href="/exemptions"]`);
    await until(`document.querySelector("input[name=token]") !== null`, "the sign-in page");
    expect(await address()).toBe("/exemptions");
    await signIn(estate.readOnlyToken);
    await heading("Exemptions");
  }, 60_000);

  test("UI8: an installation in which nothing has run yet says so on every page, and breaks on none", async () => {
    const control = await writeControlRepo({
      "lanterna-rubra.yml": configYaml("catalog:\n  standard: false\nschedule:\n  cron: '0 3 29 2 *'\n"),
    });
    const fresh = await testInstallation({
      control,
      kit: providerKit({ main: new MemoryProvider("acme", { repositories: [{ name: "api", files: { "README.md": "# api" } }] }) }),
    });
    const token = randomUUID();
    const app = createApp({ db: fresh.db, log: fresh.log, api: { tokens: [{ name: "admin", token }] }, ui: estate.ui });
    const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
    try {
      await view.navigate(`http://127.0.0.1:${http.port}/`);
      await signIn(token);
      await heading("Overview");
      await until(
        `document.querySelector(".standing .notice-info")?.textContent.includes("Nothing has been evaluated yet.")`,
        "the notice",
      );
      await until(`document.querySelector("main .empty-title")?.textContent === "Nothing has been evaluated yet"`, "the empty overview");
      await accessible("an empty overview");
      for (const [path, title] of [
        ["/repositories", "No repository matches"],
        ["/recipes", "There are no recipes yet"],
        ["/findings", "There are no open findings"],
        ["/exemptions", "There are no exemptions"],
        ["/runs", "There has been no run yet"],
      ] as const) {
        await view.click(`nav a[href="${path}"]`);
        await until(`document.querySelector("main .empty-title")?.textContent === ${JSON.stringify(title)}`, `the empty page ${path}`);
        expect([path, await count("main [role=alert]")]).toEqual([path, 0]);
      }
    } finally {
      await http.stop(true);
      await fresh.close();
      await rm(control, { recursive: true, force: true });
    }
  }, 120_000);
});
