// 「听歌制谱」接口契约测试：真的启动 serve.py（mock 引擎），走完 上传 → 轮询 → 取 MIDI → 删除。
//
// 为什么用 mock 引擎：模型权重是 gated（CC-BY-NC，需要用户本人接受条款），
// CI/日常回归不能依赖它。mock 产物是一份确定的多轨 MIDI，足以验证：
//   · HTTP 契约（状态码、字段、错误码）；
//   · 任务状态流转（queued → running → ready）；
//   · 产物白名单与目录穿越防护；
//   · 报告字段（轨道/音符数/警告）。
// 真实引擎的冒烟测试见 tools/check-audio-engine.ps1 与 docs-听歌制谱-20261201.md。
import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PYTHON = process.env.PUJIAN_PYTHON || path.join(ROOT, ".venv", "Scripts", "python.exe");
const HAS_PYTHON = existsSync(PYTHON);

/** 生成 1 秒静音 WAV（mock 引擎不解码音频，只验证字节上传链路）。 */
function makeWav(seconds = 1) {
  const rate = 8000;
  const frames = Math.round(rate * seconds);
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

/** 启动一份 serve.py，返回 {process, url}。端口用 0 让系统分配，避免和已有服务抢端口。 */
function startServer(extraEnv = {}) {
  const env = { ...process.env, PUJIAN_NO_BROWSER: "1", PYTHONUTF8: "1", ...extraEnv };
  const child = spawn(PYTHON, ["-u", "serve.py", "--port", "0"], { cwd: ROOT, env, windowsHide: true });
  const logs = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("serve.py 启动超时：" + logs.slice(-10).join("\n"))), 20000);
    const onData = (chunk) => {
      const text = chunk.toString("utf8");
      logs.push(text);
      if (logs.length > 80) logs.shift();
      const matched = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(text);
      if (!matched) return;
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.stderr.off("data", onData);
      resolve({ process: child, url: `http://127.0.0.1:${matched[1]}/`, logs });
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`serve.py 提前退出（code=${code}）：${logs.slice(-10).join("")}`));
    });
  });
}

async function stopServer(server) {
  if (!server) return;
  server.process.kill();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    server.process.once("exit", () => { clearTimeout(timer); resolve(); });
  });
}

async function readJson(url, options) {
  const response = await fetch(url, options);
  let body = null;
  try {
    body = await response.json();
  } catch { /* 非 JSON 响应 */ }
  return { response, body };
}

async function waitForJob(baseUrl, jobId, timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const { response, body } = await readJson(`${baseUrl}api/audio/jobs/${jobId}`);
    assert.equal(response.status, 200);
    if (body.state === "ready") return body;
    if (body.state === "failed") throw new Error("任务失败：" + JSON.stringify(body.error));
    if (body.state === "cancelled") throw new Error("任务被取消");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("等待任务完成超时");
}

test("听歌制谱接口契约（mock 引擎）：上传→轮询→产物→校验→删除", { skip: !HAS_PYTHON }, async () => {
  const server = await startServer({ PUJIAN_AUDIO_ENGINE: "mock" });
  try {
    const status = await readJson(`${server.url}api/audio/status`);
    assert.equal(status.response.status, 200);
    assert.equal(status.body.available, true);
    assert.equal(status.body.engine, "mock");
    assert.equal(status.body.ffmpegAvailable, true);

    const wav = makeWav(1);
    const submit = await readJson(`${server.url}api/audio/transcribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Audio-Filename": encodeURIComponent("契约测试.wav"),
        "X-Audio-Options": JSON.stringify({ model: "small", seconds: 0, instruments: [] }),
      },
      body: wav,
    });
    assert.equal(submit.response.status, 202);
    assert.ok(submit.body.jobId, "应返回 jobId");
    assert.equal(submit.body.state, "queued");

    const job = await waitForJob(server.url, submit.body.jobId);
    assert.equal(job.state, "ready");
    assert.equal(job.stage, "done");
    assert.ok(job.noteCount > 0, "报告里应有音符数");
    assert.ok(job.trackCount >= 2, "mock 应至少两条有音符的轨道");
    assert.ok(Array.isArray(job.report.warnings) && job.report.warnings.length > 0,
      "必须明确告诉用户这是 AI 初稿");
    assert.equal(job.calibration && job.calibration.mock, true,
      "mock 任务应明确标注「未做自动校准」，不能让界面误以为已校准");

    const midiResponse = await fetch(`${server.url}api/audio/jobs/${submit.body.jobId}/artifacts/score.mid`);
    assert.equal(midiResponse.status, 200);
    assert.equal(midiResponse.headers.get("content-type"), "audio/midi");
    const midiBytes = Buffer.from(await midiResponse.arrayBuffer());
    assert.equal(midiBytes.subarray(0, 4).toString("ascii"), "MThd");
    assert.ok(midiBytes.length > 100);

    const reportResponse = await fetch(`${server.url}api/audio/jobs/${submit.body.jobId}/artifacts/report.json`);
    assert.equal(reportResponse.status, 200);
    const report = await reportResponse.json();
    assert.equal(report.engine, "mock");
    assert.equal(report.calibration && report.calibration.mock, true);
    assert.equal(report.outputs.midi, "score.mid");
    assert.ok(report.outputs.tracks.some((track) => track.name === "人声"));
    assert.ok(report.outputs.tracks.some((track) => track.name === "钢琴"));

    // 白名单 + 目录穿越：不在白名单的名字一律 404。
    const traversal = await fetch(`${server.url}api/audio/jobs/${submit.body.jobId}/artifacts/..%2Fserve.py`);
    assert.equal(traversal.status, 404);
    const unknown = await fetch(`${server.url}api/audio/jobs/${submit.body.jobId}/artifacts/input.wav`);
    assert.equal(unknown.status, 404);

    // 非法后缀：不能进任务队列。
    const badSuffix = await readJson(`${server.url}api/audio/transcribe`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Audio-Filename": "note.txt" },
      body: wav,
    });
    assert.equal(badSuffix.response.status, 400);
    assert.equal(badSuffix.body.code, "audio-format");

    const deleted = await readJson(`${server.url}api/audio/jobs/${submit.body.jobId}`, { method: "DELETE" });
    assert.equal(deleted.response.status, 200);
    assert.equal(deleted.body.ok, true);
    const afterDelete = await readJson(`${server.url}api/audio/jobs/${submit.body.jobId}`);
    assert.equal(afterDelete.response.status, 404);
  } finally {
    await stopServer(server);
  }
});

test("引擎未安装时：状态可用=false，提交返回 503 + 中文原因", { skip: !HAS_PYTHON }, async () => {
  // external 模式且没有配置命令 = 确定性的「引擎不可用」，不依赖本机是否装了 MuScriptor。
  const env = { PUJIAN_AUDIO_ENGINE: "external", PUJIAN_AUDIO_EXTERNAL_CMD: "" };
  const server = await startServer(env);
  try {
    const status = await readJson(`${server.url}api/audio/status`);
    assert.equal(status.response.status, 200);
    assert.equal(status.body.available, false);
    assert.ok(String(status.body.reason).length > 6, "必须给出可读的中文原因");

    const submit = await readJson(`${server.url}api/audio/transcribe`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Audio-Filename": "test.wav" },
      body: makeWav(1),
    });
    assert.equal(submit.response.status, 503);
    assert.equal(submit.body.code, "engine-missing");
    assert.ok(String(submit.body.error).includes("外部") || String(submit.body.error).includes("未"));
  } finally {
    await stopServer(server);
  }
});
