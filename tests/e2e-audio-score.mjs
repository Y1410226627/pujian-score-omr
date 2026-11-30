// 端到端：听歌制谱（mock 引擎）——真的打开页面、上传 WAV、等转写、检查横幅/声部/导出。
//
// 前提：服务端用 mock 引擎启动（不需要模型）：
//   $env:PUJIAN_AUDIO_ENGINE="mock"; $env:PUJIAN_PORT="4492"; $env:PUJIAN_NO_BROWSER="1"
//   .venv\Scripts\python.exe serve.py
//
// 运行（需要 Edge + playwright-core）：
//   node tests/e2e-audio-score.mjs
//   $env:PLAYWRIGHT_CORE="<playwright-core 目录>"; $env:APP_URL="http://127.0.0.1:4492/" ; node tests/e2e-audio-score.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const here = path.dirname(fileURLToPath(import.meta.url));
const appUrl = process.env.APP_URL || "http://127.0.0.1:4492/";
const shotDir = path.join(here, "..", ".cache", "audio", "e2e");
mkdirSync(shotDir, { recursive: true });

/** 1 秒 440Hz WAV（mock 引擎不解码音频，只验证上传链路与整条前端流程）。 */
function makeWav() {
  const rate = 8000;
  const frames = rate;
  const buffer = Buffer.alloc(44 + frames * 2);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + frames * 2, 4);
  buffer.write("WAVEfmt ", 8, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(frames * 2, 40);
  for (let index = 0; index < frames; index += 1) {
    buffer.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 440 * index) / rate)), 44 + index * 2);
  }
  return buffer;
}

const browser = await chromium.launch({ channel: "msedge", headless: true });
const context = await browser.newContext({ acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});
page.on("pageerror", (error) => errors.push("pageerror: " + error.message));

let passed = false;
try {
  await page.goto(appUrl + (appUrl.includes("?") ? "&" : "?") + "debug=1");
  await page.waitForFunction(() => Boolean(window.__pujian), null, { timeout: 30000 });
  await page.waitForFunction(
    () => /引擎|mock|未安装/.test(document.getElementById("audioEngineHint")?.textContent || ""),
    null, { timeout: 15000 },
  );

  const entry = await page.evaluate(() => ({
    button: document.getElementById("audioScoreButton")?.textContent || "",
    hint: document.getElementById("audioEngineHint")?.textContent || "",
  }));
  console.log("入口：", JSON.stringify(entry));
  assert.ok(entry.button.includes("音频"), "听歌制谱入口应可见");

  await page.setInputFiles("#audioInput", {
    name: "e2e-audio.wav",
    mimeType: "audio/wav",
    buffer: makeWav(),
  });

  await page.waitForFunction(
    () => (document.getElementById("recognitionSource")?.textContent || "").includes("AI 听歌转写初稿"),
    null, { timeout: 120000 },
  );
  const result = await page.evaluate(() => ({
    banner: document.getElementById("recognitionSource").textContent,
    detail: document.getElementById("recognitionDetail").textContent,
    noteCount: Number((document.getElementById("noteCount").textContent || "0").replace(/[^\d]/g, "")),
    noteRows: document.querySelectorAll("#noteList .note-row").length,
    groupingHidden: document.getElementById("midiGroupingRow").hidden,
    exportDisabled: document.getElementById("exportMusicXmlButton").disabled,
    fileInfo: document.getElementById("fileInfo").textContent,
    scoreHint: document.getElementById("scoreHint").textContent,
    audioProgressHidden: document.getElementById("audioProgress").hidden,
  }));
  console.log("结果：", JSON.stringify(result));
  assert.ok(result.noteCount > 0, "转写结果应有音符");
  assert.ok(result.noteRows > 0, "旋律工作台应出现音符行");
  assert.equal(result.groupingHidden, false, "应显示「MIDI 声部整理」下拉");
  assert.equal(result.exportDisabled, false, "应能导出 MusicXML");
  assert.ok(result.fileInfo.includes("音频转谱"), "文件信息应标明来自音频转写");
  assert.ok(result.detail.includes("校对"), "必须提示 AI 初稿需要校对");
  assert.equal(result.audioProgressHidden, true, "完成后进度条应收起");

  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 20000 }),
    page.click("#exportMusicXmlButton"),
  ]);
  console.log("导出：", download.suggestedFilename());
  assert.ok(/\.musicxml$/i.test(download.suggestedFilename()), "导出的应是 .musicxml");

  await page.screenshot({ path: path.join(shotDir, "audio-score.png"), fullPage: true });
  const fatal = errors.filter((text) => !/favicon|Failed to load resource/.test(text));
  assert.deepEqual(fatal, [], "页面不应有 JS 报错");
  passed = true;
  console.log("听歌制谱 e2e：通过");
} finally {
  await browser.close();
  if (!passed) console.log("听歌制谱 e2e：失败（上方有原因）");
}
