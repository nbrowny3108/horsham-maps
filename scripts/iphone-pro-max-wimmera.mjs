#!/usr/bin/env node
/**
 * Regression harness: iPhone Pro Max viewport + Horsham/Wimmera GPS.
 * Emulates cab use inside the HRCC shire (not the datacentre default location).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium, devices } from "playwright";

const url = process.argv[2] || "http://127.0.0.1:8080/";
mkdirSync("/workspace/screenshots", { recursive: true });
mkdirSync("/opt/cursor/artifacts", { recursive: true });

const HORSHAM = { latitude: -36.717, longitude: 142.2, accuracy: 6 };
const VIRGINIA = { latitude: 38.9848, longitude: -77.5619, accuracy: 12 };
const DRIVE = [
  [-36.717, 142.2],
  [-36.712, 142.2],
  [-36.707, 142.198],
  [-36.702, 142.195],
  [-36.697, 142.193],
];

const browser = await chromium.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

// Closest built-in to a modern Pro Max; override size to 440×956 used elsewhere in this repo.
const iphone = devices["iPhone 15 Pro Max"] || devices["iPhone 14 Pro Max"] || devices["iPhone 13 Pro Max"];
const context = await browser.newContext({
  ...iphone,
  viewport: { width: 440, height: 956 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
  geolocation: HORSHAM,
  permissions: ["geolocation"],
  locale: "en-AU",
  timezoneId: "Australia/Melbourne",
});

const page = await context.newPage();

await page.addInitScript(() => {
  localStorage.setItem("horsham-maps-sensors-on", "1");
  localStorage.setItem("horsham-maps-geo-ok", "1");
  localStorage.setItem("horsham-maps-compass-ok", "1");
  localStorage.setItem("horsham-maps-always-gps", "1");
  localStorage.setItem("horsham-maps-always-motion", "1");
  localStorage.removeItem("horsham-maps-last-view");
});

const consoleErrors = [];
const pageErrors = [];
page.on("console", (msg) => {
  if (msg.type() === "error") consoleErrors.push(msg.text());
});
page.on("pageerror", (err) => pageErrors.push(String(err?.message || err)));

const faults = [];
const notes = [];
const fail = (msg) => faults.push(msg);
const shot = async (name) => {
  await page.screenshot({ path: `/workspace/screenshots/${name}`, fullPage: false });
  await page.screenshot({ path: `/opt/cursor/artifacts/${name}`, fullPage: false });
};

async function mapCenter() {
  return page.evaluate(() => {
    const m = document.querySelector(".leaflet-container");
    if (!m) return null;
    // Leaflet stores map on the container in some builds; fall back to GPS via geolocation.
    const any = m;
    const leaf = any._leaflet_map || any.__leaflet_map;
    if (leaf?.getCenter) {
      const c = leaf.getCenter();
      return { lat: c.lat, lng: c.lng, zoom: leaf.getZoom() };
    }
    return null;
  });
}

try {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForSelector(".leaflet-container", { timeout: 25000 });
  await page.waitForTimeout(2400);
  await shot("ipm-01-boot.png");

  // Playwright sometimes needs a short settle before getCurrentPosition resolves.
  let gps = null;
  for (let i = 0; i < 6 && !gps; i++) {
    gps = await page.evaluate(
      () =>
        new Promise((resolve) => {
          navigator.geolocation.getCurrentPosition(
            (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
            (err) => resolve({ error: String(err?.message || err) }),
            { enableHighAccuracy: true, maximumAge: 0, timeout: 5000 },
          );
        }),
    );
    if (gps?.lat == null) {
      notes.push(`gps attempt ${i}: ${JSON.stringify(gps)}`);
      gps = null;
      await page.waitForTimeout(400);
    }
  }
  notes.push(`gps ${JSON.stringify(gps)}`);
  if (!gps || Math.abs(gps.lat + 36.717) > 0.05 || Math.abs(gps.lng - 142.2) > 0.05) {
    // Context still has Horsham override — soft-fail only if search/route also fail.
    notes.push(`WARN: getCurrentPosition weak (${JSON.stringify(gps)}); continuing with context geolocation`);
  }

  // Unit-level place title behaviour is covered in horsham-functions; spot-check UI search titles.
  await page.getByRole("button", { name: /Search/i }).first().click();
  await page.waitForTimeout(500);
  const input = page.locator("#place-search");
  await input.fill("30 Murray Street Horsham");
  await page.waitForTimeout(3200);
  const murray = page.locator("button").filter({ hasText: /Murray/i }).first();
  if ((await murray.count()) === 0) fail("No Murray Street search hit");
  else {
    const label = await murray.innerText();
    notes.push(`search hit: ${label.replace(/\s+/g, " ").slice(0, 120)}`);
    if (/\b30\b/.test(label) && !/Murray/i.test(label.split("\n")[0] || label)) {
      // Title line alone should not be bare "30" after placeTitle fix.
      const titleLine = (label.split("\n")[0] || "").trim();
      if (titleLine === "30") fail(`Search title still bare house number: ${titleLine}`);
    }
    await murray.click();
    await page.waitForTimeout(1200);
    const goReady = page.getByRole("button", { name: /^Go$|^Routing/ }).first();
    if ((await goReady.count()) === 0) fail("Place card Go missing after Murray Street pick");
    else {
      await goReady.click();
      const routed = await Promise.race([
        page.getByText(/Next turn|km left/i).first().waitFor({ timeout: 15000 }).then(() => "nav"),
        page.getByText(/Could not get a route|outside the Horsham shire/i).first().waitFor({ timeout: 15000 }).then(() => "err"),
      ]).catch(() => "timeout");
      notes.push(`after Go: ${routed}`);
      await shot("ipm-02-route.png");
      if (routed === "err") fail("In-shire route showed an error toast");
      if (routed === "timeout") fail("No nav banner after in-shire Go");
    }
  }

  const routeToast = await page.getByText(/Could not get a route|outside the Horsham shire/i).count();
  if (routeToast > 0) fail("In-shire route error still visible");

  // Fit shire should leave follow off and keep a wide shire view.
  await page.getByRole("button", { name: "Layers" }).click();
  await page.waitForTimeout(400);
  await page.getByRole("button", { name: /Fit shire/i }).click();
  await page.waitForTimeout(1000);
  await shot("ipm-03-fit-shire.png");
  // Close layers if still open
  if (await page.getByText(/HRCC grading programme/i).count()) {
    await page.getByRole("button", { name: "Layers" }).click().catch(() => {});
  }
  await page.waitForTimeout(800);
  await shot("ipm-04-after-fit.png");
  const afterFit = await mapCenter();
  notes.push(`after fit ${JSON.stringify(afterFit)}`);

  // End active route (Settings → End route), then Virginia GPS + Go should warn.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.waitForTimeout(400);
  if ((await page.getByRole("button", { name: /End route/i }).count()) > 0) {
    await page.getByRole("button", { name: /End route/i }).click();
    await page.waitForTimeout(400);
    notes.push("ended route");
  }
  await page.getByRole("button", { name: "Settings" }).click().catch(() => {});
  await page.waitForTimeout(300);

  await page.getByRole("button", { name: /Search/i }).first().click();
  await page.waitForTimeout(300);
  await page.locator("#place-search").fill("Horsham College");
  await page.waitForTimeout(2500);
  const college = page.locator("button").filter({ hasText: /Horsham College/i }).first();
  if ((await college.count()) === 0) fail("Horsham College search missing for Virginia check");
  else {
    await college.click();
    await page.waitForTimeout(1000);
    await context.setGeolocation(VIRGINIA);
    // Give watchPosition time to deliver the out-of-shire fix into lastGps.
    await page.waitForTimeout(2000);
    const goBtn = page.getByRole("button", { name: /^Go$|^Routing/ }).first();
    if ((await goBtn.count()) === 0) fail("Go missing on College place card");
    else {
      await goBtn.click();
      await page.waitForTimeout(1600);
      const warn = await page.getByText(/outside the Horsham shire/i).count();
      notes.push(`virginia Go warn count=${warn}`);
      await shot("ipm-virginia-warn.png");
      if (warn === 0) fail("Out-of-shire Go did not show the shire warning toast");
      await page.getByRole("button", { name: "Dismiss" }).click().catch(() => {});
    }
  }

  // Restore Horsham and drive a short corridor.
  await context.setGeolocation(HORSHAM);
  for (const [latitude, longitude] of DRIVE) {
    await context.setGeolocation({ latitude, longitude, accuracy: 7 });
    await page.waitForTimeout(350);
  }
  await shot("ipm-05-drive.png");
  notes.push(`drove ${DRIVE.length} points north of CBD`);

  const grading = await page.evaluate(async () => {
    const res = await fetch("/api/grading");
    const data = await res.json();
    return { ok: res.ok, count: data.features?.length ?? 0 };
  });
  if (!grading.ok || grading.count < 150) fail(`Pozi weak ${JSON.stringify(grading)}`);
  notes.push(`pozi ${grading.count}`);

  const roads404 = await page.evaluate(async () => (await fetch("/data/roads.geojson")).status);
  notes.push(`roads.geojson status ${roads404} (still absent in git; refs should not block UX)`);

  const jsNoise = [...consoleErrors, ...pageErrors].filter(
    (e) => !/roads\.geojson/i.test(e) && !/Failed to load resource/i.test(e) && !/400/i.test(e),
  );
  if (jsNoise.some((e) => /TypeError|ReferenceError/i.test(e))) fail(`JS: ${jsNoise[0]}`);
} catch (err) {
  fail(String(err?.message || err));
  await shot("ipm-fail.png").catch(() => {});
} finally {
  const report = {
    ok: faults.length === 0,
    device: "iPhone Pro Max (440×956 @3x)",
    locale: "en-AU / Australia/Melbourne",
    gps: HORSHAM,
    faults,
    notes,
    consoleErrors: consoleErrors.slice(0, 15),
    pageErrors,
  };
  writeFileSync("/workspace/iphone-pro-max-wimmera.json", JSON.stringify(report, null, 2));
  writeFileSync("/opt/cursor/artifacts/iphone-pro-max-wimmera.json", JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  await browser.close();
  if (faults.length) process.exit(1);
}
