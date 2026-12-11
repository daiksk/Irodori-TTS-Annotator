// 実バックエンドに向けた通し確認。`npm run e2e -- --base http://127.0.0.1:7882 --real`
// モックの合成音・擬似エラーは対象外。TTS の生成は --tts を付けたときだけ（TTS サーバーが要る）。
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const args = process.argv.slice(2);
const BASE = args[args.indexOf("--base") + 1] ?? "http://127.0.0.1:7882";
const SHOTS = fileURLToPath(new URL("../../data/e2e/", import.meta.url));
mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1360, height: 820 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("response", (r) => {
  if (r.url().includes("/api/") && r.status() >= 400 && !r.url().includes("/tts/")) errors.push(`${r.status()} ${r.url()}`);
});
let n = 0;
const shot = (name) => page.screenshot({ path: `${SHOTS}real-${String(++n).padStart(2, "0")}-${name}.png` });
const doc = () =>
  page.evaluate(() =>
    [...document.querySelectorAll(".cm-content .cm-line")]
      .map((l) => (l.querySelector(".cm-placeholder") ? "" : l.textContent).replaceAll("💡", ""))
      .join("\n"),
  );
const count = (sel) => page.locator(sel).count();
let failed = 0;
const check = async (name, cond) => {
  let ok = false;
  try {
    ok = await (typeof cond === "function" ? cond() : cond);
  } catch (e) {
    console.log("  例外:", String(e).slice(0, 120));
  }
  console.log(ok ? "OK:" : "NG:", name);
  if (!ok) {
    failed++;
    await shot("failed-" + name.replace(/\W+/g, "_"));
  }
};

const SAMPLE = [
  "[calm narration]駅までの坂道には、春になると桜の花びらが積もる。[quick inhale]その景色を見るたびに、私は少しだけ立ち止まる。",
  "",
  "<soft>[gentle, warm]よく頑張ったね。[soft breathy sigh]今日はもう、ゆっくり休んで。</soft>",
  "",
  "[bright and energetic]聞いて聞いて、<emphasis>やっと</emphasis>合格したんだ!",
];
const E2E_TITLE = `e2e-real-${Date.now()}`;
const saved = () => page.waitForSelector('.save-state[data-state="saved"]', { timeout: 15000 });
const menu = async (name) => {
  await page.click(".doc-menu > .btn");
  await page.click(`[role="menuitem"]:has-text("${name}")`);
};
const reload = async () => {
  await page.reload();
  await page.waitForSelector(".cm-content .cm-line");
  await page.waitForTimeout(2500);
};

await page.goto(BASE);
await page.waitForSelector(".cm-content .cm-line");
await page.waitForTimeout(2500);

// 文書（M4）：既存の文書には触らず、新規の文書を作って確かめる
await check("文書：保存の状態が出ている", async () => (await count(".save-state")) === 1);
// 切り替えの完了を待つ（題名はもともと「無題」のことがあるので、題名では判断しない）
const created = page.waitForResponse((r) => r.request().method() === "POST" && /\/documents$/.test(r.url()));
await menu("新規");
await created;
await page.waitForTimeout(500);
await page.waitForFunction(() => document.querySelector(".doc-title")?.textContent === "無題");
await page.click(".doc-title");
await page.fill(".doc-title-input", E2E_TITLE);
await page.keyboard.press("Enter");
await page.click(".cm-content");
for (let i = 0; i < SAMPLE.length; i++) {
  if (SAMPLE[i]) await page.keyboard.insertText(SAMPLE[i]);
  if (i < SAMPLE.length - 1) await page.keyboard.press("Enter");
}
await saved();
await check("文書：作成・保存できる（保存済みと出る）", async () => /保存済み/.test(await page.locator(".save-state").innerText()));
const savedText = await doc();
await shot("document-saved");
await reload();
await check("文書：再読み込みで、題名と本文が残っている", async () => (await page.locator(".doc-title").innerText()) === E2E_TITLE && (await doc()) === savedText);
await menu("一覧から開く");
await page.waitForSelector(".doc-item");
await check("文書：一覧に出る（文字数・テイク数つき）", async () => {
  const row = page.locator(".doc-item", { hasText: E2E_TITLE });
  return (await row.count()) === 1 && /\d+ 文字/.test(await row.innerText()) && /テイク \d+/.test(await row.innerText());
});
await page.keyboard.press("Escape");
await page.waitForSelector(".cm-content .cm-tag");
await check("初期表示：色分け", async () => (await count(".cm-tag-delivery")) >= 3 && (await count(".cm-sb-soft")) >= 1);
await check("トークン数が数字で出る", async () => /トークン\s*\d+\s*\//.test(await page.locator(".statusbar").innerText()));
await check("辞書の読み込みに失敗していない", async () => !/辞書を読めません/.test(await page.locator(".statusbar").innerText()));
await check("初期の本文に警告・エラーがない", async () => /エラー\s*0\s*警告\s*0/.test(await page.locator(".statusbar").innerText()));
await shot("initial");

// TTS サーバーが止まっているとき
await check("TTS が届かない表示で生成ボタンが押せない", async () => {
  const down = /届きません/.test(await page.locator(".server").innerText());
  const dis = await page.locator("button", { hasText: "全文を生成" }).isDisabled();
  return down ? dis : true; // 動いていれば押せる
});
await shot("tts-state");

// 辞書の補完
await page.click(".cm-content");
await page.keyboard.press("Control+End");
await page.keyboard.press("Enter");
await page.keyboard.type("[soft br");
await page.waitForSelector(".cm-tooltip-autocomplete li");
await check("辞書の補完（ja と種類つき）", async () => (await count(".cm-tooltip-autocomplete .cm-cand-ja")) > 0);
await page.keyboard.press("Escape");

// 日本語の補完
await page.keyboard.press("Control+a");
await page.keyboard.press("Delete");
await page.keyboard.type("[恥ずかし");
// 打つたびに意味検索が走り、古い要求の打ち切りで一覧が一度閉じて開き直すことがある。
// 一覧が出てから 600 ms 動かないのを待ち（デバウンス 150 ms + 応答）、まだ出ていることを確かめてから確定する。
await page.waitForSelector(".cm-tooltip-autocomplete li", { timeout: 5000 });
await page.waitForTimeout(600);
await page.waitForSelector(".cm-tooltip-autocomplete li", { timeout: 5000 });
const opts = await page.locator(".cm-tooltip-autocomplete .cm-completionLabel").allInnerTexts();
console.log("  候補:", opts.slice(0, 6).join(" / "));
await shot("ja-completion");
await check("日本語補完：候補に shy 系", async () => opts.some((t) => /shy|bashful|embarrass|sheepish/.test(t)));
await page.keyboard.press("Enter");
console.log("  確定後の本文:", JSON.stringify(await doc()));
await check("日本語補完：確定で英語になる", async () => /^\[[a-z][a-z ,'-]*\]$/.test(await doc()));
await page.keyboard.press("Control+z");
await check("日本語補完：1 回の取り消しで戻る", async () => /恥ずかし/.test(await doc()));
await page.keyboard.press("Escape");

// 日本語タグの置換
await page.keyboard.press("Control+a");
await page.keyboard.press("Delete");
await page.keyboard.type("[小さく, ため息");
await page.keyboard.press("Escape");
await page.keyboard.press("Control+.");
await page.waitForSelector(".popup .cand", { timeout: 5000 });
await page.waitForFunction(() => document.querySelectorAll(".popup-clause").length === 2 && !document.querySelector(".popup-clause .dim"));
await check("日本語タグ：節ごとに候補", async () => (await count(".popup-clause")) === 2 && (await count(".popup .cand")) >= 2);
console.log("  先頭:", (await page.locator(".popup .cand .cand-tag").allInnerTexts()).slice(0, 3).join(" / "));
await shot("ja-popup");
await page.keyboard.press("Space");
await page.keyboard.press("ArrowDown");
await page.keyboard.press("Enter");
await check("日本語タグ：置換できる", async () => /^\[[a-z][a-z ,'-]*(, ため息)?\]$/.test(await doc()));
await page.keyboard.press("Control+z");
await check("日本語タグ：1 回の取り消しで戻る", async () => (await doc()) === "[小さく, ため息]");
await page.keyboard.press("Control+a");
await page.keyboard.press("Delete");

// 提案タブ
await page.click(".tab >> text=提案");
await page.fill(".suggest textarea", "少し震えながら照れくさそうに");
await page.waitForSelector(".suggest .cand", { timeout: 5000 });
const clauses = await page.locator(".suggest .popup-clause h4").allInnerTexts();
console.log("  節:", clauses.join(" | "));
await shot("suggest");
await check("提案タブ：節が 2 つ出る", async () => clauses.length === 2);
await page.locator(".suggest .cand").first().click();
await page.locator(".suggest .popup-clause >> nth=1").locator(".cand").first().click();
console.log("  プレビュー:", (await page.locator(".preview-tags code").allInnerTexts()).join(" "));
await check("提案タブ：選んだ記述からタグができる", async () => (await count(".preview-tags code")) >= 1);
await page.click("text=カーソル位置に挿入");
await check("提案タブ：挿入", async () => /^(\[[^\]]+\])+$/.test(await doc()));
await page.keyboard.press("Control+z");
await check("提案タブ：1 回の取り消しで戻る", async () => (await doc()) === "");
await page.click("text=LLM で組み立て");
await page.waitForSelector(".proposal, .compose .error", { timeout: 60000 });
const err = (await count(".compose .error")) ? await page.locator(".compose .error").innerText() : null;
console.log("  compose:", err ?? (await page.locator(".proposal code").allInnerTexts()).join(" / "));
await shot("compose");
await check("LLM で組み立て：案が出る", async () => err === null && (await count(".proposal")) >= 1);

// 音声生成（--tts のとき。TTS サーバーが動いている必要がある）
if (args.includes("--tts")) {
  await page.click('button[role="tab"]:has-text("生成")');
  await page.click("text=登録済みの声");
  await page.locator(".settings select").first().selectOption("none");
  const gen = async (name, text, button, minTakes) => {
    await page.click(".cm-content");
    await page.keyboard.press("Control+a");
    await page.keyboard.insertText(text);
    await page.click(`button:has-text("${button}")`);
    await page.waitForFunction((n) => document.querySelectorAll(".take").length >= n, minTakes, { timeout: 180000 });
    await check(`生成：${name}`, async () => (await count(".panel .error")) === 0);
  };
  await gen("短い全文（非ストリーム）", "[calm, matter-of-fact]締め切りは<emphasis>金曜日</emphasis>です。", "全文を生成", 1);
  const long =
    "[calm, measured narration]駅前の時計台は、私が生まれるずっと前から、五分だけ遅れている。[pause]町の人は誰もそれを直そうとしない。" +
    "待ち合わせには五分遅れて来るのが、この町の礼儀だからだ。[soft inhalation]けれど、あの日だけは違った。[brief pause]" +
    "<slow>時計は、ぴたりと正しい時刻を指していた。</slow>[long pause][serious, composed narrative tone]そしてその朝、彼女は町からいなくなった。";
  await gen("長い全文（ストリーム）", long, "全文を生成", 2);
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await page.click('button:has-text("カーソルの文")');
  await page.waitForFunction(() => document.querySelectorAll(".take").length >= 3, null, { timeout: 180000 });
  await check("生成：カーソルの文", async () => (await count(".panel .error")) === 0);
  await page.locator(".take .play").first().click(); // 再生
  await page.waitForTimeout(500);
  await shot("tts-generated");
  // テイクの保存（M4）：文書に保存され、再読み込みしても一覧に残る。音声は再生するときに取りに行く。
  await page.waitForFunction(() => document.querySelectorAll('.take[data-sync="synced"]').length >= 3, null, { timeout: 30000 });
  await check("テイク：3 件とも文書に保存された", async () => (await count('.take[data-sync="failed"]')) === 0);
  await page.locator(".take .star").first().click();
  await page.waitForTimeout(500);
  await reload();
  await page.click('button[role="tab"]:has-text("生成")');
  await page.waitForSelector(".take", { timeout: 15000 });
  await check("テイク：再読み込みしても一覧に残る（星も）", async () => (await count(".take")) >= 3 && (await page.locator(".take .star").first().getAttribute("aria-pressed")) === "true");
  await page.locator(".take .play").first().click();
  await page.waitForTimeout(1500);
  await check("テイク：再読み込み後も再生できる（音声を取りに行く）", async () => (await count(".panel .error")) === 0);
  await shot("tts-reloaded");
}

// 自動タグ付け（--autotag のとき。実際の LLM API を呼ぶ。個人情報・機密を含まない文だけを使うこと）
if (args.includes("--autotag")) {
  // タグのない短い本文（独自の例）
  const lines = ["次の電車は、十時五分に到着します。", "心配しないで。少しずつ、話してくれればいいから。"];
  const plain = lines.join("\n");
  await page.click(".cm-content");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Delete");
  for (let i = 0; i < lines.length; i++) {
    await page.keyboard.insertText(lines[i]);
    if (i < lines.length - 1) await page.keyboard.press("Enter");
  }
  await page.keyboard.press("Control+Home");
  await page.click(".autotag-run");
  await page.waitForSelector(".autotag-cells .cell", { timeout: 30000 });
  await shot("autotag-running");
  await page.waitForSelector('.autotag-bar[data-phase="finished"]', { timeout: 180000 });
  const status = await page.locator(".autotag-status").innerText();
  const failedCells = await count(".autotag-cells .cell.failed");
  console.log("  状態:", status, "失敗チャンク:", failedCells);
  if (failedCells) console.log("  失敗理由:", (await page.locator(".autotag-fail .fail-why").allInnerTexts()).join(" / "));
  const found = await count(".cm-ap");
  await shot("autotag-review");
  await check("自動タグ付け：提案が 1 件以上出る", async () => found >= 1);
  await check("自動タグ付け：仮表示のあいだ文書は変わらない", async () => (await doc()) === plain);
  await page.click(".autotag-bar >> text=すべて採用");
  await check("自動タグ付け：すべて採用でタグが入り、本文は変わらない", async () => {
    const d = await doc();
    return (await count(".cm-ap")) === 0 && /\[[^\]]+\]/.test(d) && d.replace(/\[[^\]]*\]|<[^>]*>/g, "") === plain;
  });
  console.log("  採用後:", JSON.stringify(await doc()));
  await shot("autotag-accepted");
  await page.keyboard.press("Control+z");
  await check("自動タグ付け：1 回の取り消しで全部戻る", async () => (await doc()) === plain);
  await page.keyboard.press("Escape");
}

// 後片付け：この確認で作った文書をゴミ箱に移す
await menu("一覧から開く");
await page.waitForSelector(".doc-item");
{
  const row = page.locator(".doc-item", { hasText: E2E_TITLE });
  if (await row.count()) {
    await row.locator("button", { hasText: "削除" }).click();
    await page.locator(".doc-confirm >> text=削除する").click();
    await page.waitForFunction((t) => ![...document.querySelectorAll(".doc-item")].some((e) => e.textContent.includes(t)), E2E_TITLE);
  }
  await check("文書：削除（ゴミ箱へ）できる", async () => (await page.locator(".doc-item", { hasText: E2E_TITLE }).count()) === 0);
}
await page.keyboard.press("Escape");

await check("API・ページのエラーがない", async () => {
  if (errors.length) console.log("  ", errors.slice(0, 5));
  return errors.length === 0;
});
await browser.close();
process.exit(failed ? 1 : 0);
