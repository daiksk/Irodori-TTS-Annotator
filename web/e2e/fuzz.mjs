import { chromium } from "playwright-core";
const seed0 = Number(process.argv[2] ?? 1);
let s = seed0;
const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: Number(process.env.W ?? 1280), height: Number(process.env.H ?? 800) } });
page.on("pageerror", (e) => console.log("pageerror", e.message));
if (process.env.HIDE) await page.addInitScript(() => localStorage.setItem("irodori-annotator:ui", JSON.stringify({ state: { hideTags: true, tab: "generate" }, version: 1 })));
await page.goto("http://localhost:5199/");
await page.waitForSelector(".cm-content");
await page.waitForTimeout(1200);
await page.click(".cm-content");
const keys = ["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Shift+ArrowLeft","Shift+ArrowRight","Shift+ArrowUp","Home","End","Backspace","Delete","Enter","Control+z","Control+y","Control+Enter","Alt+1","Alt+2","Alt+3","Alt+4","Alt+5","Alt+6","Alt+7","Alt+0","Escape","Control+a","Control+Home","Control+End","Tab"];
const texts = ["[","<","so","ね","。","]",", ",">","/","[soft br","<so","a"];
const log = [];
for (let i = 0; i < 400; i++) {
  const r = rnd();
  let op;
  if (r < 0.5) op = ["key", pick(keys)]; else if (r < 0.85) op = ["type", pick(texts)]; else if (r < 0.9) op = ["hide"]; else if (r < 0.94) op = ["move"]; else if (r < 0.97) op = ["gen"]; else op = ["tagmark"];
  log.push(op.join(":"));
  try {
    if (op[0] === "key") await page.keyboard.press(op[1]);
    else if (op[0] === "type") await page.keyboard.type(op[1]);
    else if (op[0] === "move") { await page.mouse.move(100 + rnd() * 700, 120 + rnd() * 400); await page.waitForTimeout(150); }
    else if (op[0] === "gen") await page.click("text=全文を生成", { timeout: 1000 });
    else if (op[0] === "hide") await page.click("text=タグを隠す", { timeout: 2000 });
    else { const m = page.locator(".cm-tagmark").first(); if (await m.count()) await m.click({ timeout: 1000 }); }
  } catch (e) { console.log("op error", op, String(e).slice(0, 80)); }
  const r2 = await Promise.race([page.evaluate(() => 1), new Promise((r) => setTimeout(() => r("HANG"), 4000))]);
  if (r2 === "HANG") { console.log("HANG at", i, "last ops:", log.slice(-12)); process.exit(2); }
}
console.log("seed", seed0, "ok");
await browser.close();
