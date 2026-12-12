// スモークテスト：dev:mock を起動し、ヘッドレスの Chrome（インストール済み）で主要な操作を通す。
// 実行：npm run e2e   スクリーンショット：../data/e2e/（Git 管理外）
import { spawn, execSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

if (process.argv.includes("--real")) {
  // 実バックエンドに向けた通し確認は real.mjs
  await import("./real.mjs");
  await new Promise(() => {}); // real.mjs が exit する
}
const PORT = 5197;
const BASE = `http://127.0.0.1:${PORT}/`;
const SHOTS = fileURLToPath(new URL("../../data/e2e/", import.meta.url));
mkdirSync(SHOTS, { recursive: true });

const server = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--mode", "mock", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"], { stdio: process.env.DEBUG ? "inherit" : "ignore" });
const stopServer = () => {
  try {
    if (process.platform === "win32") execSync(`taskkill /pid ${server.pid} /t /f`, { stdio: process.env.DEBUG ? "inherit" : "ignore" });
    else server.kill();
  } catch {}
};
let browser;
const fail = async (msg) => {
  console.log("NG:", msg);
  await browser?.close().catch(() => {});
  stopServer();
  process.exit(1);
};
process.on("uncaughtException", (e) => { console.log(e); stopServer(); process.exit(1); });
for (let i = 0; ; i++) {
  try {
    if ((await fetch(BASE)).ok) break;
  } catch {}
  if (i > 60) await fail("dev サーバーが起動しません");
  await new Promise((r) => setTimeout(r, 500));
}

browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1360, height: 820 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(BASE);
await page.waitForSelector(".cm-content .cm-tag");
await page.waitForTimeout(1200); // 辞書の読み込み待ち

let n = 0;
const doc = () => page.evaluate(() => [...document.querySelectorAll(".cm-content .cm-line")].map((l) => (l.querySelector(".cm-placeholder") ? "" : l.textContent).replaceAll("💡", "")).join("\n"));
const shot = (name) => page.screenshot({ path: `${SHOTS}/${String(++n).padStart(2, "0")}-${name}.png` });
const check = async (name, cond) => {
  const alive = await Promise.race([page.evaluate(() => 1), new Promise((r) => setTimeout(() => r(0), 3000))]);
  if (!alive) await fail(`${name}：ページが固まりました`);
  const ok = typeof cond === "function" ? await cond() : cond;
  console.log(ok ? "OK:" : "NG:", name);
  if (!ok) {
    await shot("failed-" + name.replace(/\W+/g, "_"));
    await fail(name);
  }
};
const count = (sel) => page.locator(sel).count();

// 1. 初期表示と色分け
await check("初期表示：話し方タグの色分け", async () => (await count(".cm-tag-delivery")) >= 3);
await check("初期表示：区間タグの帯", async () => (await count(".cm-sb-soft")) >= 1 && (await count(".cm-sc-emphasis.cm-sc-open")) === 1);
await check("状態表示に文字数", async () => /文字\s*\d+/.test(await page.locator(".statusbar").innerText()));
await shot("initial");

// 2. 補完と確定
await page.click(".cm-content");
await page.keyboard.press("Control+End");
await page.keyboard.press("Enter");
await page.keyboard.type("[soft br");
await page.waitForSelector(".cm-tooltip-autocomplete li");
await check("補完：候補に日本語訳と種類", async () => (await count(".cm-tooltip-autocomplete .cm-cand-kind")) > 0);
await shot("completion");
await page.keyboard.press("ArrowDown");
await page.keyboard.press("Enter");
await page.keyboard.press("End");
await check("補完：確定でタグが入る", async () => /\[soft br[a-z ]+\]$/.test(await doc()));
await check("`[` を打つと `]` も入る", async () => {
  await page.keyboard.type("[");
  const t = await doc();
  await page.keyboard.press("Backspace");
  return t.endsWith("[]") && !(await doc()).endsWith("[");
});

// 3. 区間タグ
await page.keyboard.type("ねえ、こっちに来て。");
for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowLeft");
await page.waitForSelector(".cm-scopebar");
await shot("toolbar");
await page.keyboard.press("Alt+2");
await check("Alt+2：選択範囲を whisper で囲む", async () => (await doc()).endsWith("こっ<whisper>ちに来て。</whisper>"));
await page.keyboard.press("Control+z");
await check("Alt+2 は 1 回の取り消しで戻る", async () => (await doc()).endsWith("ねえ、こっちに来て。"));
await page.keyboard.press("Control+y");
// 区間タグを選ぶと「種類」の切り替えになる
await page.locator(".cm-content .cm-sc-open", { hasText: "whisper" }).dblclick();
await check("開きタグの選択でツールバーが種類変更になる", async () => (await page.locator(".cm-scopebar-label").innerText()) === "種類");
await page.locator(".cm-scopebar-btn", { hasText: /^slow$/ }).click();
await check("種類変更：開き・閉じが揃って変わる", async () => (await doc()).endsWith("<slow>ちに来て。</slow>"));
await page.keyboard.press("Control+z");
await check("種類変更は 1 回の取り消しで戻る", async () => (await doc()).endsWith("<whisper>ちに来て。</whisper>"));
await page.keyboard.press("End");
await page.keyboard.press("ArrowLeft");
await page.keyboard.press("Alt+0");
await check("Alt+0：最も内側の区間を外す", async () => (await doc()).endsWith("こっちに来て。"));
await page.keyboard.press("Control+z");
for (const k of ["1", "3", "4", "5", "6", "7"]) {
  await page.keyboard.press("Control+a");
  await page.keyboard.press(`Alt+${k}`);
}
await check("Alt+1〜7 が通る（Alt+2 以外）", async () => /<stress>/.test(await doc()));
await page.keyboard.press("Control+z", { delay: 0 });
for (let i = 0; i < 5; i++) await page.keyboard.press("Control+z");

// 4. 検査
await page.keyboard.press("Control+End");
await page.keyboard.type("<soft>閉じ忘れ");
await page.waitForSelector(".cm-lintRange-warning", { timeout: 3000 });
await check("検査：unclosed_scope が出て、状態表示に反映", async () => /警告\s*[1-9]/.test(await page.locator(".statusbar").innerText()));
await page.locator(".cm-lintRange-warning").first().hover();
await page.waitForSelector(".cm-diagnosticAction");
await shot("lint");
await page.locator(".cm-diagnosticAction").first().click();
await check("検査：クイックフィックスで閉じタグが入る", async () => (await doc()).endsWith("<soft>閉じ忘れ</soft>"));
await page.keyboard.press("Control+z");
await check("クイックフィックスは 1 回の取り消しで戻る", async () => (await doc()).endsWith("<soft>閉じ忘れ"));

// 5. タグを隠す
await page.click("text=タグを隠す");
await check("タグを隠す：印に畳まれる", async () => (await count(".cm-tagmark")) >= 5 && (await count(".cm-tag")) === 0);
await page.locator(".cm-tagmark").first().hover();
await shot("hidden");
await page.keyboard.type("あ");
await page.keyboard.press("Control+z");
await check("隠したままで編集と取り消しができる", async () => (await doc()).endsWith("閉じ忘れ"));
await page.click("text=タグを隠す");
await check("タグを隠す：戻せる", async () => (await count(".cm-tagmark")) === 0 && (await count(".cm-tag")) >= 5);

// 5.5 M2：日本語のタグ
await page.keyboard.press("Control+End");
await page.keyboard.press("Enter");
await page.keyboard.type("[照れくさそうに");
await page.waitForSelector(".cm-tooltip-autocomplete li", { timeout: 4000 });
await check("日本語の補完：意味検索の候補が出る", async () => (await count(".cm-tooltip-autocomplete li")) > 0);
await shot("ja-completion");
await page.keyboard.press("Enter");
await check("日本語の補完：確定で英語の記述に置き換わる", async () => /\[[a-z][a-z ,-]*\]$/.test(await doc()));
await page.keyboard.press("Control+z");
await check("日本語の補完の確定は 1 回の取り消しで戻る", async () => /照れくさそうに/.test(await doc()));
await page.keyboard.press("Escape");
await page.keyboard.press("Control+a");
await page.keyboard.press("Delete");
await page.keyboard.type("[小さく, ため息");
await page.keyboard.press("Escape");
await check("日本語のタグに電球が付く", async () => (await count(".cm-bulb")) === 1 && (await count(".cm-tag-ja")) >= 1);
await page.keyboard.press("Control+.");
await page.waitForSelector(".popup .cand");
await check("Ctrl+. で候補のポップアップ（節ごと）が開く", async () => (await count(".popup-clause")) === 2);
await shot("ja-popup");
await page.keyboard.press("ArrowDown");
await page.keyboard.press("Space");
await page.keyboard.press("Enter");
await check("キーボードだけで置換できる（選ばなかった節は残る）", async () => {
  const t = await doc();
  return /^\[[a-z][a-z ,-]*, ため息\]$/.test(t) || /^\[[a-z][a-z ,-]*\]$/.test(t);
});
await check("置換後にポップアップが閉じる", async () => (await count(".popup")) === 0);
await page.keyboard.press("Control+z");
await check("置換は 1 回の取り消しで戻る", async () => (await doc()) === "[小さく, ため息]");
await page.locator(".cm-bulb").click();
await page.waitForSelector(".popup .cand");
await page.keyboard.press("Escape");
await check("電球のクリックで開き、Esc で閉じる", async () => (await count(".popup")) === 0);
await page.keyboard.press("Control+a");
await page.keyboard.press("Delete");
await page.keyboard.type("[bashfull");
await page.keyboard.press("Escape");
await page.waitForSelector(".cm-lintRange-info", { timeout: 3000 });
await page.locator(".cm-lintRange-info").first().hover();
await page.waitForSelector(".cm-diagnosticAction");
await check("未収録の記述：近い記述への置換が出る", async () => (await page.locator(".cm-diagnosticAction").allInnerTexts()).some((t) => /bashful/.test(t)));
await page.locator(".cm-diagnosticAction", { hasText: /→ bashful$/ }).first().click();
await check("近い記述に置き換わる", async () => (await doc()) === "[bashful]");
await page.keyboard.press("Control+a");
await page.keyboard.press("Delete");

// 提案タブ
await page.click(".tab >> text=提案");
await page.fill(".suggest textarea", "照れくさそうに");
await page.waitForSelector(".suggest .cand", { timeout: 4000 });
await shot("suggest-tab");
await page.locator(".suggest .cand").first().click();
await check("提案タブ：選ぶと挿入するタグができる", async () => (await count(".preview-tags code")) === 1);
await page.click("text=カーソル位置に挿入");
await check("提案タブ：カーソル位置に挿入", async () => /^\[[a-z][a-z ,-]*\]$/.test(await doc()));
await page.keyboard.press("Control+z");
await check("挿入は 1 回の取り消しで戻る", async () => (await doc()) === "");
await page.click("text=LLM で組み立て");
await page.waitForSelector(".proposal", { timeout: 5000 });
await check("LLM で組み立て：案が出る（辞書にない記述の印つき）", async () => (await count(".proposal")) === 2 && (await count(".pd.unknown")) === 1);
await page.locator(".proposal >> nth=0").locator("text=カーソル位置に挿入").click();
await check("案の挿入", async () => /^\[.+\]$/.test(await doc()));
await page.keyboard.press("Control+z");
await page.fill(".suggest textarea", "拒否されるお題");
await page.click("text=LLM で組み立て");
await page.waitForSelector(".compose .error", { timeout: 5000 });
await check("LLM の拒否は種類つきで表示", async () => /断られました/.test(await page.locator(".compose .error").innerText()));
await shot("suggest-error");
await page.fill(".suggest textarea", "");
await page.click(".tab >> text=生成");
await page.click(".cm-content");
await page.keyboard.type("[calm]" + "今日は、いい天気ですね。散歩に行きましょうか。".repeat(8));

// 5.9 M3：自動タグ付け（モックは SSE で plan → chunk（間をあけて）→ done）
{
  const setDoc = async (lines) => {
    await page.click(".cm-content");
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Delete");
    for (let i = 0; i < lines.length; i++) {
      await page.keyboard.insertText(lines[i]);
      if (i < lines.length - 1) await page.keyboard.press("Enter");
    }
    await page.keyboard.press("Control+Home");
  };
  const rem = async () => ((await count(".autotag-remaining b")) ? Number(await page.locator(".autotag-remaining b").innerText()) : 0);
  const finished = () => page.waitForSelector('.autotag-bar[data-phase="finished"]', { timeout: 12000 });
  const activeId = () => page.evaluate(() => document.querySelector(".cm-ap.is-active")?.getAttribute("data-id") ?? null);
  const L3 = ["今日は、いい天気ですね。散歩に行きましょうか。", "公園には、猫がいます。", "夕方には、雨が降るそうです。"];
  const AT3 = L3.join("\n");

  // 起動と進捗
  await setDoc(L3);
  await check("自動タグ付け：ツールバーのボタンが全文を対象にする表示", async () => /全文/.test(await page.locator(".autotag-run").innerText()));
  await page.click(".autotag-run");
  await page.waitForSelector(".autotag-cells .cell");
  await check("進捗：実行中の帯に中断ボタンとチャンク数", async () => (await count(".autotag-bar >> text=中断")) === 1 && (await count(".autotag-cells .cell")) === 3);
  await page.waitForSelector(".cm-ap", { timeout: 6000 });
  await check("終わったチャンクから仮表示（全部終わるのを待たない）", async () => (await page.locator(".autotag-bar").getAttribute("data-phase")) === "running" && (await count(".cm-ap")) >= 1);
  await check("実行中の進捗の文言と経過時間", async () => /チャンク \d \/ 3 完了/.test(await page.locator(".autotag-status").innerText()) && /\d+\.\d 秒/.test(await page.locator(".autotag-time").innerText()));
  await shot("autotag-running");
  await finished();
  await check("完了：3 チャンクとも ok", async () => (await count(".autotag-cells .cell.ok")) === 3);
  const total = await rem();
  await check("提案の件数が仮表示の数と一致する", async () => total >= 4 && (await count(".cm-ap")) === total);
  await check("仮表示は文書を変えない", async () => (await doc()) === AT3);
  await check("仮タグに話し方の色が付く", async () => (await count(".cm-ap-delivery")) >= 3);
  await shot("autotag-review");

  // Tab / Shift+Tab / Enter / Delete
  await page.keyboard.press("Tab");
  const a1 = await activeId();
  await page.keyboard.press("Tab");
  const a2 = await activeId();
  await check("Tab：次の提案へ移る", async () => a1 !== null && a2 !== null && a1 !== a2);
  await page.keyboard.press("Shift+Tab");
  await check("Shift+Tab：前の提案へ戻る", async () => (await activeId()) === a1);
  await shot("autotag-active");
  await page.keyboard.press("Enter");
  await check("Enter：1 件採用（文書が変わり、残りが 1 減る）", async () => (await doc()) !== AT3 && (await rem()) === total - 1);
  await check("採用すると次の提案が選ばれる", async () => (await activeId()) !== null);
  await page.keyboard.press("Control+z");
  await check("1 件の採用は 1 回の取り消しで戻る", async () => (await doc()) === AT3);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Delete");
  await check("Delete：選んでいる提案を棄却（文書は変わらない）", async () => (await doc()) === AT3 && (await rem()) === total - 2);
  await page.locator(".cm-ap:not(.cm-ap-ctl)").first().hover();
  await check("マウスを置くと採否のボタンが出る", async () => (await page.locator(".cm-ap:hover .cm-ap-ok").isVisible()) && (await page.locator(".cm-ap:hover .cm-ap-no").isVisible()));
  await shot("autotag-hover");
  await page.locator(".cm-ap:hover .cm-ap-ok").click();
  await check("ホバーのボタンで採用", async () => (await doc()) !== AT3 && (await rem()) === total - 3);
  await page.keyboard.press("Control+z");
  await check("ホバー採用も 1 回の取り消しで戻る", async () => (await doc()) === AT3);

  // 確認中の編集：位置が追従し、削られた提案は捨てる
  const before = await rem();
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("あ");
  await check("確認中に編集しても提案は残る", async () => (await rem()) === before && (await count(".cm-ap")) === before);
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
  await page.keyboard.press("Delete");
  await check("提案の位置が削られたらその提案は捨てる", async () => (await rem()) < before && (await rem()) > 0);
  await page.keyboard.press("Control+z");

  // すべて採用 → 1 回の取り消し
  const beforeAll = await doc();
  await page.click(".autotag-bar >> text=すべて採用");
  await check("すべて採用：全部が文書に入る", async () => (await count(".cm-ap")) === 0 && /\[soft inhalation\]/.test(await doc()) && (await doc()) !== beforeAll);
  await shot("autotag-accepted");
  await page.keyboard.press("Control+z");
  await check("すべて採用は 1 回の取り消しで全部戻る", async () => (await doc()) === beforeAll);
  await page.keyboard.press("Control+y");
  await page.keyboard.press("Control+z");
  await page.waitForSelector(".autotag-bar", { state: "detached", timeout: 6000 });
  await check("0 件になったら確認を終える（帯が閉じる）", async () => (await count(".autotag-bar")) === 0);

  // 中断と Esc
  await page.click(".cm-content");
  await page.keyboard.press("Control+Home");
  await page.click(".autotag-run");
  await page.waitForSelector(".cm-ap", { timeout: 6000 });
  await page.click(".autotag-bar >> text=中断");
  await check("中断：中断した表示になり、届いた分は確認できる", async () => /中断しました/.test(await page.locator(".autotag-status").innerText()) && (await rem()) >= 1);
  const afterAbort = await count(".cm-ap");
  await page.waitForTimeout(1600);
  await check("中断後はチャンクが増えない", async () => (await count(".cm-ap")) === afterAbort && (await count(".autotag-cells .cell.pending")) >= 1);
  await shot("autotag-aborted");
  await page.keyboard.press("Escape");
  await check("Esc：残りを棄却して確認を終える（文書は変わらない）", async () => (await count(".cm-ap")) === 0 && (await count(".autotag-bar")) === 0 && (await doc()) === AT3);

  // 失敗したチャンクのやり直し
  await setDoc(["今日は、いい天気ですね。", "失敗する話です。", "夕方には、雨が降るそうです。"]);
  await page.click(".autotag-run");
  await finished();
  await check("失敗したチャンクが理由つきで出る", async () => (await count(".autotag-fail")) === 1 && /書き換え/.test(await page.locator(".autotag-fail .fail-why").innerText()) && (await count(".autotag-cells .cell.failed")) === 1);
  await shot("autotag-failed");
  await page.click(".autotag-fail >> text=このチャンクだけやり直す");
  await page.waitForFunction(() => !document.querySelector(".autotag-fail button:disabled"), null, { timeout: 8000 });
  await check("同じ本文でやり直しても失敗は残る", async () => (await count(".autotag-fail")) === 1);
  const beforeRetry = await count(".cm-ap");
  await page.click(".cm-content");
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Home");
  await page.keyboard.press("Delete");
  await page.keyboard.press("Delete");
  await page.click(".autotag-fail >> text=このチャンクだけやり直す");
  await page.waitForSelector(".autotag-fail", { state: "detached", timeout: 8000 });
  await check("本文を直してやり直すと、そのチャンクの提案が加わる", async () => (await count(".cm-ap")) > beforeRetry && (await count(".autotag-cells .cell.ok")) === 3);
  await page.click(".autotag-bar >> text=すべて採用");
  await check("やり直しの提案も採用できる", async () => (await count(".cm-ap")) === 0 && /^\[.+\]する話です。$/m.test(await doc()));

  // 付け直し（既存のタグを消す提案）とオプションの保存
  await page.click(".autotag-opt");
  await page.waitForSelector(".autotag-menu");
  await shot("autotag-options");
  await page.click('.autotag-menu .seg:has-text("付け直し")');
  await page.click('.autotag-menu .seg:has-text("多め")');
  await check("オプションが localStorage に保存される", async () => {
    const v = await page.evaluate(() => localStorage.getItem("irodori-annotator:autotag"));
    return !!v && v.includes('"existing":"replace"') && v.includes('"density":"high"');
  });
  await page.keyboard.press("Escape");
  await check("Esc でオプションが閉じる", async () => (await count(".autotag-menu")) === 0);
  await page.click(".cm-content");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  await page.keyboard.insertText("[calm]今日は晴れ。[pause]夕方になる。");
  await page.click(".autotag-run");
  await finished();
  await check("付け直し：既存のタグが打ち消し線で出る", async () => (await count(".cm-ap-del")) === 2);
  await shot("autotag-replace");
  await page.click(".autotag-bar >> text=すべて採用");
  await check("付け直し：採用で既存のタグが置き換わる", async () => !/\[pause\]/.test(await doc()) && /^\[calm, reflective narrative tone\]/.test(await doc()));
  await page.keyboard.press("Control+z");
  await check("付け直しの採用も 1 回の取り消しで戻る", async () => (await doc()) === "[calm]今日は晴れ。[pause]夕方になる。");
  await page.click(".autotag-opt");
  await page.click('.autotag-menu .seg:has-text("残して追加")');
  await page.click('.autotag-menu .seg:has-text("標準")');
  await page.keyboard.press("Escape");

  // 選択範囲（浮動ツールバー）
  await setDoc(L3);
  await page.keyboard.press("Shift+End");
  await page.waitForSelector(".cm-scopebar-auto");
  await check("選択すると「この範囲を自動タグ付け」が出る", async () => /自動タグ付け/.test(await page.locator(".cm-scopebar-auto").innerText()) && /選択範囲/.test(await page.locator(".autotag-run").innerText()));
  await shot("autotag-scopebar");
  await page.click(".cm-scopebar-auto");
  await page.waitForSelector(".autotag-bar");
  await finished();
  await check("選択範囲だけが対象（1 チャンク）", async () => (await count(".autotag-cells .cell")) === 1 && (await rem()) >= 2);
  const lastLineHasPreview = await page.evaluate(() => [...document.querySelectorAll(".cm-line")].slice(1).some((l) => l.querySelector(".cm-ap")));
  await check("範囲の外には提案が出ない", async () => !lastLineHasPreview);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  await page.keyboard.type("[calm]" + "今日は、いい天気ですね。散歩に行きましょうか。".repeat(8));
}

// 6. 生成（モック）
await page.keyboard.press("Control+End");
await page.keyboard.press("ArrowLeft");
await page.keyboard.press("Control+Enter");
await page.waitForSelector(".take", { timeout: 5000 }).catch(async () => {
  console.log("panel:", (await page.locator(".panel-body").innerText()).slice(0, 400));
  await shot("failed-generate");
  await fail("Ctrl+Enter で生成できません");
});
await check("Ctrl+Enter：テイクが 1 件できる", async () => (await count(".take")) === 1);
await check("文脈の引き継ぎが表示される", async () => /足した/.test(await page.locator(".last summary").innerText()));
await page.click("text=全文を生成");
await page.waitForSelector(".take >> nth=1", { timeout: 15000 });
await check("全文（ストリーム）：テイクが増える", async () => (await count(".take")) === 2 && /ストリーム/.test(await page.locator(".last summary").innerText()));
await page.locator(".take .play").first().click();
await shot("generated");

// 7. M4：文書・テイク履歴・書き出し・衝突（モック。文書は localStorage、テイクはメモリー）
{
  const saved = () => page.waitForSelector('.save-state[data-state="saved"]', { timeout: 8000 });
  const menu = async (name) => {
    await page.click(".doc-menu > .btn");
    await page.click(`[role="menuitem"]:has-text("${name}")`);
  };
  const download = async (action) => {
    const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 8000 }), action()]);
    return { name: dl.suggestedFilename(), body: readFileSync(await dl.path()) };
  };
  await saved();
  await check("文書：保存の状態が「保存済み」", async () => /保存済み/.test(await page.locator(".save-state").innerText()));
  await page.keyboard.press("Control+End");
  await page.keyboard.type("追記");
  await check("文書：変更直後は「未保存」、1 秒ほどで保存済みに戻る", async () => {
    const st = await page.locator(".save-state").getAttribute("data-state");
    await saved();
    return st === "dirty" || st === "saving";
  });
  await page.click(".doc-title");
  await page.fill(".doc-title-input", "テスト文書");
  await page.keyboard.press("Enter");
  await saved();
  await check("文書：名前を変えられる", async () => (await page.locator(".doc-title").innerText()) === "テスト文書");
  const textBefore = await doc();
  await shot("document-header");
  await page.reload();
  await page.waitForSelector(".cm-content .cm-line");
  await page.waitForTimeout(800);
  await check("文書：再読み込みで、前回の文書（名前と本文）がそのまま開く", async () => (await page.locator(".doc-title").innerText()) === "テスト文書" && (await doc()) === textBefore);
  await check("テイク：再読み込みのあと一覧は空（モックのテイクはメモリー）", async () => (await count(".take")) === 0);

  // テイクの保存・星・メモ・削除の取り消し
  await page.click("text=全文を生成");
  await page.waitForSelector('.take[data-sync="synced"]', { timeout: 15000 });
  await page.click("button:has-text('カーソルの文')");
  await page.waitForFunction(() => document.querySelectorAll('.take[data-sync="synced"]').length >= 2, null, { timeout: 15000 });
  await check("テイク：生成すると文書に保存される（2 件）", async () => (await count(".take")) === 2);
  await page.locator(".take .star").first().click();
  await check("テイク：星を付けられる", async () => (await page.locator(".take .star").first().getAttribute("aria-pressed")) === "true");
  await page.click(".chip-toggle");
  await check("テイク：星付きだけの絞り込み", async () => (await count(".take")) === 1);
  await page.click(".chip-toggle");
  await check("テイク：絞り込みを外すと戻る", async () => (await count(".take")) === 2);
  const fullRow = page.locator(".take", { has: page.locator(".badge", { hasText: "全文" }) });
  await fullRow.locator(".take-main").click();
  await fullRow.locator("textarea").fill("いい感じ");
  await fullRow.locator("textarea").blur();
  await check("テイク：メモを書ける", async () => /いい感じ/.test(await fullRow.locator(".take-meta").innerText()));
  await shot("takes-detail");

  // 本文をエディターに戻す（差分つき）
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("あとから足した一文。");
  await check("テイク：エディターの今の本文との差分が出る", async () => (await count(".take-diff-body del")) >= 1);
  await shot("takes-diff");
  await fullRow.locator("text=本文をエディターに戻す").click();
  await check("テイク：本文をエディターに戻せる", async () => !(await doc()).includes("あとから足した一文") && (await doc()).startsWith("[calm]"));
  await page.keyboard.press("Control+z");
  await check("テイク：戻したあとも 1 回の取り消しで元に戻る", async () => (await doc()).includes("あとから足した一文"));
  await page.keyboard.press("Control+z");

  // 削除（5 秒のあいだ取り消せる）
  const openRow = async (row) => {
    if (!(await row.locator(".take-detail").count())) await row.locator(".take-main").click();
  };
  await openRow(page.locator(".take").last());
  await page.locator(".take").last().locator(".btn.danger", { hasText: "削除" }).click();
  await check("テイク：削除するとトーストに「元に戻す」が出る", async () => (await count(".take")) === 1 && (await count(".toast >> text=元に戻す")) === 1);
  await shot("take-undo-toast");
  await page.click(".toast >> text=元に戻す");
  await check("テイク：元に戻せる", async () => (await count(".take")) === 2);
  await openRow(page.locator(".take").last());
  await page.locator(".take").last().locator(".btn.danger", { hasText: "削除" }).click();
  await page.waitForSelector(".toast", { state: "detached", timeout: 8000 });
  await check("テイク：5 秒たつと本当に消える", async () => (await count(".take")) === 1);

  // 聞き比べ
  await page.click("button:has-text('全文を生成')");
  await page.waitForFunction(() => document.querySelectorAll('.take[data-sync="synced"]').length >= 2, null, { timeout: 15000 });
  await openRow(page.locator(".take").nth(0));
  await page.locator(".take").nth(0).locator("button", { hasText: "A にする" }).click();
  await openRow(page.locator(".take").nth(1));
  await page.locator(".take").nth(1).locator("button", { hasText: "B にする" }).click();
  await check("聞き比べ：A と B を選ぶと比較の帯が出る", async () => (await count(".ab-bar")) === 1 && (await count(".ab-badge")) === 2);
  await page.click(".ab-play.ab-A");
  await page.waitForSelector(".ab-slot.on .ab-A", { timeout: 4000 });
  await page.click(".ab-play.ab-B");
  await page.waitForSelector(".ab-slot.on .ab-B", { timeout: 4000 });
  await check("聞き比べ：再生中に B を押すと A から B に切り替わる", async () => (await count(".ab-slot.on")) === 1);
  await shot("compare");
  await page.click(".ab-play.ab-B"); // 停止

  // 書き出し
  await page.click(".chip-toggle");
  const tagged = await download(() => menu("テキストを書き出す（タグ付き）"));
  await check("書き出し：タグ付きのテキスト", async () => tagged.name === "テスト文書.txt" && tagged.body.toString("utf-8") === (await doc()));
  const plain = await download(() => menu("テキストを書き出す（タグなし）"));
  await check("書き出し：タグなしのテキスト（タグが消えている）", async () => plain.name === "テスト文書_タグなし.txt" && !/[\[<]/.test(plain.body.toString("utf-8")) && plain.body.toString("utf-8").includes("今日は"));
  const wav = await download(() => menu("星付きのテイクをまとめて書き出す"));
  await check("書き出し：星付きのテイクの WAV", async () => /\.wav$/.test(wav.name) && wav.body.subarray(0, 4).toString() === "RIFF");
  await page.click(".chip-toggle");

  // 文書の新規・一覧・削除
  await menu("新規");
  await page.waitForFunction(() => document.querySelector(".doc-title")?.textContent === "無題");
  await check("文書：新規は空の本文で始まる", async () => (await doc()) === "" && (await count(".take")) === 0);
  await page.keyboard.type("二つ目の文書");
  await saved();
  await menu("一覧から開く");
  await page.waitForSelector(".doc-item");
  await check("文書：一覧に更新日時・文字数・テイク数が出る", async () => {
    const t = await page.locator(".doc-item").allInnerTexts();
    return t.length === 2 && t.every((x) => /\d+ 文字/.test(x) && /テイク \d+/.test(x)) && t.some((x) => /テイク [1-9]/.test(x));
  });
  await shot("doc-list");
  await page.locator(".doc-item", { hasText: "テスト文書" }).locator(".doc-open").click();
  await page.waitForFunction(() => document.querySelector(".doc-title")?.textContent === "テスト文書");
  await check("文書：一覧から開ける（本文とテイクが読み込まれる）", async () => (await doc()).includes("今日は") && (await count(".take")) >= 1);
  await menu("一覧から開く");
  await page.waitForSelector(".doc-item");
  await page.locator(".doc-item", { hasText: "無題" }).locator("button", { hasText: "削除" }).click();
  await check("文書：削除の確認に「ゴミ箱に移します」と出る", async () => /ゴミ箱に移します/.test(await page.locator(".doc-confirm").innerText()));
  await page.locator(".doc-confirm >> text=やめる").click();
  await check("文書：やめると消えない", async () => (await count(".doc-item")) === 2);
  await page.locator(".doc-item", { hasText: "無題" }).locator("button", { hasText: "削除" }).click();
  await page.locator(".doc-confirm >> text=削除する").click();
  await page.waitForFunction(() => document.querySelectorAll(".doc-item").length === 1);
  await check("文書：削除できる", async () => (await count(".doc-item")) === 1);
  await page.keyboard.press("Escape");
  await check("文書：Esc で一覧が閉じる", async () => (await count(".modal")) === 0);

  // 衝突（モックは題名が「衝突」の文書の最初の保存で 409）
  await page.click(".doc-title");
  await page.fill(".doc-title-input", "衝突");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".conflict-bar", { timeout: 6000 });
  await check("衝突：帯に「別のタブで更新されました」と 2 つの選択肢", async () => {
    const t = await page.locator(".conflict-bar").innerText();
    return /別のタブで更新されました/.test(t) && /向こうの版を読み込む/.test(t) && /こちらの版で上書き/.test(t) && (await page.locator(".save-state").getAttribute("data-state")) === "conflict";
  });
  await shot("conflict");
  await page.click(".conflict-bar >> text=向こうの版を読み込む");
  await page.waitForSelector(".conflict-bar", { state: "detached" });
  await check("衝突：向こうの版を読み込める", async () => (await doc()).includes("別のタブで追記"));
  await menu("新規");
  await page.waitForFunction(() => document.querySelector(".doc-title")?.textContent === "無題");
  await page.keyboard.type("こちらの本文");
  await page.click(".doc-title");
  await page.fill(".doc-title-input", "衝突");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".conflict-bar", { timeout: 6000 });
  await page.click(".conflict-bar >> text=こちらの版で上書き");
  await saved();
  await check("衝突：こちらの版で上書きできる", async () => (await count(".conflict-bar")) === 0 && (await doc()) === "こちらの本文");
}

await check("エラー表示がない", async () => (await count(".error")) === 0);
await check("ページのエラーがない", errors.length === 0);


// 7.5 TTS サーバーの起動・停止（モック：?launch=stopped で止まった状態から。起動すると 3 秒で running）
for (const mobile of [false, true]) {
  const ctx = await browser.newContext(
    mobile
      ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }
      : { viewport: { width: 1360, height: 820 } },
  );
  const l = await ctx.newPage();
  const lerrors = [];
  l.on("pageerror", (e) => lerrors.push(e.message));
  const tag = mobile ? "スマホ：" : "";
  const lcheck = async (name, cond) => {
    const ok = typeof cond === "function" ? await cond() : cond;
    console.log(ok ? "OK:" : "NG:", tag + "起動と停止：" + name);
    if (!ok) {
      await l.screenshot({ path: `${SHOTS}/failed-launch-${mobile ? "mobile" : "desktop"}.png` });
      await fail(tag + "起動と停止：" + name);
    }
  };
  const press = async (sel) => {
    const loc = l.locator(sel).first();
    await loc.scrollIntoViewIfNeeded();
    if (mobile) {
      const b = await loc.boundingBox();
      if (b.height < 43.5) await fail(tag + "起動と停止：" + sel + " が 44px 未満（" + b.height + "）");
      await l.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
    } else await loc.click();
  };
  await l.goto(BASE + "?launch=stopped");
  await l.waitForSelector(".cm-content .cm-tag");
  if (mobile) await l.locator(".sheet-open").first().tap();
  await l.locator(".tab >> text=生成").first().click().catch(() => {});
  await l.waitForSelector(".server-down", { timeout: 8000 });
  await lcheck("届かないとき「起動」ボタンが出て、生成は押せない", async () => (await l.locator(".launch-start").count()) === 1 && (await l.locator("button:has-text('全文を生成')").first().isDisabled()));
  await press(".launch-start");
  await l.waitForSelector(".launch-progress", { timeout: 5000 });
  await lcheck("起動中はスピナーと経過秒数が出る", async () => /モデルを読み込んでいます/.test(await l.locator(".launch-progress").first().innerText()) && (await l.locator(".launch-progress .spinner").count()) === 1);
  await lcheck("起動中は「起動」ボタンが消える", async () => (await l.locator(".launch-start").count()) === 0);
  await l.waitForSelector(".server-ok", { timeout: 10000 });
  await lcheck("3 秒ほどで接続済みになり、停止ボタンと自動停止の表示が出る", async () => (await l.locator(".launch-stop").count()) === 1 && /10 分で止まります/.test(await l.locator(".launch").innerText()));
  await press(".launch-stop");
  await lcheck("停止には確認が出る（生成中のものは失われます）", async () => /生成中のものは失われます/.test(await l.locator(".launch-confirm").innerText()));
  await press(".launch-confirm >> text=やめる");
  await lcheck("やめるで閉じる（動いたまま）", async () => (await l.locator(".launch-confirm").count()) === 0 && (await l.locator(".server-ok").count()) === 1);
  await press(".launch-stop");
  await press(".launch-confirm >> text=止める");
  await l.waitForSelector(".server-down", { timeout: 10000 });
  await lcheck("止めると届かない表示に戻り、「起動」ボタンが再び出る", async () => (await l.locator(".launch-start").count()) === 1);
  await lcheck("ページのエラーがない", lerrors.length === 0);
  await ctx.close();
}

// 8. スマホ幅（390×844・タッチあり）：シート、44px、生成、浮動ツールバー、自動タグ付けの採否ボタン
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  const m = await ctx.newPage();
  const merrors = [];
  m.on("pageerror", (e) => merrors.push(e.message));
  await m.goto(BASE);
  await m.waitForSelector(".cm-content .cm-tag");
  await m.waitForTimeout(1200);
  let mn = 0;
  const mshot = (name) => m.screenshot({ path: `${SHOTS}/mobile-${String(++mn).padStart(2, "0")}-${name}.png` });
  const mcheck = async (name, cond) => {
    const ok = typeof cond === "function" ? await cond() : cond;
    console.log(ok ? "OK:" : "NG:", "スマホ：" + name);
    if (!ok) {
      await mshot("failed-" + name.replace(/\W+/g, "_"));
      await fail("スマホ：" + name);
    }
  };
  const box = async (sel) => {
    const b = await m.locator(sel).first().boundingBox();
    if (!b) throw new Error("見えません: " + sel);
    return b;
  };
  const tap = async (sel) => {
    await m.locator(sel).first().scrollIntoViewIfNeeded();
    const b = await box(sel);
    await m.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
  };
  const mdoc = () => m.evaluate(() => [...document.querySelectorAll(".cm-content .cm-line")].map((l) => l.textContent.replaceAll("💡", "")).join("\n"));
  const sheetH = async () => Math.round((await box(".sheet")).height);

  const isOpen = () => m.evaluate(() => document.querySelector(".sheet").classList.contains("open"));
  const barH = async () => Math.round((await box(".sheet-bar")).height);
  await mcheck("右のパネルがシートになり、閉じた間は下端のバーだけ見える", async () => (await m.locator(".sheet").count()) === 1 && (await m.locator("aside.panel").count()) === 1 && !(await isOpen()) && (await barH()) >= 56 && !(await m.locator("aside.panel").isVisible()));
  await mcheck("下端のバーに生成ボタンと「パネル ▲」が出る（44px 以上）", async () => (await box(".sheet-gen")).height >= 43.5 && (await box(".sheet-open")).height >= 43.5 && /パネル.*生成.*▲/.test(await m.locator(".sheet-open").innerText()));
  await mcheck("つまみ（.sheet-grip）はない", async () => (await m.locator(".sheet-grip").count()) === 0);
  await mcheck("閉じたシートの中身は操作できない（inert）", async () => m.evaluate(() => document.querySelector(".sheet").inert === true));
  await mcheck("エディターと入力欄の文字は 16px 以上（iOS の拡大を防ぐ）", async () => {
    const px = await m.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".cm-content")).fontSize));
    return px >= 16;
  });
  await mcheck("ページが横にはみ出さない", async () => m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await mshot("closed");

  // ツールバー：横スクロール、ボタンは 44px
  await mcheck("ツールバーは横スクロールで、ボタンが 44px", async () => {
    const r = await m.evaluate(() => {
      const t = document.querySelector(".toolbar");
      const hs = [...t.querySelectorAll(".chip, .btn")].map((e) => e.getBoundingClientRect().height);
      return { scroll: t.scrollWidth > t.clientWidth, overflowX: getComputedStyle(t).overflowX, min: Math.min(...hs) };
    });
    return r.scroll && r.overflowX === "auto" && r.min >= 43.5;
  });

  // シートの開閉：タップだけ
  const histLen0 = await m.evaluate(() => history.length);
  const url0 = m.url();
  await tap(".sheet-open");
  await m.waitForTimeout(400);
  await mcheck("「パネル ▲」で開く", async () => (await isOpen()) && Math.abs((await box(".sheet")).height - Math.round(844 * 0.78)) <= 3);
  await mcheck("開いた中身は操作できる。見出しの帯にタブと「閉じる ▼」がある", async () => m.evaluate(() => !document.querySelector(".sheet").inert) && (await box(".sheet .tabs .sheet-close")).height >= 43.5 && (await m.locator(".sheet .tab").count()) === 2);
  await mshot("open");
  await m.evaluate(() => document.querySelector(".sheet .panel-body").scrollTo(0, 400));
  await mcheck("中をスクロールしても見出しの帯は上部に残る", async () => {
    const t = await box(".sheet .tabs");
    const sh = await box(".sheet");
    return Math.abs(t.y - sh.y) <= 2;
  });
  await tap(".sheet-close");
  await m.waitForTimeout(400);
  await mcheck("「閉じる ▼」で閉じ、履歴が増えたまま残らない", async () => !(await isOpen()) && m.url() === url0 && (await m.evaluate(() => history.length)) <= histLen0 + 1);
  await tap(".sheet-open");
  await m.waitForTimeout(400);
  await m.touchscreen.tap(195, 60);
  await m.waitForTimeout(400);
  await mcheck("シートの外（エディター側）のタップで閉じる", async () => !(await isOpen()));
  await tap(".sheet-open");
  await m.waitForTimeout(400);
  await m.goBack();
  await m.waitForTimeout(400);
  await mcheck("戻る操作で閉じる。ページからは離れない", async () => !(await isOpen()) && m.url() === url0 && (await m.locator(".cm-content").count()) === 1);
  await tap(".sheet-open");
  await m.waitForTimeout(400);
  await tap(".sheet-close");
  await m.waitForTimeout(400);
  await mcheck("閉じるボタンで閉じたあと、履歴は元の位置に戻っている（戻るで二重に戻らない）", async () => !(await isOpen()) && (await m.evaluate(() => !history.state?.sheet)) && m.url() === url0);
  await m.goto(BASE);
  await m.waitForSelector(".cm-content .cm-tag");
  // ドラッグ・スワイプでは開かない
  {
    const b = await box(".sheet-bar");
    const x = b.x + 20;
    await m.mouse.move(x, b.y + 6);
    await m.mouse.down();
    await m.mouse.move(x, b.y - 300, { steps: 10 });
    await m.mouse.up();
    await m.waitForTimeout(400);
    await mcheck("バーを上へドラッグしても開かない", async () => !(await isOpen()));
  }
  await mshot("closed-after-drag");

  // 生成（閉じたシートの生成ボタンで）
  await m.waitForFunction(() => !document.querySelector(".sheet-gen")?.disabled, null, { timeout: 8000 });
  await tap(".sheet-gen");
  await m.waitForSelector(".sheet-status .eq, .sheet-bar .spinner", { timeout: 6000 });
  await mshot("generating");
  await m.waitForFunction(() => document.querySelectorAll('.take[data-sync="synced"]').length >= 1, null, { timeout: 20000 });
  await tap(".sheet-open");
  await m.waitForTimeout(400);
  await mcheck("閉じたシートのボタンで生成でき、テイクが文書に保存される", async () => (await m.locator(".take").count()) >= 1 && (await box(".take .play")).height >= 43.5);
  await mshot("takes");
  await tap(".sheet-close");
  await m.waitForTimeout(400);

  // 浮動ツールバー（タッチで囲む）
  await m.click(".cm-content");
  await m.keyboard.press("Control+Home");
  for (let i = 0; i < 4; i++) await m.keyboard.press("Shift+ArrowRight");
  await m.waitForSelector(".cm-scopebar-btn");
  await mcheck("浮動ツールバーのボタンは薄くならず、指で押せる大きさ", async () => {
    const r = await m.evaluate(() => {
      const bar = document.querySelector(".cm-scopebar");
      return { opacity: getComputedStyle(bar).opacity, h: bar.querySelector(".cm-scopebar-btn").getBoundingClientRect().height };
    });
    return r.opacity === "1" && r.h >= 34;
  });
  await mshot("floating-toolbar");
  const before = await mdoc();
  await tap(".cm-scopebar-btn.cm-sc-whisper");
  await mcheck("浮動ツールバーをタップして区間タグで囲める", async () => /<whisper>/.test(await mdoc()) && (await mdoc()) !== before);
  await m.keyboard.press("Control+z");

  // 補完の候補：画面の外や下端のバーの下に出ない（低い画面で、文末＝画面の下のほうに出す）
  await m.setViewportSize({ width: 390, height: 480 });
  await m.waitForTimeout(200);
  await m.click(".cm-content");
  await m.keyboard.press("Control+End");
  await m.keyboard.type("[");
  await m.waitForSelector(".cm-tooltip-autocomplete li", { timeout: 4000 });
  await m.waitForTimeout(200);
  await mcheck("補完の候補は画面の内側で、下端のバーに重ならない", async () => {
    const r = await m.evaluate(() => {
      const t = document.querySelector(".cm-tooltip-autocomplete").getBoundingClientRect();
      const bar = document.querySelector(".sheet-bar").getBoundingClientRect();
      return { l: t.left, r: t.right, t: t.top, b: t.bottom, w: innerWidth, barTop: bar.height > 0 ? bar.top : innerHeight };
    });
    return r.l >= 0 && r.r <= r.w && r.t >= 0 && r.b <= r.barTop;
  });
  await mshot("completion");
  await m.keyboard.press("Escape");
  await m.keyboard.press("Control+z");
  // 日本語のタグの英語候補ポップアップ：文末のタグで開いても、下に見切れない
  await m.keyboard.press("Control+End");
  await m.keyboard.type("[小さく, ため息");
  await m.keyboard.press("Escape");
  await tap(".cm-bulb");
  await m.waitForSelector(".popup .cand", { timeout: 6000 });
  await m.waitForTimeout(200);
  await mcheck("英語候補のポップアップは画面の内側で、下端のバーに重ならない", async () => {
    const r = await m.evaluate(() => {
      const p = document.querySelector(".popup").getBoundingClientRect();
      const bar = document.querySelector(".sheet-bar").getBoundingClientRect();
      const foot = document.querySelector(".popup-foot .btn").getBoundingClientRect();
      return { l: p.left, r: p.right, t: p.top, b: p.bottom, w: innerWidth, barTop: bar.height > 0 ? bar.top : innerHeight, footB: foot.bottom };
    });
    return r.l >= 0 && r.r <= r.w && r.t >= 0 && r.b <= r.barTop && r.footB <= r.barTop;
  });
  await mshot("ja-popup");
  {
    // 指で候補の一覧をスクロールでき、先頭に戻されない
    const cdp = await ctx.newCDPSession(m);
    const b = await box(".popup-body");
    const x = b.x + b.width / 2;
    const y0 = b.y + b.height * 0.85;
    const y1 = b.y + b.height * 0.15;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: y0 }] });
    for (let i = 1; i <= 12; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y0 + ((y1 - y0) * i) / 12 }] });
      await m.waitForTimeout(16);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await m.waitForTimeout(400);
    const st = () => m.evaluate(() => document.querySelector(".popup-body").scrollTop);
    const s1 = await st();
    await m.waitForTimeout(300);
    await mcheck("英語候補の一覧を指でスクロールでき、位置が戻されない", async () => s1 > 0 && (await st()) === s1);
    await cdp.detach();
  }
  await m.keyboard.press("Escape");
  await m.setViewportSize({ width: 390, height: 844 });
  await m.waitForTimeout(200);

  // 自動タグ付け：前へ・採用・棄却・次へ
  await m.click(".cm-content");
  await m.keyboard.press("Control+a");
  await m.keyboard.press("Delete");
  await m.keyboard.insertText("今日は、いい天気ですね。\n公園には、猫がいます。\n夕方には、雨が降るそうです。");
  await m.keyboard.press("Control+Home");
  const AT = await mdoc();
  await tap(".autotag-run");
  await m.waitForSelector('.autotag-bar[data-phase="finished"]', { timeout: 15000 }).catch(async (e) => { await mshot("failed-autotag"); console.log(await m.locator(".autotag-bar").innerText().catch(() => "(帯なし)")); throw e; });
  const rem = async () => Number(await m.locator(".autotag-remaining b").innerText());
  const total = await rem();
  await mcheck("自動タグ付けの帯に「前へ・採用・棄却・次へ」が出る", async () => {
    const t = await m.locator(".autotag-steps").innerText();
    return /前へ/.test(t) && /採用/.test(t) && /棄却/.test(t) && /次へ/.test(t) && (await box(".autotag-steps .btn")).height >= 43.5;
  });
  await mcheck("提案を選ぶまで「採用」「棄却」は押せない", async () => (await m.locator('.autotag-steps button:has-text("採用")').isDisabled()) && (await m.locator('.autotag-steps button:has-text("棄却")').isDisabled()));
  await mshot("autotag-steps");
  await m.locator('.autotag-steps button:has-text("次へ")').tap();
  await mcheck("「次へ」で提案が選ばれる", async () => (await m.locator(".cm-ap.is-active").count()) >= 1);
  const a1 = await m.evaluate(() => document.querySelector(".cm-ap.is-active")?.getAttribute("data-id"));
  await m.locator('.autotag-steps button:has-text("次へ")').tap();
  await m.locator('.autotag-steps button:has-text("前へ")').tap();
  await mcheck("「前へ」で戻れる", async () => (await m.evaluate(() => document.querySelector(".cm-ap.is-active")?.getAttribute("data-id"))) === a1);
  await m.locator('.autotag-steps button:has-text("採用")').tap();
  await mcheck("「採用」で 1 件が文書に入る", async () => (await mdoc()) !== AT && (await rem()) === total - 1);
  await m.locator('.autotag-steps button:has-text("棄却")').tap();
  await mcheck("「棄却」で 1 件を捨てる（文書は変わらない）", async () => (await rem()) === total - 2);
  await mshot("autotag-resolved");
  await m.locator('.autotag-bar button:has-text("終了")').tap();
  await mcheck("スマホ幅でページのエラーがない", merrors.length === 0);
  await ctx.close();
}

// 9. 声の登録（モック）：ファイルから・テイクから・置き換えの確認・削除。PC とスマホ幅で通す
{
  // 1 秒（短すぎる）と 4 秒の WAV
  const makeWav = (sec) => {
    const rate = 8000;
    const n = rate * sec;
    const b = Buffer.alloc(44 + n * 2);
    b.write("RIFF", 0);
    b.writeUInt32LE(36 + n * 2, 4);
    b.write("WAVEfmt ", 8);
    b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20);
    b.writeUInt16LE(1, 22);
    b.writeUInt32LE(rate, 24);
    b.writeUInt32LE(rate * 2, 28);
    b.writeUInt16LE(2, 32);
    b.writeUInt16LE(16, 34);
    b.write("data", 36);
    b.writeUInt32LE(n * 2, 40);
    return b;
  };
  for (const mobile of [false, true]) {
    const ctx = await browser.newContext(
      mobile
        ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }
        : { viewport: { width: 1360, height: 820 } },
    );
    const v = await ctx.newPage();
    const verrors = [];
    v.on("pageerror", (e) => verrors.push(e.message));
    const tag = mobile ? "スマホ：" : "";
    let vn = 0;
    const vcheck = async (name, cond) => {
      const ok = typeof cond === "function" ? await cond() : cond;
      console.log(ok ? "OK:" : "NG:", tag + "声の登録：" + name);
      if (!ok) {
        await v.screenshot({ path: `${SHOTS}/voice-failed-${++vn}.png` });
        await fail(tag + "声の登録：" + name);
      }
    };
    await v.goto(BASE);
    await v.waitForSelector(".cm-content .cm-tag");
    await v.waitForTimeout(1000);
    if (mobile) {
      await v.locator(".sheet-open").tap();
      await v.waitForTimeout(400);
    }
    await v.click(".segmented >> text=登録済みの声").catch(() => v.click("text=登録済みの声"));
    const voiceSelect = v.locator(".voice-select-row select");
    const optionTexts = () => voiceSelect.locator("option").allInnerTexts();
    await vcheck("選択肢にメモが出る", async () => (await optionTexts()).some((t) => t === "アリス（alice）"));

    // ファイルから
    await v.click("button:has-text('声を登録')");
    await v.waitForSelector(".voice-dialog");
    await vcheck("ファイル選択は audio/* で、スマホのファイルアプリから選べる", async () => (await v.locator(".voice-dialog input[type=file]").getAttribute("accept")) === "audio/*");
    await v.locator(".voice-dialog input[type=file]").setInputFiles({ name: "my voice.wav", mimeType: "audio/wav", buffer: makeWav(1) });
    await vcheck("ファイル名（拡張子なし）が名前の初期値になり、規則に合わないので ID は自動（voice_日付_乱数）", async () =>
      (await v.locator(".voice-name").inputValue()) === "my voice" && /^voice_\d{8}_\d{4}$/.test(await v.locator(".voice-id-details code").innerText()));
    await vcheck("3 秒未満は「短すぎる」と注意する", async () => {
      await v.waitForSelector(".voice-advice", { timeout: 4000 }).catch(() => {});
      return /短すぎる/.test(await v.locator(".voice-advice").innerText().catch(() => ""));
    });
    await v.locator(".voice-dialog input[type=file]").setInputFiles({ name: "my voice.wav", mimeType: "audio/wav", buffer: makeWav(4) });
    await vcheck("3 秒以上なら注意が消える", async () => {
      await v.waitForTimeout(500);
      return (await v.locator(".voice-advice").count()) === 0;
    });
    await v.click(".voice-id-details summary");
    await v.fill(".voice-id", "あいう");
    await vcheck("使えない文字をその場で知らせ、登録は押せない", async () => /使えない文字/.test(await v.locator(".voice-id-msg").innerText()) && (await v.locator(".voice-dialog button[type=submit]").isDisabled()));
    await v.fill(".voice-id", "bob");
    await v.fill(".voice-name", "ボブ");
    await v.fill(".voice-dialog textarea", "低めの男性");
    await v.click(".voice-dialog button[type=submit]");
    await vcheck("同じ ID は置き換えの確認が出る", async () => (await v.locator("[role=alertdialog]").count()) === 1 && /置き換えますか/.test(await v.locator("[role=alertdialog]").innerText()));
    if (mobile) {
      await vcheck("スマホ幅でダイアログが画面に収まり、ボタンが押せる大きさ", async () => {
        const b = await v.locator(".voice-dialog").boundingBox();
        const bb = await v.locator("[role=alertdialog] .btn.danger").boundingBox();
        return b.x >= 0 && b.x + b.width <= 390 && bb.height >= 43.5 && (await v.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      });
      await v.screenshot({ path: `${SHOTS}/voice-mobile-dialog.png` });
    } else await v.screenshot({ path: `${SHOTS}/voice-dialog.png` });
    await v.click("[role=alertdialog] >> text=やめる");
    await vcheck("「やめる」で確認が閉じる（ダイアログは残る）", async () => (await v.locator("[role=alertdialog]").count()) === 0 && (await v.locator(".voice-dialog").count()) === 1);
    await v.click(".voice-dialog button[type=submit]");
    await v.click("[role=alertdialog] >> text=置き換えて登録");
    await v.waitForSelector(".voice-dialog", { state: "detached" });
    await vcheck("置き換えて登録すると、その声が選ばれる", async () => (await voiceSelect.inputValue()) === "bob");
    await vcheck("声の詳細に名前とメモが出る。選択肢は 名前（ID）", async () => /低めの男性/.test(await v.locator(".voice-info").innerText()) && (await optionTexts()).some((t) => t === "ボブ（bob）"));
    await v.click(".voice-rename");
    await v.fill(".voice-edit-name", "ボブ改");
    await v.click(".voice-edit-save");
    await vcheck("名前を後から変えられる", async () => {
      await v.waitForFunction(() => [...document.querySelectorAll(".voice-select-row option")].some((o) => o.textContent === "ボブ改（bob）"), null, { timeout: 4000 }).catch(() => {});
      return (await optionTexts()).some((t) => t === "ボブ改（bob）");
    });

    // 新しい ID で登録 → 削除
    await v.click("button:has-text('声を登録')");
    await v.locator(".voice-dialog input[type=file]").setInputFiles({ name: "e2e_new.wav", mimeType: "audio/wav", buffer: makeWav(4) });
    await v.click(".voice-dialog button[type=submit]");
    await v.waitForSelector(".voice-dialog", { state: "detached" });
    await vcheck("名前が ASCII なら ID になり、確認なしで登録されて選ばれる", async () => (await voiceSelect.inputValue()) === "e2e_new" && (await optionTexts()).some((t) => t === "e2e_new"));
    // 自動の ID が重なったら作り直す（置き換えの確認は出ない）
    await v.click("button:has-text('声を登録')");
    await v.locator(".voice-dialog input[type=file]").setInputFiles({ name: "e2e_new.wav", mimeType: "audio/wav", buffer: makeWav(4) });
    await v.click(".voice-dialog button[type=submit]");
    await v.waitForSelector(".voice-dialog", { state: "detached" });
    await vcheck("名前が同じでも、自動の ID は作り直して別の声として登録される", async () => /^voice_\d{8}_\d{4}$/.test(await voiceSelect.inputValue()) && (await optionTexts()).some((t) => /^e2e_new（voice_\d{8}_\d{4}）$/.test(t)));
    const dupId = await voiceSelect.inputValue();
    await v.click(".voice-info >> text=削除");
    await v.click(".voice-info [role=alertdialog] >> text=削除する");
    await v.waitForFunction((id) => ![...document.querySelectorAll(".voice-select-row option")].some((o) => o.value === id), dupId, { timeout: 4000 });
    await voiceSelect.selectOption("e2e_new");
    await v.click(".voice-info >> text=削除");
    await vcheck("削除には確認が出る", async () => /消します/.test(await v.locator(".voice-info [role=alertdialog]").innerText()));
    await v.click(".voice-info [role=alertdialog] >> text=削除する");
    await vcheck("削除すると一覧から消える", async () => {
      await v.waitForFunction(() => ![...document.querySelectorAll(".voice-select-row option")].some((o) => o.value === "e2e_new"), null, { timeout: 4000 });
      return (await voiceSelect.inputValue()) === "";
    });
    await voiceSelect.selectOption("alice");
    await v.click(".voice-info >> text=削除");
    await v.click(".voice-info [role=alertdialog] >> text=削除する");
    await vcheck("フォルダーに置いた声の削除は、案内の文言が出る", async () => {
      await v.waitForFunction(() => /voices フォルダーから消してください/.test(document.body.innerText), null, { timeout: 4000 }).catch(() => {});
      return /voices フォルダーから消してください/.test(await v.locator("body").innerText());
    });

    // テイクから：キャプションで生成 → 登録
    await v.click(".segmented >> text=Voice キャプション").catch(() => v.click("text=Voice キャプション"));
    await v.fill("textarea[placeholder^='例：落ち着いた']", "落ち着いた若い女性の声");
    if (mobile) {
      await v.locator(".sheet-close").tap();
      await v.waitForTimeout(400);
      await v.waitForFunction(() => !document.querySelector(".sheet-gen")?.disabled, null, { timeout: 8000 });
      await v.locator(".sheet-gen").tap();
      await v.waitForFunction(() => document.querySelectorAll('.take[data-sync="synced"]').length >= 1, null, { timeout: 20000 });
      await v.locator(".sheet-open").tap();
      await v.waitForTimeout(400);
    } else {
      await v.click("button:has-text('全文を生成')");
      await v.waitForSelector('.take[data-sync="synced"]', { timeout: 20000 });
    }
    await v.locator(".take .take-main").first().click();
    await v.click("button:has-text('このテイクを声として登録')");
    await v.waitForSelector(".voice-dialog");
    await vcheck("テイクから：名前は空、ID は自動で voice_<日付>_<4 桁>", async () => (await v.locator(".voice-name").inputValue()) === "" && /^voice_\d{8}_\d{4}$/.test(await v.locator(".voice-id-details code").innerText()));
    await v.fill(".voice-name", "テスト声");
    await vcheck("テイクから：メモの初期値は Voice キャプション、説明の一文がある", async () => (await v.locator(".voice-dialog textarea").inputValue()) === "落ち着いた若い女性の声" && /声色がそろいます/.test(await v.locator(".voice-lead").innerText()));
    const newId = await v.locator(".voice-id-details code").innerText();
    await v.click(".voice-dialog button[type=submit]");
    await v.waitForSelector(".voice-dialog", { state: "detached" });
    await vcheck("テイクから登録すると、話者が登録済みの声になりその声が選ばれる", async () => (await voiceSelect.inputValue()) === newId && (await optionTexts()).some((t) => t === `テスト声（${newId}）`));
    await vcheck("由来（テイクから）が詳細に出る", async () => /テイクから登録/.test(await v.locator(".voice-info").innerText()));
    await vcheck(tag + "ページのエラーがない", verrors.length === 0);
    await ctx.close();
  }
}

console.log("スクリーンショット:", SHOTS);
await browser.close();
stopServer();
console.log("すべて通りました");
