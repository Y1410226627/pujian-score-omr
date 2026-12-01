import { parseMusicXmlText, readMusicXmlFile } from "./musicxml.js";
import {
  binarize, detectStaves, detectSystems, staffCropBox,
  mergeSystemScores, mergePageScores, transposeNotes, yForPitch, CLEF_BY_SIGN, quantizeScoreRhythm,
  detectBarlines, assignLayoutToSystems, assembleSystemScores, inferMeterMapFromContents, beatsPerMeter,
} from "./staff.js";
import {
  TIMBRE_LABELS, TIMBRE_GAIN, TIMBRE_ORDER, TIMBRE_GROUPS, PIANO_HARMONICS, PIANO_STRINGS,
  STRINGS_DETUNE, ORGAN_HARMONICS, VOWELS, FEMALE_VOWELS, VIBRATO, REVERB, COMPRESSOR,
  HUMANIZE, CHOIR_ENVELOPE, ORGAN_ENVELOPE, STRINGS_ENVELOPE, SCHEDULER,
  vowelForPart, pianoDamperSeconds, pianoBrightness, pianoDecayShape,
} from "./timbre.js";
import {
  SAMPLED_TIMBRES, SAMPLED_TARGET_RMS, isSampledTimbre, fetchSampleManifest, loadSampleBank, lookupSample,
} from "./sampler.js";
import { detectStartTempo, playbackTempoSegments, midiTempoEvents, clampTempo } from "./tempo.js";
import {
  buildAudioPlan, normalizePeak, stereoChannels, audioFileName, formatDuration, secondsAtBeat,
} from "./audio-export.js";

// 页面代码版本（与页脚「版本」一致）。服务端 /api/version 会读同一个字符串并比对：
// 如果浏览器里跑的是旧缓存代码，界面会明确提示「按 Ctrl+F5 刷新」，避免用旧版本识别后误判结果。
const APP_BUILD = "2026-12-01·听歌制谱融合";

const byId = (id) => document.getElementById(id);
const els = {
  fileInput: byId("fileInput"), dropzone: byId("dropzone"), currentFile: byId("currentFile"),
  fileName: byId("fileName"), fileInfo: byId("fileInfo"), removeFile: byId("removeFile"),
  recognizeButton: byId("recognizeButton"), recognizeLabel: byId("recognizeLabel"), clefSelect: byId("clefSelect"),
  recognizeAllButton: byId("recognizeAllButton"), recognizeAllLabel: byId("recognizeAllLabel"),
  engineHint: byId("engineHint"),
  staffSelectField: byId("staffSelectField"), staffSelect: byId("staffSelect"),
  jianpuField: byId("jianpuField"), jianpuKey: byId("jianpuKey"), jianpuBeats: byId("jianpuBeats"),
  jianpuButton: byId("jianpuButton"), jianpuLabel: byId("jianpuLabel"), jianpuHint: byId("jianpuHint"),
  jianpuAllButton: byId("jianpuAllButton"), jianpuAllLabel: byId("jianpuAllLabel"),
  emptyState: byId("emptyState"), canvasWrap: byId("canvasWrap"), scoreCanvas: byId("scoreCanvas"),
  overlayCanvas: byId("overlayCanvas"), pageControls: byId("pageControls"), pageLabel: byId("pageLabel"),
  prevPage: byId("prevPage"), nextPage: byId("nextPage"), processingOverlay: byId("processingOverlay"),
  scoreHint: byId("scoreHint"), scoreInfo: byId("scoreInfo"), scoreTitle: byId("scoreTitle"),
  scoreDetails: byId("scoreDetails"), scoreWarnings: byId("scoreWarnings"), noteCount: byId("noteCount"), noteList: byId("noteList"),
  partPanel: byId("partPanel"), partList: byId("partList"), partSelectAll: byId("partSelectAll"),
  partSelectNone: byId("partSelectNone"), pianoToggle: byId("pianoToggle"), pianoToggleWrap: byId("pianoToggleWrap"),
  notesEmpty: byId("notesEmpty"), addNoteButton: byId("addNoteButton"), midiButton: byId("midiButton"),
  measureJumpInput: byId("measureJumpInput"), measureJumpButton: byId("measureJumpButton"),
  audioButton: byId("audioButton"), audioExportLabel: byId("audioExportLabel"), playButton: byId("playButton"),
  playIcon: byId("playIcon"), playLabel: byId("playLabel"), stopButton: byId("stopButton"),
  tempoInput: byId("tempoInput"), toast: byId("toast"), chooseFileButton: byId("chooseFileButton"),
  recognitionBanner: byId("recognitionBanner"), recognitionSource: byId("recognitionSource"), recognitionDetail: byId("recognitionDetail"),
  lowConfidenceButton: byId("lowConfidenceButton"),
  selectionBar: byId("selectionBar"), selectionLabel: byId("selectionLabel"),
  loopToggle: byId("loopToggle"), clearSelection: byId("clearSelection"), scoreLegend: byId("scoreLegend"),
  recognizeProgress: byId("recognizeProgress"), recognizeProgressBar: byId("recognizeProgressBar"),
  recognizeProgressLabel: byId("recognizeProgressLabel"), cancelRecognize: byId("cancelRecognize"),
  transposeInput: byId("transposeInput"), resetTranspose: byId("resetTranspose"),
  instrumentNote: byId("instrumentNote"), timbreSelect: byId("timbreSelect"), timbreHint: byId("timbreHint"),
  sampleStatus: byId("sampleStatus"), tempoHint: byId("tempoHint"),
  noteLimitBanner: byId("noteLimitBanner"),
  exportRateSelect: byId("exportRateSelect"),
  // MIDI 导入后的导出按钮（MusicXML / 五线谱 PDF）与声部整理下拉，非 MIDI 文件时整组隐藏。
  midiExportGroup: byId("midiExportGroup"), exportMusicXmlButton: byId("exportMusicXmlButton"),
  exportStaffPdfButton: byId("exportStaffPdfButton"),
  midiGroupingRow: byId("midiGroupingRow"), midiGroupingSelect: byId("midiGroupingSelect"),
  midiGroupingHint: byId("midiGroupingHint"),
  layerToolbar: byId("layerToolbar"), addLayerPart: byId("addLayerPart"),
  addLayerBatch: byId("addLayerBatch"), layerBatchCount: byId("layerBatchCount"),
  addLayerEcho: byId("addLayerEcho"), addLayerLower: byId("addLayerLower"),
  // 听歌制谱（音频 → 多轨 MIDI）：入口、选项、进度与取消。
  audioScoreEntry: byId("audioScoreEntry"), audioScoreButton: byId("audioScoreButton"),
  audioInput: byId("audioInput"), audioOptions: byId("audioOptions"),
  audioModelSelect: byId("audioModelSelect"), audioSecondsInput: byId("audioSecondsInput"),
  audioEngineHint: byId("audioEngineHint"), audioProgress: byId("audioProgress"),
  audioProgressBar: byId("audioProgressBar"), audioProgressLabel: byId("audioProgressLabel"),
  audioCancelButton: byId("audioCancelButton"),
};
const state = {
  file: null, objectUrl: null, pdf: null, pageNumber: 1, pageCount: 1, notes: [], scoreInfo: null,
  // MIDI 导入信息：{ meta, musicxml, title, pdfBytes, bytes, grouping }。
  // musicxml 用于「导出 MusicXML」；pdfBytes 是 MuseScore 排版好的五线谱（有就直接下载，不再排版一次）；
  // bytes 是原始 MIDI 字节（切换声部整理方式时重新转谱用）。非 MIDI 导入时为 null（导出按钮隐藏）。
  midiInfo: null,
  // MIDI 声部整理方式：auto=自动合并重复/和声（默认）/ melody=只保留主旋律 / tracks=一条轨道一个声部
  midiGrouping: "auto",
  // 听歌制谱：引擎状态（/api/audio/status）与当前音频任务（jobId/模型/轨道数…）。
  audioEngine: null, audioInfo: null, audioJobId: null,
  recognized: false, isPlaying: false, audio: null, sources: new Set(), timers: [], toastTimer: null,
  // 令牌机制：文件加载 / 识别 / PDF 渲染各自带序号，只有最后一次发起的操作才允许改界面，
  // 避免"识别中切换文件""连点翻页"这类竞态把旧结果写回界面。
  loadToken: 0, recognizeToken: 0, renderToken: 0, isRecognizing: false,
  // 识别来源：engine=本机专业引擎 / estimate=浏览器粗略估算 / musicxml=直接导入的结构化乐谱
  recognitionSource: null,
  selection: null, loop: false, onlyLowConfidence: false,
  // 音符行索引（id → DOM 行）与当前正在高亮的集合：播放时只改动变化的那几行。
  noteRowById: null, highlightedIds: new Set(),
  // 音符 id → 音符对象（事件委托用）：整表重绘时重建，复制声部时增量补充。
  noteById: null, noteListDelegated: false, hoverRow: null,
  // 谱面叠加层静态底图缓存（音符圆点/谱表框）：悬停、点选时只重画高亮，不再遍历全部音符。
  overlayEpoch: 0, overlayBase: null, overlayBaseSignature: "",
  // 小节序号 → 小节 <section> 节点：复制声部时 O(1) 找到要插入的小节。
  measureGroups: null,
  // 时值选择菜单（全局只有一个，避免每行 19 个 <option>）。
  durationMenu: null, durationMenuNote: null,
  // 超大乐谱的音符列表限制：只渲染前 N 行（几十万行 DOM 会让内存和主线程崩掉）。
  // noteRowsCapped=本次是否被截断；showAllNoteRows=用户点了「显示全部」。
  noteRowsCapped: false, showAllNoteRows: false,
  // 演奏范围：selectedParts=null 表示全选；includePiano=是否把钢琴伴奏算进去。
  // partNames 存「声部标识 -> 用户改的名字」，改一次整份乐谱一起生效。
  selectedParts: null, includePiano: true, partNames: new Map(), pianoKeys: new Set(),
  // 声部音量（0–1，默认 1）与播放时的「声部音量总线」：拖滑条实时改总线增益，
  // 正在播放的音符会立刻跟着变，不需要停播、也不需要重建音频图。
  partVolumes: new Map(), partBuses: new Map(), partPanners: new Map(),
  // 播放音色（piano / strings / choir / organ / soft）与音频主链（混响+压限）的缓存。
  timbre: "piano", master: null, reverbBuffer: null, vibrato: null, noiseBuffer: null, waves: new Map(),
  // 「全局音色」之外的逐声部音色覆盖：key = 声部标识（voiceIdentity），value = 音色名。
  // 不在这里的元素就是「跟随全局」。
  partTimbres: new Map(),
  // 逐声部八度修正：key = 声部标识，value = ±1（个八度）。
  // 识别引擎偶尔会把「8vb 谱号」（男高音谱号下的小 8）漏掉，导致整个声部高八度；
  // 这里允许用户按声部单独校回，不影响其它声部。
  partOctaves: new Map(),
  // 播放的滚动调度定时器（见 playMelody 里的说明）与软限幅曲线缓存。
  scheduleTimer: null, softClipCurve: null,
  // 诊断用：滚动调度的进度/提前量、最近一次导出的分阶段耗时（性能测试与用户日志读取）。
  playbackStats: null, lastRenderStats: null, isExporting: false,
  // 播放看门狗（真机「放到一半没声」的自愈与诊断，见 playMelody）
  playbackWatch: null, playbackWatchTimer: null,
  // 「声部列表」缓存：partBus/panForPart 在播放和分块导出时会反复要它，
  // 几十个声部 + 几万音符时不能每次都重扫全部音符（旧实现是 O(声部数 × 音符数)）。
  partsCache: null, partsCacheNotes: -1, partsCacheSource: null,
  // 采样音源：清单、已加载的样本表、正在加载的 Promise、加载顺序（用于内存上限 LRU）。
  sampleManifest: null, sampleBanks: new Map(), sampleLoading: new Map(), sampleOrder: [],
  // 大内存机器的「后台把 83 个音源全部预加载好」进度
  fullBankPreload: { done: 0, total: 0, running: false },
  // 每次真正解码音源都记一条（测试用来确认「重复声部只加载一次」、排查用户机器上到底加载了什么）
  bankLoadLog: [],
  // 混响预热状态（见 prewarmReverb：避免第一次点播放时同步生成 1.9 秒脉冲而卡顿）
  reverbWarming: false,
  // 识别结果对应的是哪一页（简谱/单页识别=页码；整本识别或 MusicXML 导入=null）。
  // 翻页时**不清空结果**，只按这个页码决定要不要在谱面上画音符坐标。
  scorePage: null,
  // 逐谱表识别相关：谱表几何、进度、取消标志、整体移调量
  staffBoxes: null, recognizeProgress: { done: 0, total: 0 }, cancelRecognize: false, transposeOffset: 0,
  // 图片文件的原图（显示画布会缩到 2600px；识谱要用更清晰的原图另行缩放渲染）。
  image: null,
  // 「图片型」低清 PDF 的检测结果：{dpi}。太低时把原因如实写进识别结果，而不是让用户对着错音猜。
  lowResPdf: null,
  // 「整页就是一张位图」的 PDF（扫描件/截图，没有文字层、没有矢量谱）。
  // 即使内置位图 DPI 很高（如 600+ DPI 的 1-bit 扫描），按矢量 PDF 的 2600px 渲染也会
  // 白白丢掉一半以上细节（《绒花》：5462×7713 的 661 DPI 位图被渲染成 1838×2600）。
  // 为真时识谱图放大到 OMR_MAX_LONG_EDGE（4200px），并跳过注定读不到东西的文字层接口。
  imageOnlyPdf: false,
  // 当前文件的 PDF 原始字节（供速度 OCR 读文字层用；图片文件为 null）
  pdfBytes: null,
  // 上一次识别成功得到的拍号（同一份文件内复用）：后面几页通常不印拍号，
  // 交给解析器当「已知拍号」，小节长度才不会按识别出来的内容瞎猜。
  timeSignatureHint: "",
  // 当前乐谱「应该有」的声部（含本页整页休止、0 个音的声部，例如《敕勒歌》第 1 页的陶笛），
  // 声部面板据此显示 0 音行，避免用户以为声部被裁掉了。
  expectedParts: [],
  expectedPartsSource: null,
};
// 粗略估算得到的符头置信分低于此值即标为"待校对"
const LOW_CONFIDENCE_THRESHOLD = 0.5;
/**
 * 本机硬件画像。
 *
 * 用户明确说「内存 32GB，完全不怕，只要够快够流畅」——所以内存相关的保护全部按本机内存自适应：
 * 大内存机器（≥16 GB）上「用内存换速度/换完整音色」：更多音源常驻、全部真实音色不降级、
 * 后台把 83 个音源全部预加载好（切音色/点播放 0 等待）。
 * 小内存机器仍然保守，避免旧机器被撑爆。
 */
const HARDWARE = {
  memoryGb: Math.max(2, Number(navigator.deviceMemory) || 8),
  cores: Math.max(1, Number(navigator.hardwareConcurrency) || 4),
};
// 有些浏览器（Chrome）会故意把 deviceMemory 报成 8（封顶），32GB 机器也会被当成小内存；
// 这类浏览器可以用 URL 加 ?bigmem=1，或在控制台执行 localStorage.setItem("pujian.bigMemory","1")，
// 手动开启「大内存模式」（83 音源全预加载 / 全部真实音色 / 4 万行列表）。
function bigMemoryOverride() {
  try {
    if (new URLSearchParams(window.location.search).get("bigmem") === "1") return true;
    if (window.localStorage.getItem("pujian.bigMemory") === "1") return true;
  } catch {
    // localStorage 不可用（隐私模式等）时忽略
  }
  return false;
}
const BIG_MEMORY = bigMemoryOverride() || HARDWARE.memoryGb >= 16;
/** 后台全量预加载音源开关：大内存机器默认开（可用 localStorage 关掉）。 */
function fullBankPreloadEnabled() {
  try {
    return loadSettings().fullBankPreload !== false;
  } catch {
    return true;
  }
}

// 音符列表最多渲染多少行。实测 20 万音符全渲染要 4.4 秒、DOM 内存几百 MB，
// 播放时的 GC/重排就是「卡顿、放到一半没声」的元凶之一；只渲染前 1.2 万行后
// 导入渲染从 4.4 秒降到约 0.3 秒，播放/导出完全不受影响（只是列表看不到后面的行）。
const NOTE_ROW_RENDER_LIMIT = BIG_MEMORY ? 40000 : 12000;
// 识谱（OMR）用的整页渲染参数。
// · 普通（矢量）PDF：识谱图按 2600px 长边、3.8× 上限渲染——和以前一样的像素量，
//   只是不再用 JPEG（JPEG 的二次压缩会伤到小音符和谱线）。
// · 图片型低清 PDF（扫描/截图，值越大越糊）：必须放大 + 锐化才有救。实测《有我》
//   这类 155 DPI 的缩编合唱谱，Audiveris 在 p2 上的「4 拍小节」占比：
//     2600px/JPEG 约 43% → 4.5× 约 43% → 5.0× + 锐化 约 86%（p5：25% → 50%）。
//   放大只对「源本身就是图片」的有意义，所以按检测结果自适应，不让矢量谱白白变慢。
const OMR_RENDER_SCALE = 5.0;
const OMR_VECTOR_LONG_EDGE = 2600;
const OMR_VECTOR_MAX_SCALE = 3.8;
const OMR_TARGET_LONG_EDGE = 3400;   // 图片文件放大到约这个长边
const OMR_MAX_LONG_EDGE = 4200;      // 页面再大也不超过这个长边（内存/请求体上限）
// 逐系统识别：一次批量请求最多送多少个系统图。上限 64 = 服务端 MAX_BATCH_PAGES；
// 把整本的系统图尽量放进**一个**批量请求：每多一批就要多起一组 Audiveris 进程（约 5 秒），
// 实测《Goodbye Mr Lawrence》52 个系统从 3 批变 1 批、引擎总耗时约省 15%。体积仍由下面的 base64 上限兜底。
const MAX_OMR_BATCH_IMAGES = 64;
const OMR_BATCH_CHUNK = 64;
// 系统裁片送引擎前放大几倍（实测 2× 能把 6/4 读对、把漏读的小节线读回来；见 cropCanvasToBlob 注释）。
const OMR_CROP_UPSCALE = 2;
// 图片型 PDF：识谱图已经按 4200px 长边渲染（约 360 DPI），裁片基本不用再放大；
// 但每页第一个系统上方的速度/排练记号字太小，放大 1.35× 才能读对（见 preparePageSystems）。
const OMR_IMAGE_CROP_SCALE_TOP_SYSTEM = 1.35;
// 放大后的裁片宽度上限（再大就不划算，也避免请求体过大）。
const OMR_CROP_MAX_WIDTH = 5000;
// 一次批量请求的 base64 数据量上限（服务端上限 64MB，留一半余量给 JSON 外壳）。
const OMR_BATCH_MAX_BASE64_BYTES = 32 * 1024 * 1024;
const durations = [
  ["breve", "倍全音符", 8], ["dottedWhole", "附点全音符", 6], ["whole", "全音符", 4],
  ["doubleDottedHalf", "双附点二分音符", 3.5], ["dottedHalf", "附点二分音符", 3], ["half", "二分音符", 2],
  ["doubleDottedQuarter", "双附点四分音符", 1.75], ["dottedQuarter", "附点四分音符", 1.5], ["quarter", "四分音符", 1],
  ["quarterTriplet", "四分三连音", 2 / 3], ["dottedEighth", "附点八分音符", 0.75], ["eighth", "八分音符", 0.5],
  ["eighthTriplet", "八分三连音", 1 / 3], ["dottedSixteenth", "附点十六分音符", 0.375], ["sixteenth", "十六分音符", 0.25],
  ["sixteenthTriplet", "十六分三连音", 1 / 6], ["thirtySecond", "三十二分音符", 0.125],
  ["sixtyFourth", "六十四分音符", 0.0625], ["oneTwentyEighth", "一百二十八分音符", 0.03125],
];
const durationBeats = Object.fromEntries(durations.map((entry) => [entry[0], entry[2]]));
const durationFromBeats = (beats) => durations.find((entry) => Math.abs(entry[2] - beats) < 0.00001)?.[0] || "custom";
const beatsForNote = (note) => Number.isFinite(note.durationBeats) ? note.durationBeats : (durationBeats[note.duration] || 1);
// 声部标识 = 乐谱的一个 part（声部）。
// 不把 staff / voice 掺进来：那样会把「钢琴大谱表」这类一个 part 两个谱表、
// 或同一 part 内不同 voice 拆成好几行，界面上就变成「一堆声部」——实测正是这样多出来的。
// 各条识别路径都给了稳定的 partId：五线谱 P1..Pn / 逐谱表 staff-N / 简谱 jianpu-N / MusicXML part id。
const voiceIdentity = (note) => String(note.partId || note.partName || "旋律");

function makeId() {
  return window.crypto && typeof window.crypto.randomUUID === "function"
    ? window.crypto.randomUUID()
    : "note-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
}
function showToast(message, duration = 2600) {
  els.toast.textContent = message;
  els.toast.classList.add("is-visible");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => els.toast.classList.remove("is-visible"), duration);
}
function formatSize(bytes) {
  return bytes < 1048576 ? Math.max(1, Math.round(bytes / 1024)) + " KB" : (bytes / 1048576).toFixed(1) + " MB";
}
// 本机是否装有专业识别引擎。null 表示尚未探测成功（例如直接用 file:// 打开页面）。
// audiveris：整页识别（能保留多声部结构）；homr：单谱表裁片识别（逐行流程用）。
let audiverisAvailable = null;
let homrAvailable = null;
let jianpuAvailable = null;
// Audiveris 的 OCR 语言包（装了才能读出谱面上的「♩ = 66」速度标记和歌词）。
let audiverisOcr = null;
function idleRecognizeLabel() {
  if (audiverisAvailable === false && homrAvailable === false) return "估算识别";
  if (state.recognized) return "重新识别";
  return "识别乐谱";
}
function updateEngineHint() {
  if (!els.engineHint) return;
  if (audiverisAvailable === true) {
    els.engineHint.textContent = audiverisOcr && audiverisOcr.length
      ? "已检测到 Audiveris 识别引擎（逐系统识别：声部/小节/变拍号对齐，OCR 还能读谱面速度）；识别结果仍建议逐音校对后再使用。"
      : "已检测到 Audiveris 识别引擎（逐系统识别：声部/小节/变拍号对齐）；未装 OCR 语言包，谱面速度读不到，速度请按谱面的 ♩=?? 手动填 BPM。识别结果仍建议逐音校对。";
  } else if (homrAvailable === true) {
    els.engineHint.textContent = "已检测到 homr 逐谱表识别引擎；识别结果仍建议逐音校对后再使用。";
  } else if (audiverisAvailable === false && homrAvailable === false) {
    els.engineHint.textContent = "未检测到本机专业识别引擎：图片只会做粗略估算，结果可能明显不准，请务必逐音校对。";
  }
}
/** 检查浏览器里运行的 app.js 是否就是服务端最新那份；旧缓存页面必须提示刷新，否则会一直用旧逻辑。 */
let buildCheckPromise = null;
function checkAppBuild() {
  if (buildCheckPromise) return buildCheckPromise;
  buildCheckPromise = (async () => {
    try {
      const response = await fetch("/api/version");
      if (!response.ok) return;
      const payload = await response.json();
      const serverBuild = String((payload && payload.build) || "");
      if (!serverBuild || serverBuild === APP_BUILD) return;
      const message = `谱见已更新到「${serverBuild}」，当前页面还在用旧版本（${APP_BUILD}）。请按 Ctrl+F5 强制刷新页面后再识别，否则识别结果仍是旧逻辑。`;
      if (els.scoreHint) els.scoreHint.textContent = message;
      showToast(message, 15000);
      console.warn(message);
    } catch { /* 离线或旧服务端没有这个接口时不打扰用户 */ }
  })();
  return buildCheckPromise;
}
async function refreshEngineStatus() {
  checkAppBuild();
  try {
    const response = await fetch("/api/omr/status");
    const payload = await response.json();
    audiverisAvailable = Boolean(payload.audiverisAvailable);
    homrAvailable = Boolean(payload.homrAvailable);
    jianpuAvailable = Boolean(payload.jianpuAvailable);
    audiverisOcr = Array.isArray(payload.audiverisOcr) ? payload.audiverisOcr : [];
  } catch {
    audiverisAvailable = null;
    homrAvailable = null;
    jianpuAvailable = null;
  }
  if (els.jianpuButton) els.jianpuButton.hidden = jianpuAvailable === false;
  updateBatchButtons();
  updateEngineHint();
  if (state.file && !state.isRecognizing && !/\.(musicxml|xml|mxl|mid|midi)$/i.test(state.file.name)) {
    els.recognizeLabel.textContent = idleRecognizeLabel();
  }
}
function clearOverlay() {
  els.overlayCanvas.getContext("2d").clearRect(0, 0, els.overlayCanvas.width, els.overlayCanvas.height);
}
function clearScore() {
  state.notes = [];
  state.recognized = false;
  state.scoreInfo = null;
  state.recognitionSource = null;
  state.selection = null;
  state.onlyLowConfidence = false;
  state.staffBoxes = null;
  state.transposeOffset = 0;
  state.scorePage = null;
  state.selectedParts = null;
  state.partNames = new Map();
  state.pianoKeys = new Set();
  state.expectedParts = [];
  state.expectedPartsSource = null;
  state.midiInfo = null;
  state.audioInfo = null;
  state.audioJobId = null;
  if (els.midiExportGroup) els.midiExportGroup.hidden = true;
  if (els.midiGroupingRow) els.midiGroupingRow.hidden = true;
  if (els.transposeInput) els.transposeInput.value = "0";
  if (els.recognizeProgress) els.recognizeProgress.hidden = true;
  els.scoreInfo.hidden = true;
  updatePartControls(true);
  els.staffSelect.replaceChildren();
  els.staffSelectField.hidden = true;
  renderNotes();
  clearOverlay();
  updateRecognitionBanner();
  els.scoreHint.textContent = "导入文件后开始";
}
async function destroyPdf() {
  const previous = state.pdf;
  state.pdf = null;
  if (!previous) return;
  try {
    await previous.destroy();
  } catch (error) {
    console.info("PDF 文档释放时出错（通常可忽略）。", error);
  }
}
// 只有"粗略估算"出来的音符才带置信分；专业引擎与 MusicXML 导入没有逐音置信度。
const isLowConfidence = (note) => Number.isFinite(note.confidence) && note.confidence < LOW_CONFIDENCE_THRESHOLD;
const hasLowConfidenceNotes = () => state.notes.some(isLowConfidence);
// Audiveris 给各声部的默认名字都是 "Voice"，界面里无法区分；按 part 去重编号。
function dedupePartNames(notes) {
  const partNames = new Map(); // partId -> partName（每个 part 只取第一个音符的名字）
  for (const note of notes) {
    if (note.partId && !partNames.has(note.partId)) partNames.set(note.partId, note.partName || "");
  }
  const nameCounts = new Map();
  for (const name of partNames.values()) {
    if (!name) continue;
    nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
  }
  const used = new Map();
  const renamed = new Map(); // partId -> 新名字
  // 按 part 的自然顺序（P1<P2<…，即谱面自上而下、钢琴在最后）编号，
  // 否则编号顺序取决于音符在数组里出现的先后，"Voice 1" 可能落到谱面最下面一行，看着像坏了。
  const ordered = [...partNames.entries()].sort((a, b) => {
    const [aHead, aNum] = partSortKey(a[0]);
    const [bHead, bNum] = partSortKey(b[0]);
    return aHead.localeCompare(bHead) || aNum - bNum;
  });
  for (const [partId, name] of ordered) {
    if (!name || (nameCounts.get(name) || 0) < 2) continue;
    const index = (used.get(name) || 0) + 1;
    used.set(name, index);
    renamed.set(partId, `${name} ${index}`);
  }
  if (!renamed.size) return;
  for (const note of notes) {
    if (note.partId && renamed.has(note.partId)) note.partName = renamed.get(note.partId);
  }
}
function updateRecognitionBanner() {
  const banner = els.recognitionBanner;
  if (!banner) return;
  if (!state.recognitionSource || !state.notes.length) {
    banner.hidden = true;
    return;
  }
  const lowCount = state.notes.filter(isLowConfidence).length;
  if (state.recognitionSource === "engine") {
    banner.className = "recognition-banner is-engine";
    els.recognitionSource.textContent = "本机专业识别引擎";
    els.recognitionDetail.textContent = `${state.notes.length} 个音符，已生成节奏与声部 · 结果仍需逐音校对`;
  } else if (state.recognitionSource === "mixed") {
    banner.className = "recognition-banner is-mixed";
    els.recognitionSource.textContent = "专业引擎 + 部分粗略估算";
    els.recognitionDetail.textContent = `${state.notes.length} 个音符 · 本机引擎整体可用，但有几行谱表未能识别，请优先校对来自估算的部分`;
  } else if (state.recognitionSource === "musicxml") {
    banner.className = "recognition-banner is-file";
    els.recognitionSource.textContent = "来自文件的结构化乐谱";
    els.recognitionDetail.textContent = `${state.notes.length} 个音符 · 音高与时值直接读取自 MusicXML，未经过图像识别`;
  } else if (state.recognitionSource === "audio") {
    banner.className = "recognition-banner is-engine";
    els.recognitionSource.textContent = "AI 听歌转写初稿";
    const info = state.audioInfo || (state.midiInfo && state.midiInfo.provenance) || {};
    const partCount = state.scoreInfo?.partNames?.length || 0;
    const calibration = audioCalibrationText(info.calibration);
    els.recognitionDetail.textContent =
      `${state.notes.length} 个音符 · ${audioModelLabel(info.model)} · ${partCount} 个声部`
      + (calibration ? ` · ${calibration}` : "")
      + " · AI 转写可能有错音/漏音，请对照原曲校对；可导出 MusicXML 继续修改";
  } else if (state.recognitionSource === "midi") {
    banner.className = "recognition-banner is-file";
    els.recognitionSource.textContent = "MIDI 文件（自动转谱）";
    const midiMeta = state.midiInfo?.meta;
    const partCount = state.scoreInfo?.partNames?.length || 0;
    const trackText = midiMeta ? `${midiMeta.pitchedTracks ?? midiMeta.tracks} 条轨道 → ${partCount} 个声部 · ` : "";
    els.recognitionDetail.textContent = `${state.notes.length} 个音符 · ${trackText}由 MIDI 的按键时间自动量化/归并成五线谱，未经过图像识别 · 谱面与演奏请校对后使用`;
  } else if (state.recognitionSource === "jianpu") {
    banner.className = "recognition-banner is-jianpu";
    els.recognitionSource.textContent = "本机简谱识别（实验性）";
    els.recognitionDetail.textContent = lowCount
      ? `${state.notes.length} 个音符，其中 ${lowCount} 个置信度偏低 · 简谱识别仍在完善，请逐音校对`
      : `${state.notes.length} 个音符 · 由本机简谱模块（数字模板匹配 + 版面解析）得出，请逐音校对`;
  } else {
    banner.className = "recognition-banner is-estimate";
    els.recognitionSource.textContent = "粗略估算 · 未经专业识别";
    els.recognitionDetail.textContent = lowCount
      ? `${state.notes.length} 个音符，其中 ${lowCount} 个置信度偏低 · 请逐音校对后再使用`
      : `${state.notes.length} 个音符 · 估算结果仅供参考，请逐音校对后再使用`;
  }
  banner.hidden = false;
}
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function midiToPitchName(midi) {
  const value = Math.round(Number(midi));
  if (!Number.isFinite(value)) return "";
  return NOTE_NAMES[((value % 12) + 12) % 12] + (Math.floor(value / 12) - 1);
}

/** 把简谱识别结果（内部音符模型）转成与 MusicXML 解析结果同构的 scoreInfo。 */
function jianpuToScoreInfo(payload, beats) {
  const notes = [], partNames = [];
  let eventId = 0;
  payload.parts.forEach((part, partIndex) => {
    const partName = part.name || `声部${partIndex + 1}`;
    partNames.push(partName);
    for (const raw of part.notes) {
      const startBeat = Number(raw.startBeat) || 0;
      const measureIndex = Math.floor(startBeat / beats + 1e-6);
      notes.push({
        id: makeId(), eventId: eventId++, partId: `jianpu-${partIndex + 1}`, partName,
        voice: "1", staff: String(partIndex + 1),
        measure: String(measureIndex + 1), measureIndex,
        startInMeasure: Number((startBeat - measureIndex * beats).toFixed(4)),
        startBeat, durationBeats: Number(raw.durationBeats) || 1,
        pitch: midiToPitchName(raw.midi), midi: Number(raw.midi),
        x: Number.isFinite(Number(raw.x)) ? Number(raw.x) : Number.NaN,
        y: Number.isFinite(Number(raw.y)) ? Number(raw.y) : Number.NaN,
        tieStart: false, tieStop: false,
      });
    }
  });
  const totalBeats = notes.reduce((end, note) => Math.max(end, note.startBeat + note.durationBeats), 0);
  const keyOption = els.jianpuKey && els.jianpuKey.selectedOptions[0];
  return {
    title: state.file ? state.file.name.replace(/\.[^.]+$/, "") : "简谱识别结果",
    notes, tempo: Math.min(320, Math.max(20, Math.round(Number(els.tempoInput.value) || 96))),
    measureCount: payload.measureCount || 0, partNames, totalBeats,
    tempoMarks: [], dynamicsMarks: [],
    timeSummary: `${beats}/4`, keySummary: keyOption ? keyOption.textContent : "",
    warnings: payload.warnings || [], clef: "",
    // 识谱自检结果：哪些小节的拍数和拍号对不上（最可能出错的位置），由 jianpu.py 算出。
    selfCheck: payload.selfCheck || null,
  };
}

/**
 * 识谱自检的一句话说明，拼在「音符 · 声部 · 小节」那行详情后面。
 * 自检通过 = 每小节拍数都和拍号对上；不通过就点名小节，让用户直接去核对那几处。
 */
function selfCheckSummary(scoreInfo) {
  const check = scoreInfo && scoreInfo.selfCheck;
  if (!check || !Array.isArray(check.issues)) return "";
  if (check.ok) return " · 自检通过：每小节拍数都与拍号一致";
  const numbers = check.issues.map((issue) => issue.measure).filter((value) => Number.isFinite(value));
  const preview = numbers.slice(0, 6).join("、");
  const more = numbers.length > 6 ? ` 等 ${numbers.length} 处` : "";
  return ` · ⚠ 自检：第 ${preview} 小节拍数对不上${more}，请优先核对这些位置`;
}

/** 把逐页的识谱自检结果合并成整本（小节号按前面各页的小节数累加，与 mergePageScores 一致）。 */
function mergeSelfChecks(scoreInfos) {
  const issues = [];
  let measureOffset = 0;
  for (const scoreInfo of scoreInfos) {
    if (!scoreInfo) continue;              // 识别失败的页面不占小节号
    const check = scoreInfo.selfCheck;
    if (check && Array.isArray(check.issues)) {
      for (const issue of check.issues) {
        issues.push({ ...issue, measure: (Number(issue.measure) || 0) + measureOffset });
      }
    }
    measureOffset += scoreInfo.measureCount || 0;
  }
  return { ok: issues.length === 0, issues };
}

/**
 * 把一张页面图片交给本机简谱模块，返回与 MusicXML 解析结果同构的 scoreInfo。
 * 单页识别（recognizeJianpuScore）与整本简谱识别（recognizeAllJianpuPages）共用这一份请求逻辑。
 */
async function requestJianpuScore(blob, doMidi, beats) {
  const response = await fetch(`/api/jianpu/recognize?do=${doMidi}&beats=${beats}`, {
    method: "POST",
    headers: { "Content-Type": "image/jpeg" },
    body: blob,
  });
  const payload = await response.json().catch(() => ({}));
  if (response.status === 503 && payload.reason === "engine-missing") {
    throw new Error(payload.error || "本机简谱识别不可用。");
  }
  if (response.status === 503) throw new Error(payload.error || "本机识谱任务繁忙，请稍后重试。");
  if (!response.ok) throw new Error(payload.error || "简谱识别没有完成。");
  return jianpuToScoreInfo(payload, beats);
}

/**
 * 简谱（数字谱）识别：整页交给本机 jianpu.py，返回内部音符模型后转成应用既有的乐谱结构。
 * 与五线谱流程相互独立——简谱不走 Audiveris/homr，也不做谱表逐行切分。
 */
async function recognizeJianpuScore() {
  if (!state.file || !els.scoreCanvas.width || state.isRecognizing) return;
  if (jianpuAvailable === false) {
    showToast("未检测到简谱识别所需的解释器：请先安装 homr（会一并装好 opencv），或用 JIANPU_PYTHON 指定解释器。");
    return;
  }
  const beats = Number(els.jianpuBeats.value) || 4;
  const doMidi = Number(els.jianpuKey.value) || 65;
  state.isRecognizing = true;
  state.cancelRecognize = false;
  const token = ++state.recognizeToken;
  const fileToken = state.loadToken;
  const superseded = () => token !== state.recognizeToken || fileToken !== state.loadToken || state.cancelRecognize;
  stopPlayback();
  state.selection = null;
  els.processingOverlay.hidden = false;
  els.recognizeButton.disabled = true;
  els.jianpuButton.disabled = true;
  els.jianpuLabel.textContent = "正在识别简谱…";
  els.cancelRecognize.hidden = false;
  setRecognizeProgress(0, 0, "正在解析简谱版面…");
  els.scoreHint.textContent = "正在按简谱识别这一页（数字模板匹配 + 版面解析）";
  await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 30)));

  try {
    const blob = await canvasToBlob();
    if (!blob) throw new Error("当前页面无法导出为图片。");
    const scoreInfo = await requestJianpuScore(blob, doMidi, beats);
    if (superseded()) return;
    if (!scoreInfo.notes.length) throw new Error("这一页没有读出简谱音符（可能不是简谱页面）。");

    commitScore(scoreInfo, [], "jianpu", { title: scoreInfo.title });
    els.scoreInfo.hidden = false;
    els.scoreDetails.textContent = `${scoreInfo.notes.length} 个音符 · ${scoreInfo.partNames.length} 个声部 · ${scoreInfo.measureCount} 小节 · ${scoreInfo.timeSummary} · ${scoreInfo.keySummary}${selfCheckSummary(scoreInfo)}`;
    els.scoreWarnings.textContent = scoreInfo.warnings.join(" ");
    els.scoreWarnings.hidden = scoreInfo.warnings.length === 0;
    // 多页简谱只识别这一页的话，试听就只有这一页 —— 明确提示用户去点「按简谱识别全部 N 页」。
    const multipageHint = state.pageCount > 1
      ? `　这只识别了第 ${state.pageNumber} 页；要整曲演奏请点「按简谱识别全部 ${state.pageCount} 页」。`
      : "";
    els.scoreHint.textContent = `简谱识别完成：${scoreInfo.notes.length} 个音符 · ${scoreInfo.partNames.length} 个声部 · ${scoreInfo.measureCount} 小节${multipageHint}`;
    const warning = scoreInfo.warnings[0] ? ` ${scoreInfo.warnings[0]}` : "";
    showToast(`简谱识别到 ${scoreInfo.notes.length} 个音符（${scoreInfo.partNames.length} 个声部），请逐音校对。${warning}${multipageHint}`);
  } catch (error) {
    if (superseded()) return;
    console.error(error);
    // 与五线谱流程一致：识别失败时清掉上一次结果，避免旧音符被当作本次结果试听/导出。
    state.notes = [];
    state.scoreInfo = null;
    state.recognitionSource = null;
    state.staffBoxes = null;
    state.scorePage = null;
    state.recognized = false;
    renderNotes();
    updatePartControls(true);
    clearOverlay();
    updateRecognitionBanner();
    const message = error && error.message ? error.message : "简谱识别时遇到问题，请换一张更清晰的图片再试。";
    showToast(message);
    els.scoreHint.textContent = "简谱识别失败，已清空上一次的结果 · " + message;
  } finally {
    state.isRecognizing = false;
    els.processingOverlay.hidden = true;
    els.cancelRecognize.hidden = true;
    setRecognizeProgress(0, 0, "");
    els.recognizeProgress.hidden = true;
    if (fileToken === state.loadToken) {
      els.recognizeButton.disabled = !state.file;
      els.jianpuButton.disabled = false;
      els.jianpuLabel.textContent = "按简谱识别这一页";
    }
  }
}

/** 多页时显示「整本识别」按钮（五线谱与简谱各一个），单页/图片/简谱不可用时隐藏。 */
function updateBatchButtons() {
  // MIDI 导入的谱面是自动排版的，没有「识别」概念，不显示整本识别按钮。
  const multi = Boolean(state.file && state.pdf && state.pageCount > 1 && !state.midiInfo);
  els.recognizeAllButton.hidden = !multi;
  els.recognizeAllLabel.textContent = `识别全部 ${state.pageCount} 页`;
  els.recognizeAllButton.disabled = false;
  els.jianpuAllButton.hidden = !(multi && jianpuAvailable !== false);
  els.jianpuAllLabel.textContent = `按简谱识别全部 ${state.pageCount} 页`;
  els.jianpuAllButton.disabled = false;
}
function setCanvasSize(width, height) {
  els.scoreCanvas.width = width;
  els.scoreCanvas.height = height;
  els.overlayCanvas.width = width;
  els.overlayCanvas.height = height;
  els.emptyState.hidden = true;
  els.canvasWrap.hidden = false;
  clearOverlay();
}
/**
 * 把「结构化乐谱」铺到界面上：标题/详情/警告 + 音符列表 + 声部面板 + 自动速度。
 *
 * MusicXML 导入与 MIDI 导入（MIDI 先生成 MusicXML）共用这一份逻辑，
 * 避免两条导入路径各写一遍，以后改界面只改一处。
 * 调用前 state.notes 等业务数据的来源不同（source: musicxml / midi），
 * 谱面预览由调用方自己决定（MusicXML 没有谱面，MIDI 会再排版成五线谱 PDF）。
 */
function applyScoreInfo(scoreInfo, source) {
  for (const note of scoreInfo.notes) note.duration = durationFromBeats(note.durationBeats);
  applyScoreExpression(scoreInfo);
  state.scoreInfo = scoreInfo;
  state.notes = scoreInfo.notes;
  state.expectedParts = expectedPartsForScore(scoreInfo);
  state.expectedPartsSource = scoreInfo;
  state.recognitionSource = scoreInfo.notes.length ? source : null;
  state.scorePage = null;   // 符号乐谱/自动转谱没有谱面坐标，不画点
  updatePartControls(true);
  state.recognized = false;
  els.emptyState.hidden = true;
  els.scoreInfo.hidden = false;
  els.staffSelectField.hidden = true;
  els.scoreTitle.textContent = scoreInfo.title;
  els.scoreDetails.textContent = describeScoreDetails(scoreInfo);
  els.scoreWarnings.textContent = scoreInfo.warnings.join(" ");
  els.scoreWarnings.hidden = scoreInfo.warnings.length === 0;
  applyDetectedTempo(scoreInfo);
  renderNotes();
  updateRecognitionBanner();
  // 结构化乐谱不走 commitScore，这里补上同样的收尾：清掉音色缓存 + 后台按需预加载音源。
  // 否则导入符号乐谱后要等点播放才开始加载音源（用户感受到的又是「音源跟不上演奏」）。
  clearTimbreCache();
  scheduleTimbrePreload();
}
async function loadFile(file) {
  if (!file) return;
  const lowerName = file.name.toLowerCase();
  const isPdf = file.type === "application/pdf" || lowerName.endsWith(".pdf");
  const isMusicXml = /\.(musicxml|xml|mxl)$/i.test(lowerName);
  const isMidi = /\.(mid|midi)$/i.test(lowerName);
  const isImage = Boolean(file.type?.startsWith("image/")) || /\.(png|jpe?g|webp|bmp|gif)$/i.test(file.name);
  const isAudio = Boolean(file.type?.startsWith("audio/")) || /\.(mp3|wav|m4a|flac|ogg|aac|opus|wma|aiff?)$/i.test(lowerName);
  if (isAudio) {
    // 音频不走「识别乐谱」这条路：它是另一个入口（听歌制谱），提示一下避免用户以为坏了。
    return showToast("音频请用左侧「听歌制谱」里的「从音频制谱…」导入。");
  }
  if (!isPdf && !isImage && !isMusicXml && !isMidi) return showToast("请选择 PDF、图片、MusicXML 或 MIDI 乐谱文件。");
  prepareAudio();          // 声卡初始化要 600ms 左右，趁"载入文件"这段本来就忙的时候做掉
  stopPlayback();
  await destroyPdf();
  disposePartBuses();
  if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
  const token = ++state.loadToken;
  state.file = file;
  // PDF 交给 pdf.js 直接读 ArrayBuffer，MusicXML 在浏览器内解析，两者都不需要 blob URL。
  state.objectUrl = (isPdf || isMusicXml || isMidi) ? null : URL.createObjectURL(file);
  state.pageNumber = 1;
  state.pageCount = 1;
  state.image = null;
  state.lowResPdf = null;
  state.imageOnlyPdf = false;
  state.timeSignatureHint = "";
  state.partOctaves = new Map();
  clearScore();
  state.midiGrouping = "auto";   // 换文件时恢复默认的「自动整理」；切换整理方式走 reloadMidiGrouping
  els.clefSelect.disabled = isMusicXml || isMidi;
  els.jianpuField.hidden = true;   // 简谱设置只在图片/PDF 页面上出现，MusicXML / MIDI 不需要
  els.fileName.textContent = file.name;
  els.fileInfo.textContent = (isMusicXml ? "MusicXML 乐谱" : isMidi ? "MIDI 文件" : isPdf ? "PDF 文档" : "图片文件") + " · " + formatSize(file.size);
  els.currentFile.hidden = false;
  els.recognizeButton.disabled = true;
  els.recognizeLabel.textContent = "正在载入…";
  updateBatchButtons();
  els.pageControls.hidden = true;
  els.scoreHint.textContent = "正在载入谱面";
  try {
    if (isMidi) {
      await loadMidi(file, token);
      return;
    }
    if (isMusicXml) {
      const scoreInfo = await readMusicXmlFile(file);
      if (token !== state.loadToken) return;
      state.pageCount = 1;
      els.canvasWrap.hidden = true;
      applyScoreInfo(scoreInfo, "musicxml");
      if (token !== state.loadToken) return;
      els.recognizeButton.disabled = true;
      els.recognizeLabel.textContent = "已载入符号乐谱";
      els.pageControls.hidden = true;
      els.scoreHint.textContent = scoreInfo.notes.length
        ? "已从 MusicXML 读取音高、声部、休止与节奏位置"
        : "这份乐谱没有可演奏的带音高音符";
      showToast(scoreInfo.notes.length
        ? `已读取 ${scoreInfo.notes.length} 个音符，请校对后试听。`
        : "已读取乐谱，但没有找到可演奏的带音高音符。");
      return;
    }
    if (isPdf) await loadPdf(file, token);
    else await loadImage(file, token);
    if (token !== state.loadToken) return;
    els.recognizeButton.disabled = false;
    els.recognizeLabel.textContent = idleRecognizeLabel();
    els.jianpuField.hidden = false;
    els.jianpuButton.hidden = jianpuAvailable === false;
    els.scoreHint.textContent = "可以开始识别";
  } catch (error) {
    // 文件已被更新的选择取代时，静默退出，不要把旧错误打到新界面上。
    if (token !== state.loadToken) return;
    console.error(error);
    els.recognizeButton.disabled = true;
    els.recognizeLabel.textContent = "识别乐谱";
    els.scoreInfo.hidden = true;
    els.canvasWrap.hidden = true;
    els.emptyState.hidden = false;
    els.scoreHint.textContent = "载入失败";
    showToast(error.message || "文件无法打开，请尝试其他文件。");
  }
}
/**
 * 找出「整段没有音符」的空档（阈值按速度换算成拍数，由调用方传入）。
 *
 * 用在哪：MIDI 导入后提前说明——「只有人声」的 MIDI 里，间奏/伴奏段落本来就没有音符，
 * 播放到那里是**正常静音**（原文件里就没有声音），不是音频故障。不提前说清楚，
 * 用户听到间奏静音会以为播放器坏了（这正是《人是猫》反馈的「音频短暂中断」根因）。
 *
 * @returns {Array<{from:number, to:number}>} 拍位置的空档
 */
function findScoreSilenceGaps(notes, totalBeats, minBeats) {
  const spans = (notes || [])
    .map((note) => {
      const start = Math.max(0, Number(note.startBeat) || 0);
      const duration = Math.max(0.05, Number(note.durationBeats) || 0);
      return [start, start + duration];
    })
    .sort((left, right) => left[0] - right[0]);
  const gaps = [];
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start - cursor >= minBeats) gaps.push({ from: cursor, to: start });
    cursor = Math.max(cursor, end);
  }
  const total = Math.max(Number(totalBeats) || 0, cursor);
  if (total - cursor >= minBeats) gaps.push({ from: cursor, to: total });
  return gaps;
}
/**
 * MIDI 导入：解析 .mid → 生成 MusicXML → 同一份数据驱动三处：
 *   · 乐谱预览：把 MusicXML 交给本机 MuseScore 排版成五线谱 PDF，用和扫描 PDF 一样的分页预览；
 *   · 旋律工作台：MusicXML 再解析回音符/声部（音高、时值、速度、拍号、调号与导出谱完全一致），可试听/校对；
 *   · 导出：MusicXML（可在制谱软件里继续改）+ 五线谱 PDF。
 *
 * 为什么在浏览器里解析：midi.js 是纯函数、有单测；本机没装 MuseScore 时仍能导入/试听/导出 MusicXML，
 * 只是少了五线谱预览——这时会明确告诉用户原因，而不是整页报错。
 */
async function loadMidi(file, token) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const title = file.name.replace(/\.[^.]+$/, "");
  return loadMidiBytes(bytes, title, token, {
    source: "midi", fileName: file.name, fileSize: file.size,
  });
}

/**
 * MIDI 字节 → 界面（MIDI 导入与「听歌制谱」共用）。
 *
 * @param {Uint8Array} bytes SMF 字节
 * @param {string} title 乐谱标题（导出文件名也用它）
 * @param {number} token loadToken，用于丢弃过期结果
 * @param {{source?: "midi"|"audio", fileName?: string, fileSize?: number, provenance?: object}} options
 *        source=audio 时，横幅/文件信息/提示都改用「AI 听歌转写初稿」的说法。
 */
async function loadMidiBytes(bytes, title, token, options = {}) {
  const source = options.source === "audio" ? "audio" : "midi";
  const midiModule = await import("./midi.js");
  const grouping = normalizeMidiGrouping(state.midiGrouping);
  const { musicxml, meta } = midiModule.midiToMusicXml(bytes, { title, grouping });
  if (token !== state.loadToken) return;
  // 生成的 MusicXML 复用 MusicXML 导入的解析路径：音符/声部/休止/速度/拍号/调号完全一致。
  const xmlFile = new File([musicxml], title + ".musicxml", { type: "application/xml" });
  const scoreInfo = await readMusicXmlFile(xmlFile);
  if (token !== state.loadToken) return;
  // 可能有「整段没有音符」的空白（只有人声的 MIDI / 转写只覆盖了部分段落）：
  // 提前写进警告，试听时听到静音就不会误以为是播放故障。
  const tempoForGaps = Math.max(20, Math.min(320, Number(meta.tempo) || 120));
  const minGapBeats = Math.max(1.5, (1.2 * tempoForGaps) / 60);   // 超过约 1.2 秒才算「一段空白」
  const silenceGaps = findScoreSilenceGaps(scoreInfo.notes, scoreInfo.totalBeats, minGapBeats);
  if (silenceGaps.length) {
    const describeGap = (gap) => `${Math.round(gap.from)}–${Math.round(gap.to)} 拍（约 ${((gap.to - gap.from) * 60 / tempoForGaps).toFixed(1)} 秒）`;
    const longest = silenceGaps.slice().sort((left, right) => (right.to - right.from) - (left.to - left.from))
      .slice(0, 3).map(describeGap).join("、");
    scoreInfo.warnings = [...scoreInfo.warnings,
      `${source === "audio" ? "转写结果" : "原 MIDI"}有 ${silenceGaps.length} 段没有音符的空白，例如 ${longest}——这些段落本来就没有人声/伴奏（比如间奏），试听时是正常静音，不是播放故障。`];
  }
  // bytes 留着：用户切换「MIDI 声部整理」方式时要重新转一次谱，不必再读文件。
  state.midiInfo = {
    meta, musicxml, title, pdfBytes: null, bytes, grouping, silenceGaps,
    source, provenance: options.provenance || null,
  };
  // 显示「解析回乐谱后的音符数」：MIDI 原始音符与谱面音符会因连音线合并/和弦差异略有出入，
  // 界面统一用与横幅/旋律工作台一致的数字，避免同一个文件出现两个音符数。
  const noteCount = scoreInfo.notes.length;
  const trackCount = meta.pitchedTracks ?? meta.tracks;
  if (source === "audio") {
    const provenance = options.provenance || {};
    const calibration = audioCalibrationText(provenance.calibration);
    els.fileInfo.textContent = `音频转谱 · ${audioModelLabel(provenance.model)} · ${trackCount} 条轨道 → ${meta.parts} 个声部 / ${noteCount} 个音符`
      + (calibration ? ` · ${calibration}` : "");
  } else {
    els.fileInfo.textContent = `MIDI 文件 · ${formatSize(options.fileSize || bytes.length)} · ${trackCount} 条轨道 → ${meta.parts} 个声部 / ${noteCount} 个音符`;
  }
  els.scoreHint.textContent = "正在把 MIDI 排版成五线谱…";
  // 1) 先排版五线谱（可选步骤：本机没有 MuseScore 就跳过，不影响下面的音符/试听）。
  let previewError = "";
  let pdfReady = false;
  try {
    const response = await fetch("/api/score/to-pdf", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ musicxml, title }),
    });
    if (!response.ok) {
      let message = "";
      try {
        const payload = await response.json();
        message = payload && payload.error ? String(payload.error) : "";
      } catch { /* 错误体不是 JSON，用下面的兜底文案 */ }
      previewError = message || `五线谱排版失败（HTTP ${response.status}）`;
    } else {
      const pdfBytes = await response.arrayBuffer();
      if (token !== state.loadToken) return;
      state.midiInfo.pdfBytes = pdfBytes;
      // 走和扫描 PDF 完全相同的预览路径（pdf.js 分页/缩放/翻页）：乐谱预览里看到的就是真五线谱。
      await loadPdf(new File([pdfBytes], title + ".pdf", { type: "application/pdf" }), token);
      if (token !== state.loadToken) return;
      pdfReady = true;
    }
  } catch (error) {
    console.info("MIDI 五线谱预览不可用：", error);
    previewError = "无法连接本机排版服务";
  }
  if (token !== state.loadToken) return;
  // 2) 再把音符/声部铺到界面（旋律工作台 + 乐谱信息卡）。
  if (!pdfReady) {
    state.pageCount = 1;
    els.canvasWrap.hidden = true;
    els.pageControls.hidden = true;
  }
  applyScoreInfo(scoreInfo, source);
  if (token !== state.loadToken) return;
  updateMidiGroupingUi(meta);
  els.midiExportGroup.hidden = false;
  const modeLabel = midiGroupingLabel(meta.grouping?.requested || grouping, meta.grouping?.applied);
  els.exportMusicXmlButton.title = `导出当前整理方式（${modeLabel}）的 MusicXML；切换「MIDI 声部整理」后可再导出另一份`;
  els.exportStaffPdfButton.title = pdfReady
    ? `把当前整理方式（${modeLabel}）的五线谱下载为 PDF；切换下拉后可再导出另一份`
    : "本机没装 MuseScore（或排版失败）时无法导出五线谱 PDF；可先导出 MusicXML 在制谱软件里打开";
  els.recognizeButton.disabled = true;
  els.recognizeLabel.textContent = source === "audio" ? "已导入音频" : "已导入 MIDI";
  els.pageControls.hidden = !pdfReady || state.pageCount <= 1;
  const keyText = meta.key ? `，调号约 ${meta.key}` : "";
  const timeText = meta.timeSummary ? `，${meta.timeSummary}` : "";
  const groupingText = meta.grouping && meta.grouping.consolidated
    ? `（${trackCount} 条轨道自动整理成 ${meta.parts} 个声部）` : "";
  // 空白段（间奏/伴奏没有人声）——提前说清楚，别让用户以为播放断了。
  const gapText = silenceGaps.length ? ` · 原文件 ${silenceGaps.length} 段空白（试听会静音，非故障）` : "";
  const sourceHint = source === "audio"
    ? "AI 听歌转写初稿：可能有错音、漏音或节奏偏差，请对照原曲校对"
    : "MIDI 不含力度/表情细节，谱面请校对后使用";
  els.scoreHint.textContent = pdfReady
    ? `${modeLabel}：已排版成 ${state.pageCount} 页五线谱 · ${meta.parts} 个声部 ${noteCount} 个音符${groupingText}${gapText} · ♩=${meta.tempo}${timeText}${keyText}。${sourceHint}`
    : `${meta.parts} 个声部 ${noteCount} 个音符已可试听、可导出 MusicXML；${previewError}，所以暂时不能显示五线谱${gapText}。${sourceHint}`;
  if (source === "audio") {
    showToast(pdfReady
      ? `听歌制谱完成：${trackCount} 条轨道 → ${meta.parts} 个声部、${noteCount} 个音符，已排版成 ${state.pageCount} 页五线谱。请对照原曲校对。`
      : `听歌制谱完成：${meta.parts} 个声部、${noteCount} 个音符，可先试听或导出 MusicXML。${previewError ? previewError + "。" : ""}`);
  } else {
    showToast(pdfReady
      ? `已导入 MIDI（${modeLabel}）：${trackCount} 条轨道 → ${meta.parts} 个声部、${noteCount} 个音符，已排版成 ${state.pageCount} 页五线谱。`
      : `已导入 MIDI（${modeLabel}）：${trackCount} 条轨道 → ${meta.parts} 个声部、${noteCount} 个音符。${previewError ? previewError + "。" : ""}可先试听或导出 MusicXML。`);
  }
  return { meta, scoreInfo, pdfReady };
}
/** MIDI 声部整理方式的显示名（导出文件名里也会带上，方便区分导出的哪一份）。 */
function midiGroupingLabel(mode, applied) {
  // 「自动」时按实际落到的模式命名（例如自动识别成阿卡贝拉核心版 → 文件名带「阿卡贝拉6声部」）
  const effective = mode === "auto" ? (applied || "auto") : (mode || "auto");
  return {
    auto: "合并版",
    voices: "分声部",
    melody: "主旋律",
    tracks: "原始逐轨",
    acappella6: "阿卡贝拉6声部",
    acappella10: "阿卡贝拉10声部",
    acappella12: "阿卡贝拉全部轨道",
  }[effective] || "自动整理";
}
const MIDI_GROUPING_MODES = new Set([
  "auto", "voices", "melody", "tracks", "acappella6", "acappella10", "acappella12",
]);
function normalizeMidiGrouping(mode) {
  return MIDI_GROUPING_MODES.has(mode) ? mode : "auto";
}
/** 音域显示：MIDI 音高 → 「G3–G5」这种谱面写法。 */
function midiRangeText(range) {
  if (!Array.isArray(range) || range.length !== 2) return "";
  return `${midiToPitchName(range[0])}–${midiToPitchName(range[1])}`;
}
/**
 * 刷新「MIDI 声部整理」下拉框与说明文字。
 *
 * 为什么要把这件事摆到界面上：很多 MIDI（尤其是人声分轨/多轨工程）一条轨根本不是「一个声部」，
 * 同一条旋律会有重复轨、八度叠唱、三度和声垫、分段补轨。如果默默按轨道数显示声部，
 * 用户会看到「10 个声部」这种明显不对的谱面。这里如实说明「几条轨道 → 几个声部、为什么」，
 * 并把选择权交给用户：
 *   · 合并版：主旋律 + 和声层（精简，适合自己练/看总谱）
 *   · 分声部：合并重复轨后，明显不同的旋律/和声层各自成声部
 *   · 阿卡贝拉分谱：自动识别主唱 1/2、低音、和声高/中/低、结尾叠层、加花，
 *     提供「核心版（排练）」「完整版（含叠层）」「全部轨道（参考）」三种
 *   · 只保留主旋律 / 原始逐轨（逐轨核对）
 */
function updateMidiGroupingUi(meta) {
  if (!els.midiGroupingRow) return;
  els.midiGroupingRow.hidden = false;
  const requested = normalizeMidiGrouping(meta.grouping?.requested || state.midiGrouping);
  if (els.midiGroupingSelect) els.midiGroupingSelect.value = requested;
  const grouping = meta.grouping || {};
  const groups = grouping.groups || [];
  const trackCount = meta.pitchedTracks ?? meta.tracks;
  const stats = grouping.acappellaStats || {};
  const versions = grouping.acappellaVersions || null;
  const describe = (group) => {
    const range = midiRangeText(group.range);
    const rangeText = range ? `，音域 ${range}` : "";
    const trackText = group.tracks?.length > 1 ? `，合并 ${group.tracks.length} 条轨道` : "";
    return `${group.name}（${group.notes} 音${rangeText}${trackText}）`;
  };
  let text;
  if (requested === "tracks") {
    text = `原始逐轨版：${trackCount} 条有音符的轨道 = ${meta.parts} 个声部（名称取自 MIDI 轨道名，供逐轨核对/编曲参考）。`;
  } else if (requested === "melody") {
    text = `只保留主旋律：${meta.parts} 个声部（其余轨道是这条旋律的重复/八度/和声叠加，已省略）。`;
  } else if (requested === "voices") {
    text = `分声部版：同度重复轨已合并，明显不同的旋律/和声层各自成声部，共 ${meta.parts} 个 —— `
      + groups.map(describe).join("；")
      + "。「分段补轨」标注了它在全曲的拍段；导出按钮导出的是当前这一份，切换下拉后可再导出另一份。";
  } else if (requested === "acappella6" || requested === "acappella10" || requested === "acappella12") {
    if (!grouping.acappellaAvailable) {
      text = `没有识别出阿卡贝拉编配结构（至少需要 1 条主唱 + 2 条和声 + 1 条低音：本次 ${trackCount} 条轨道里没凑齐），`
        + `已按 ${meta.parts} 条轨道逐轨显示；可以用「原始逐轨」模式核对后再决定怎么分声部。`;
    } else if (requested === "acappella6") {
      text = `阿卡贝拉 · 核心版（排练主谱）：识别到 ${stats.leads ?? "—"} 条主唱、${stats.harmony ?? "—"} 条和声、1 条低音，`
        + `共 ${meta.parts} 个声部 —— ${groups.map(describe).join("；")}。`
        + `结尾叠层 ${stats.pads ?? 0} 条、加花 ${stats.fills ?? 0} 条不在这版里，可在「完整版 / 全部轨道」查看。`;
    } else if (requested === "acappella10") {
      text = `阿卡贝拉 · 完整演出版：核心 ${versions?.core ?? "—"} 个声部 + 结尾叠层 ${stats.pads ?? 0} 条 = 共 ${meta.parts} 个声部 —— `
        + groups.map(describe).join("；")
        + "。叠层声部主要出现在结尾段（如第 74–82 小节），人数够时按这版排。";
    } else {
      text = `阿卡贝拉 · 全部轨道参考：${meta.parts} 个声部（核心 + 叠层 + 加花小轨）—— `
        + groups.map(describe).join("；")
        + "。这一版用于核对原编曲的所有轨，排练请用核心版或完整版。";
    }
  } else if (grouping.applied === "acappella6") {
    text = `自动识别为「阿卡贝拉编配」：${trackCount} 条人声轨 → 核心 ${meta.parts} 个声部（主唱 1/2 + 和声高/中/低 + 低音）。`
      + `另有 ${stats.pads ?? 0} 条结尾叠层、${stats.fills ?? 0} 条加花未列入；在下拉里可切「完整版 / 全部轨道」，导出按钮导出当前这一份。`;
  } else if (grouping.consolidated) {
    text = `合并版：检测到 ${trackCount} 条轨道其实是同一条旋律的分层/叠录，已自动整理成 ${meta.parts} 个声部：`
      + groups.map((group) => `${group.name}（合并 ${group.tracks.length} 条轨道）`).join("、") + "。";
    if (!groups.some((group) => group.role === "part")) {
      text += "这份 MIDI 里没有独立的伴奏乐器轨（只有这条旋律的分层），所以谱面只有旋律与和声层。";
    }
  } else {
    text = `没有检测到明显的重复/叠加轨道，按 ${meta.parts} 个独立声部导入。`;
  }
  els.midiGroupingHint.textContent = text;
}
/** 用户切换「MIDI 声部整理」方式：重新生成 MusicXML、重新排版（不重新选文件）。 */
async function reloadMidiGrouping(mode) {
  if (!state.midiInfo) return;
  // 音频结果没有真实 File，但 midiInfo 里有原始字节；两种来源都从内存重转，不再读文件。
  const info = state.midiInfo;
  const fileLabel = state.file ? state.file.name : `${info.title}.mid`;
  state.midiGrouping = normalizeMidiGrouping(mode);
  stopPlayback();
  await destroyPdf();
  disposePartBuses();
  const token = ++state.loadToken;
  clearScore();
  state.pageNumber = 1;
  state.pageCount = 1;
  els.fileName.textContent = fileLabel;
  els.recognizeButton.disabled = true;
  els.recognizeLabel.textContent = "正在载入…";
  els.pageControls.hidden = true;
  els.scoreHint.textContent = "正在按新的声部整理方式重新排版…";
  try {
    await loadMidiBytes(info.bytes, info.title, token, {
      source: info.source || "midi",
      fileName: fileLabel,
      fileSize: info.bytes.length,
      provenance: info.provenance || null,
    });
  } catch (error) {
    if (token !== state.loadToken) return;
    console.error(error);
    els.recognizeLabel.textContent = info.source === "audio" ? "已导入音频" : "已导入 MIDI";
    els.scoreHint.textContent = "重新整理失败";
    showToast(error.message || "按新的声部整理方式重新排版失败。");
  }
}

/* ---------------- 听歌制谱（音频 → 多轨 MIDI → 现有 MIDI 管线） ---------------- */

const AUDIO_MAX_BYTES = 120 * 1024 * 1024;

/** 模型档位 → 人话（融合模式不是单个模型）。 */
function audioModelLabel(model) {
  if (model === "ensemble") return "双模型融合";
  return `${model || "medium"} 模型`;
}

/** 自动校准结果 → 一句人话（没有校准时返回空字符串）。 */
function audioCalibrationText(calibration) {
  if (!calibration || !calibration.available) return "";
  const parts = [];
  if (calibration.aligned && Number.isFinite(Number(calibration.alignmentSeconds))) {
    const shift = Number(calibration.alignmentSeconds);
    parts.push(`时间轴${shift < 0 ? "前移" : "后移"} ${Math.abs(shift).toFixed(2)} 秒`);
  }
  if (calibration.tempoFixed && calibration.bpm) parts.push(`${calibration.bpm} BPM`);
  if (calibration.durationCleaned) parts.push("时值已修正");
  return parts.length ? `已自动校准 ${parts.join(" · ")}` : "";
}

/** 更新音频进度条：progress 为 null 时只显示文字（引擎没给百分比就不伪造）。 */
function setAudioProgress(text, progress) {
  if (!els.audioProgress) return;
  els.audioProgress.hidden = false;
  if (els.audioProgressLabel) els.audioProgressLabel.textContent = text || "";
  if (els.audioProgressBar) {
    const value = Number(progress);
    if (Number.isFinite(value)) {
      els.audioProgressBar.style.width = `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
    } else {
      // 不确定进度：给一条短条表示「在跑」，不显示假百分比。
      els.audioProgressBar.style.width = "18%";
    }
  }
}

/** 页面启动时检查一次引擎状态；未安装时给出安装指引，而不是让按钮点了没反应。 */
async function refreshAudioEngineStatus() {
  if (!els.audioEngineHint) return;
  try {
    const response = await fetch("/api/audio/status");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const status = await response.json();
    state.audioEngine = status;
    if (!status.available) {
      els.audioEngineHint.textContent = status.reason || "本机还没安装听歌制谱引擎，请先运行 tools\\install-audio-engine.ps1。";
      els.audioEngineHint.classList.add("is-warning");
      return;
    }
    const engineName = status.engine === "mock" ? "测试引擎（mock）" : status.engine;
    const refineText = status.engine === "mock"
      ? "" : ` · 自动校准${status.refineAvailable ? "可用" : "不可用"}`;
    const allowed = new Set(["small", "medium", "ensemble"]);
    const models = (Array.isArray(status.models) ? status.models : [])
      .filter((name) => allowed.has(name))
      .map((name) => (name === "ensemble" ? "融合" : name));
    const modelText = models.length ? models.join(" / ") : (status.model || "small");
    els.audioEngineHint.textContent = `引擎：${engineName} ${status.version || ""} · 可选模型 ${modelText} · ffmpeg ${status.ffmpegAvailable ? "可用" : "缺失"}${refineText}`;
    els.audioEngineHint.classList.remove("is-warning");
  } catch {
    els.audioEngineHint.textContent = "听歌制谱服务未就绪（服务端可能还是旧版本，请重启谱见）。";
    els.audioEngineHint.classList.add("is-warning");
  }
}

/** 轮询任务直到 ready / failed / cancelled。 */
async function pollAudioJob(jobId, token) {
  const started = Date.now();
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (token !== state.loadToken) throw new Error("已取消");
    const response = await fetch(`/api/audio/jobs/${jobId}`);
    if (!response.ok) throw new Error("任务状态读取失败（任务可能已过期）");
    const job = await response.json();
    if (job.state === "ready") return job;
    if (job.state === "failed") throw new Error((job.error && job.error.message) || "转写失败");
    if (job.state === "cancelled") throw new Error("已取消");
    const elapsed = Math.round((Date.now() - started) / 1000);
    setAudioProgress(job.message || `正在转写…（已用 ${elapsed} 秒）`, job.progress);
    if (Date.now() - started > 60 * 60 * 1000) throw new Error("等待超时");
  }
}

/** 取回转写好的 MIDI，交给现有 loadMidiBytes 全链路。 */
async function loadAudioScore(jobId, job, token) {
  const title = (job.title || "听歌制谱").replace(/\.[^.]+$/, "");
  setAudioProgress("正在取回转写结果…", 1);
  const response = await fetch(`/api/audio/jobs/${jobId}/artifacts/score.mid`);
  if (!response.ok) throw new Error("转写完成但取回 MIDI 失败");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (token !== state.loadToken) return;
  const provenance = {
    jobId, model: job.model, noteCount: job.noteCount, trackCount: job.trackCount,
    partial: job.partial, warnings: (job.report && job.report.warnings) || [],
    calibration: job.calibration || null,
  };
  state.audioInfo = { title, ...provenance };
  // 占位 File：若用户之后切换「MIDI 声部整理」，reloadMidiGrouping 走内存字节，不读盘。
  state.file = new File([bytes], `${title}.mid`, { type: "audio/midi" });
  els.fileName.textContent = title;
  await loadMidiBytes(bytes, title, token, {
    source: "audio",
    fileName: `${title}.mid`,
    fileSize: bytes.length,
    provenance,
  });
  if (token !== state.loadToken) return;
  const partCount = (state.scoreInfo && state.scoreInfo.partNames && state.scoreInfo.partNames.length) || 0;
  // 用谱面解析后的音符数，和横幅/旋律工作台保持一致（MIDI 原始音符与谱面音符可能因连音线合并而差 1）。
  const noteCount = (state.scoreInfo && state.scoreInfo.notes && state.scoreInfo.notes.length) || job.noteCount || "?";
  const calibration = audioCalibrationText(job.calibration);
  els.fileInfo.textContent = `音频转谱 · ${audioModelLabel(job.model)} · ${job.trackCount || "?"} 条轨道 → ${partCount} 个声部 / ${noteCount} 个音符`
    + (calibration ? ` · ${calibration}` : "")
    + (job.partial ? "（预览片段）" : "");
  const fallback = (provenance.warnings || []).find((warning) => String(warning).includes("自动改用"));
  if (fallback) showToast(`提示：${fallback}`);
  const previewNote = (provenance.warnings || []).find((warning) => String(warning).includes("预览片段"));
  if (previewNote) showToast(`提示：${previewNote}`);
}

/** 取消音频任务：DELETE 让服务端停掉子进程，并让轮询立刻退出。 */
async function cancelAudioScore() {
  const jobId = state.audioJobId;
  state.audioJobId = null;
  state.loadToken++;   // 让 startAudioScore 的轮询与收尾全部失效
  if (jobId) {
    try {
      await fetch(`/api/audio/jobs/${jobId}`, { method: "DELETE" });
    } catch { /* 服务不可达时也要把界面恢复 */ }
  }
  els.audioProgress.hidden = true;
  els.audioCancelButton.hidden = true;
  els.recognizeLabel.textContent = "已取消";
  els.scoreHint.textContent = "已取消听歌制谱。";
  showToast("已取消听歌制谱。");
}

/** 从音频开始制谱：上传 → 轮询 → 取回 MIDI → 走现有管线。 */
async function startAudioScore(file) {
  if (!file) return;
  if (file.size > AUDIO_MAX_BYTES) return showToast("音频超过 120 MB，请先裁剪成更短的片段。");
  const engine = state.audioEngine;
  if (engine && !engine.available) {
    showToast(engine.reason || "本机还没安装听歌制谱引擎，请先运行 tools\\install-audio-engine.ps1。");
    els.audioOptions.hidden = false;
    refreshAudioEngineStatus();
    return;
  }
  const model = (els.audioModelSelect && els.audioModelSelect.value) || "small";
  const seconds = Number((els.audioSecondsInput && els.audioSecondsInput.value) || 0);

  // 音频走独立的载入流程：先清掉当前乐谱，避免转写完成后残留上一个文件的声部/播放状态。
  prepareAudio();
  stopPlayback();
  await destroyPdf();
  disposePartBuses();
  if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
  const token = ++state.loadToken;
  state.file = file;
  state.objectUrl = null;
  state.pageNumber = 1;
  state.pageCount = 1;
  state.image = null;
  state.lowResPdf = null;
  state.imageOnlyPdf = false;
  state.timeSignatureHint = "";
  state.partOctaves = new Map();
  state.midiGrouping = "tracks";   // 多乐器先按原始逐轨展示；用户可切 auto/voices
  if (els.midiGroupingSelect) els.midiGroupingSelect.value = "tracks";
  clearScore();
  state.audioInfo = { title: file.name.replace(/\.[^.]+$/, ""), model, partial: seconds > 0 };
  els.currentFile.hidden = false;
  els.fileName.textContent = state.audioInfo.title;
  els.fileInfo.textContent = "音频文件 · " + formatSize(file.size) + " · 正在转写…";
  els.recognizeButton.disabled = true;
  els.recognizeLabel.textContent = "正在听歌制谱…";
  els.pageControls.hidden = true;
  els.midiExportGroup.hidden = true;
  els.audioOptions.hidden = false;
  els.audioCancelButton.hidden = false;
  setAudioProgress("正在上传到本机引擎…", null);
  try {
    const response = await fetch("/api/audio/transcribe", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Audio-Filename": encodeURIComponent(file.name),
        "X-Audio-Options": JSON.stringify({ model, seconds, instruments: [] }),
      },
      body: file,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `提交失败（HTTP ${response.status}）`);
    const jobId = payload.jobId;
    state.audioJobId = jobId;
    if (token !== state.loadToken) return;
    const job = await pollAudioJob(jobId, token);
    if (token !== state.loadToken) return;
    await loadAudioScore(jobId, job, token);
  } catch (error) {
    if (token !== state.loadToken) return;
    console.info("听歌制谱失败：", error);
    showToast(`听歌制谱失败：${error.message || error}`);
    els.recognizeLabel.textContent = "听歌制谱失败";
    els.scoreHint.textContent = error.message || "听歌制谱失败，请重试。";
  } finally {
    els.audioProgress.hidden = true;
    els.audioCancelButton.hidden = true;
    if (state.audioJobId) state.audioJobId = null;
  }
}

/** 导出文件名：优先用 MIDI 文件名（去掉后缀），清掉文件名非法字符。 */
function midiExportBaseName() {
  const raw = (state.midiInfo && state.midiInfo.title) || (state.file ? state.file.name.replace(/\.[^.]+$/, "") : "MIDI 导入");
  const safe = String(raw).replace(/[\\/:*?"<>|]/g, "_").trim().slice(0, 80);
  return safe || "MIDI 导入";
}
/** 把内存数据下载成本地文件（导出按钮共用）。 */
function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // 稍后再释放：部分浏览器需要 URL 在 click 之后还存活一小会儿才开始下载。
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
/** 导出 MusicXML：客户端直接下载生成的文本，不需要服务端。导出的是「当前整理方式」这一份。 */
function exportMidiMusicXml() {
  if (!state.midiInfo) return showToast("当前乐谱不是从 MIDI 导入的，没有可导出的 MusicXML。");
  const modeLabel = midiGroupingLabel(state.midiGrouping, state.midiInfo?.meta?.grouping?.applied);
  const blob = new Blob([state.midiInfo.musicxml], { type: "application/vnd.recordare.musicxml+xml;charset=utf-8" });
  downloadBlob(blob, `${midiExportBaseName()}-${modeLabel}.musicxml`);
  showToast(`已导出 MusicXML（${modeLabel}）：可在 MuseScore 等制谱软件里继续修改、打印；切换「MIDI 声部整理」后可再导出另一份。`);
}
/** 导出五线谱 PDF：优先用预览时已经排版好的结果，没有再请求一次 MuseScore。 */
async function exportMidiStaffPdf() {
  const info = state.midiInfo;
  if (!info) return showToast("当前乐谱不是从 MIDI 导入的，没有可导出的五线谱。");
  const button = els.exportStaffPdfButton;
  if (button) button.disabled = true;
  try {
    let pdfBytes = info.pdfBytes;
    if (!pdfBytes) {
      const response = await fetch("/api/score/to-pdf", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ musicxml: info.musicxml, title: info.title }),
      });
      if (!response.ok) {
        let message = "";
        try {
          const payload = await response.json();
          message = payload && payload.error ? String(payload.error) : "";
        } catch { /* 错误体不是 JSON */ }
        return showToast(message || "五线谱排版失败，暂时无法导出 PDF。");
      }
      pdfBytes = await response.arrayBuffer();
      info.pdfBytes = pdfBytes;   // 缓存：再次导出不再排版
    }
    const modeLabel = midiGroupingLabel(state.midiGrouping, state.midiInfo?.meta?.grouping?.applied);
    downloadBlob(new Blob([pdfBytes], { type: "application/pdf" }), `${midiExportBaseName()}-${modeLabel}.pdf`);
    showToast(`已导出五线谱 PDF（${modeLabel}）。`);
  } catch (error) {
    console.error(error);
    showToast("导出五线谱失败：无法连接本机排版服务。");
  } finally {
    if (button) button.disabled = false;
  }
}
async function loadImage(file, token) {
  const image = new Image();
  image.src = state.objectUrl;
  await image.decode();
  if (token !== state.loadToken) return;
  const scale = Math.min(1, 2600 / Math.max(image.naturalWidth, image.naturalHeight));
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  setCanvasSize(width, height);
  const ctx = els.scoreCanvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(image, 0, 0, width, height);
  state.image = image;   // 识谱时用原图重新缩放到更清晰的分辨率（见 omrPageBlob）
  els.fileInfo.textContent = "图片文件 · " + formatSize(file.size) + " · " + image.naturalWidth + " × " + image.naturalHeight;
}
async function loadPdf(file, token) {
  let pdfjs;
  try {
    // pdf.js 已随项目本地分发（vendor/pdfjs），离线可用，不再依赖 CDN。
    pdfjs = await import("./vendor/pdfjs/pdf.mjs");
  } catch {
    throw new Error("PDF 阅读组件载入失败（vendor/pdfjs 缺失或被拦截）。可将 PDF 页面另存为图片后再导入。");
  }
  if (token !== state.loadToken) return;
  pdfjs.GlobalWorkerOptions.workerSrc = "./vendor/pdfjs/pdf.worker.mjs";
  const pdfBytes = await file.arrayBuffer();
  state.pdfBytes = pdfBytes;   // 速度 OCR 读 PDF 文字层要用
  // 注意：pdf.js 会接管（detach）传进去的 ArrayBuffer，之后不能再读；
  // 分辨率检测要用原始字节，所以给它一份副本。
  const document = await pdfjs.getDocument({ data: pdfBytes.slice(0) }).promise;
  if (token !== state.loadToken) {
    try { await document.destroy(); } catch { /* 已被取代，尽力释放即可 */ }
    return;
  }
  state.pdf = document;
  state.pageCount = document.numPages;
  // 图片型（扫描/截图）PDF：先量一下每页位图的有效分辨率，太低就提前提醒用户。
  state.lowResPdf = detectLowResolutionPdf(pdfBytes, state.pageCount);
  state.imageOnlyPdf = detectImageOnlyPdf(pdfBytes, state.pageCount);
  if (state.lowResPdf) {
    showToast(`这份 PDF 是「图片型」文档：每页只是一张约 ${state.lowResPdf.dpi} DPI 的位图，谱面字号很小，识别准确率会明显下降。想更准请换 300 DPI 以上的清晰扫描件或矢量 PDF。`);
  } else if (state.imageOnlyPdf) {
    showToast("这份 PDF 每页是一张位图（不是矢量谱）：已自动按高分辨率识别；图片型谱的识别准确率仍会低于矢量 PDF，建议识别后逐音校对。");
  }
  els.pageControls.hidden = state.pageCount <= 1;
  await renderPdfPage(1, token);
  if (token !== state.loadToken) return;
  // 多页 PDF 才提供"整本识别"：五线谱走 recognizeAllPages，简谱走 recognizeAllJianpuPages，
  // 一次操作把整本谱识别并跨页拼成一份连续乐谱（否则单页识别只会替换当前结果）。
  updateBatchButtons();
}
/**
 * 判断这份 PDF 是不是「图片型」文档、以及每页位图的有效分辨率。
 *
 * 为什么要在意：有些 PDF 每页只是一张位图（扫描件、截图、手机导出的谱）。pdf.js 渲染时
 * 只能把它放大——放大不会长出细节，而 OMR 引擎（Audiveris）恰恰对字号/线宽很敏感。
 * 实测一份 154 DPI 的合唱缩编谱：读出的「4 拍小节」只占 14%；正常扫描件（300 DPI）不会这样。
 * 明确告诉用户「是源文件分辨率不够」，比让用户以为识别功能坏了更有用。
 *
 * 做法：直接看 PDF 字节里的图片对象（/Subtype /Image 的 /Width、/Height）和页面尺寸
 * （/MediaBox），估算 DPI。对象流压缩过的 PDF 找不到这些关键字就返回 null（宁可不说，也不误报）。
 */
function detectLowResolutionPdf(bytes, pageCount) {
  try {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const text = new TextDecoder("latin1").decode(data);
    const images = [];
    const marker = /\/Subtype\s*\/Image/g;
    let matched;
    while ((matched = marker.exec(text)) && images.length < 64) {
      const slice = text.slice(matched.index, matched.index + 800);
      const width = /\/Width\s+(\d+)/.exec(slice);
      const height = /\/Height\s+(\d+)/.exec(slice);
      if (width && height) images.push({ width: Number(width[1]), height: Number(height[1]) });
    }
    // 不是「每页一张图」的版式（例如矢量谱 + 个别装饰图），不在这一条里判断。
    if (images.length < pageCount) return null;
    if (/\/Font/.test(text)) return null;
    const mediaBox = /\/MediaBox\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]/.exec(text);
    if (!mediaBox) return null;
    const pageWidthPt = Math.abs(Number(mediaBox[3]) - Number(mediaBox[1]));
    const pageHeightPt = Math.abs(Number(mediaBox[4]) - Number(mediaBox[2]));
    if (!(pageWidthPt > 0 && pageHeightPt > 0)) return null;
    const dpis = images
      .map((image) => Math.max(image.width / (pageWidthPt / 72), image.height / (pageHeightPt / 72)))
      .sort((a, b) => a - b);
    const dpi = dpis[Math.floor(dpis.length / 2)];
    return dpi > 0 && dpi < 220 ? { dpi: Math.round(dpi), pages: images.length } : null;
  } catch (error) {
    console.info("PDF 分辨率检测跳过：", error);
    return null;
  }
}

/**
 * 判断这份 PDF 是不是「每页就是一张位图、完全没有文字/矢量谱」的图片型文档。
 *
 * 为什么单独判断：detectLowResolutionPdf 只认「DPI 低」的图片型 PDF；
 * 但《绒花》这类 PDF 内嵌的是 661 DPI 的 1-bit 扫描位图——DPI 很高、细节却被
 * 按矢量谱的 2600px 渲染白白丢掉一大半。为真时识谱图放大到 4200px，
 * 文字层接口（pdf-layout / tempo-text）也不用再试（必然读不到）。
 *
 * 与低清判断共用的条件：PDF 里没有 /Font（纯图片），且图片对象数 ≥ 页数。
 * 对象流压缩过的 PDF 找不到这些关键字时返回 false（宁可少放大，也不误判）。
 */
function detectImageOnlyPdf(bytes, pageCount) {
  try {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const text = new TextDecoder("latin1").decode(data);
    if (/\/Font/.test(text)) return false;
    const marker = /\/Subtype\s*\/Image/g;
    let count = 0;
    while (marker.exec(text) && count < 64) count += 1;
    return count >= Math.max(1, pageCount);
  } catch (error) {
    console.info("PDF 图片型检测跳过：", error);
    return false;
  }
}

/**
 * 渲染一页「给速度 OCR 用」的高清图（3 倍 + 轻度锐化）。
 *
 * 为什么不用 OMR 图：实测《在山魔王的宫殿》第 1 页 5 处速度标记，
 * OMR 图（2970×4200）只能检出 2 个等号；3 倍显示图（约 3676×5200）5 处全部检出、
 * 数字也全部读对。速度记号是普通文字，比五线谱符号更依赖分辨率。
 */
async function tempoPageBlob(number, token) {
  if (!state.pdf) return null;
  try {
    const page = await state.pdf.getPage(number);
    if (token !== state.loadToken) return null;
    const scale = 3;
    const canvas = await renderPdfPageCanvas(page, scale, token);
    if (!canvas) return null;
    return canvasToBlob(canvas, "image/png", 1);
  } catch (error) {
    console.info("速度 OCR 渲染失败：", error);
    return null;
  }
}

/**
 * 把 PDF 的某一页渲染到离屏画布（显示与识谱共用）。
 * @param {object} page pdf.js 的 page 对象
 * @param {number} scale 渲染倍率
 */
async function renderPdfPageCanvas(page, scale, token) {
  const viewport = page.getViewport({ scale });
  const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
  const offscreen = document.createElement("canvas");
  offscreen.width = width;
  offscreen.height = height;
  const context = offscreen.getContext("2d", { willReadFrequently: true });
  // 高分辨率整页渲染时开启高质量平滑：位图型 PDF 放大后边缘更干净，利于二值化。
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.fillStyle = "#fff";
  context.fillRect(0, 0, width, height);
  await page.render({ canvasContext: context, viewport }).promise;
  if (token !== state.loadToken) return null;
  return offscreen;
}

/**
 * 轻度锐化（unsharp mask）：把放大后发虚的谱线/符头边缘提回来。
 *
 * 为什么不自己写高斯卷积：canvas 自带的 `filter = "blur(2.2px)"` 由浏览器原生实现，
 * 比逐像素卷积快得多（12MP 页面约 0.2 秒）；这里只做一次逐像素的 unsharp 合成：
 *   out = gray + amount * (gray - blur)，差值小于 threshold 的视为纸面噪点、不放大。
 * 实测（《有我》p2）：同样的 Audiveris，锐化后「4 拍小节」从 43% 提到 86%。
 */
function sharpenCanvas(canvas, { amount = 1.3, threshold = 4, blurPx = 2.2 } = {}) {
  const width = canvas.width, height = canvas.height;
  if (!width || !height) return canvas;
  const blurred = document.createElement("canvas");
  blurred.width = width;
  blurred.height = height;
  const blurredContext = blurred.getContext("2d");
  blurredContext.fillStyle = "#fff";
  blurredContext.fillRect(0, 0, width, height);
  blurredContext.filter = `blur(${blurPx}px)`;
  blurredContext.drawImage(canvas, 0, 0);
  blurredContext.filter = "none";
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const source = context.getImageData(0, 0, width, height);
  const blurData = blurredContext.getImageData(0, 0, width, height);
  const pixels = source.data;
  const blur = blurData.data;
  for (let index = 0; index < pixels.length; index += 4) {
    const gray = (pixels[index] * 299 + pixels[index + 1] * 587 + pixels[index + 2] * 114) / 1000;
    const blurGray = (blur[index] * 299 + blur[index + 1] * 587 + blur[index + 2] * 114) / 1000;
    const diff = gray - blurGray;
    let value = Math.abs(diff) >= threshold ? gray + amount * diff : gray;
    value = value < 0 ? 0 : value > 255 ? 255 : value;
    pixels[index] = value;
    pixels[index + 1] = value;
    pixels[index + 2] = value;
    pixels[index + 3] = 255;
  }
  context.putImageData(source, 0, 0);
  return canvas;
}

/**
 * 识谱用的整页画布（高分辨率）：逐系统识别要把系统从这张图上裁下来，所以直接返回画布。
 *
 * 为什么不能直接用显示画布：显示画布长边只有 2600px，缩编谱的符头只有几个像素；
 * 而且显示画布导出的是 JPEG（0.92），小音符上的压缩噪点会让引擎认错符头/符干。
 * 实测这份文件（《有我》）：JPEG 2600px 时第 1 页连拍号都读丢；PNG + 4.5× 后拍号、8vb 谱号都能读对。
 */
async function omrPageCanvas(number, token = state.loadToken) {
  if (state.pdf) {
    const page = await state.pdf.getPage(Math.max(1, Math.min(number, state.pageCount)));
    const base = page.getViewport({ scale: 1 });
    // 图片型低清 PDF：放大渲染（见常量处的实测）；正常 PDF：保持原像素量、只换 PNG。
    const scale = state.lowResPdf
      ? Math.min(OMR_RENDER_SCALE, OMR_MAX_LONG_EDGE / Math.max(base.width, base.height))
      : state.imageOnlyPdf
        // 图片型 PDF（整页位图）：内置位图往往比 2600px 精细得多（《绒花》是 661 DPI），
        // 按矢量谱的 2600px 渲染会把谱线/符头细节丢掉一半以上，所以直接用到上限。
        ? Math.min(OMR_RENDER_SCALE, OMR_MAX_LONG_EDGE / Math.max(base.width, base.height))
        : Math.min(OMR_VECTOR_MAX_SCALE, OMR_VECTOR_LONG_EDGE / Math.max(base.width, base.height));
    let canvas = await renderPdfPageCanvas(page, scale, token);
    // 图片型低清 PDF：放大后锐化——但第 1 页不锐化。
    // 因为谱面的速度标记（♩ = 66）只印在第 1 页、要靠 OCR 读出来，而锐化会让 OCR 读丢它；
    // 后面的页没有速度标记，锐化只会让符头/符干更清楚（实测 p2 43%→86%、p5 25%→96% 的「4 拍小节」占比）。
    if (canvas && state.lowResPdf && number > 1) canvas = sharpenCanvas(canvas);
    return canvas;
  }
  if (state.image) {
    // 图片文件：用原图重新缩放（放大到约 OMR_TARGET_LONG_EDGE；特别大的图缩到上限），
    // 而不是用缩到 2600px 的显示画布。
    const longEdge = Math.max(state.image.naturalWidth, state.image.naturalHeight);
    const scale = Math.min(2.5, OMR_TARGET_LONG_EDGE / Math.max(1, longEdge));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(state.image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(state.image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(state.image, 0, 0, canvas.width, canvas.height);
    // 图片只有一页：用较轻的锐化，兼顾音符识别与「谱面速度文字」的 OCR。
    return sharpenCanvas(canvas, { amount: 1.0 });
  }
  return els.scoreCanvas;
}

async function omrPageBlob(number, token = state.loadToken) {
  const canvas = await omrPageCanvas(number, token);
  return canvas ? canvasToBlob(canvas, "image/png") : null;
}

/** 把一张画布二值化（供谱表/小节线检测）。 */
function binaryFromCanvas(canvas) {
  const width = canvas.width, height = canvas.height;
  const pixels = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, width, height).data;
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = Math.round(pixels[p] * 0.299 + pixels[p + 1] * 0.587 + pixels[p + 2] * 0.114);
  }
  return { binary: binarize(gray), width, height };
}

/** 从画布裁一块并转成 PNG（逐系统识别用；PNG 无损，符头/符干边缘不会被压糊）。 */
/**
 * 从画布裁一块并转成 PNG（逐系统识别用；PNG 无损，符头/符干边缘不会被压糊）。
 *
 * 关键：默认把裁片**放大 2 倍**再送引擎。实测（《敕勒歌》第 8 页系统1）同一张裁片：
 *   · 原尺寸：Audiveris 把印刷的 6/4 读成 **3/4**、漏掉小节末的音（71 个音）；
 *   · 放大 2×：读对 **6/4 + 4/4**、内容到第 6 拍、112 个音；
 *   · 整本 19 个系统放大 2× 后：末页原本漏读的小节线也读出来了（4 小节 vs 3 小节），
 *     第 9 页第 2 系统恢复成 2 小节，总发声音符 1780（原尺寸约 1660）。
 * 放大只是像素插值，不改变谱面内容；代价是请求体变大、识别慢一些（本机约 1.5–2 倍），
 * 但准确率提升是值得的（用户明确要求「再多 token 都在所不惜」）。
 */
function cropCanvasToBlob(canvas, box, { scale = OMR_CROP_UPSCALE, maxWidth = OMR_CROP_MAX_WIDTH } = {}) {
  const safeScale = Math.max(1, Math.min(scale, maxWidth / Math.max(1, box.width)));
  const offscreen = document.createElement("canvas");
  offscreen.width = Math.max(1, Math.round(box.width * safeScale));
  offscreen.height = Math.max(1, Math.round(box.height * safeScale));
  const context = offscreen.getContext("2d");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.fillStyle = "#fff";
  context.fillRect(0, 0, offscreen.width, offscreen.height);
  context.drawImage(canvas, box.x, box.y, box.width, box.height, 0, 0, offscreen.width, offscreen.height);
  return canvasToBlob(offscreen, "image/png");
}

/**
 * 把一页的谱表按「系统」切块（裁剪框带上下留白：上面放速度/力度/排练记号，下面放歌词/力度）。
 *
 * 为什么逐系统送识谱：整页送给 Audiveris 时，它会把一页里的两个系统当成「同一声部的连续小节」，
 * 声部互相错位（《敕勒歌》实测 8 个声部、钢琴被拆成 2 个、中间出现整段空拍）；
 * 一个系统单独裁出来识别，系统内所有声部天然对齐，钢琴也稳定合成一个声部。
 *
 * 分系统用 detectSystems（竖线连接判据）而不是固定间距：缩编合唱谱常把
 * 「钢琴独奏 2 行 / Solo+钢琴 3 行 / 四声部+钢琴 6 行」混排在同一页，
 * 系统内间距有时比系统间距还大（《绒花》第 2 页 199px vs 216px），按间距切必错。
 */
function detectSystemCrops(binary, width, height, staves) {
  const systems = detectSystems(binary, width, height, staves);
  const crops = [];
  systems.forEach((system, index) => {
    if (!system.length) return;
    const first = system[0], last = system[system.length - 1];
    const spacing = Number(first.spacing) || 10;
    const nextFirst = index + 1 < systems.length ? systems[index + 1][0] : null;
    const previousLast = index > 0 ? systems[index - 1][systems[index - 1].length - 1] : null;
    // 上方留白要能包住系统顶上的速度/排练/力度记号：图片型谱（如《绒花》）的
    // 「♩=60-65」印在第一行谱表上方约 170px（4200px 渲染）处，留白太小就被切掉、读不到速度。
    let top = Math.max(0, Math.round(first.top - Math.max(56, spacing * 9)));
    let bottom = Math.min(height, Math.round(last.bottom + Math.max(52, spacing * 9)));
    // 相邻系统之间从空隙中线切开，避免裁到邻系统的音符。
    if (previousLast) top = Math.max(top, Math.round((previousLast.bottom + first.top) / 2));
    if (nextFirst) bottom = Math.min(bottom, Math.round((last.bottom + nextFirst.top) / 2));
    crops.push({
      index,
      staves: system,
      x: 0,
      y: top,
      width,
      height: Math.max(1, bottom - top),
      firstStaffTop: first.top,
      lastStaffBottom: last.bottom,
      spacing,
    });
  });
  return crops;
}

async function renderPdfPage(number, token = state.loadToken) {
  if (!state.pdf) return;
  const targetPage = Math.max(1, Math.min(number, state.pageCount));
  state.pageNumber = targetPage;
  const renderToken = ++state.renderToken;
  const page = await state.pdf.getPage(targetPage);
  const base = page.getViewport({ scale: 1 });
  // 显示只需要 2600px 长边（CSS 再缩放）；识谱另走 omrPageBlob 的高分辨率渲染。
  const scale = Math.min(3.8, 2600 / Math.max(base.width, base.height));
  const viewport = page.getViewport({ scale });
  if (renderToken !== state.renderToken || token !== state.loadToken) return;
  const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
  // 先渲染到离屏画布，再把最终结果贴到可见画布：这样连点翻页时不会对同一画布并发调用 render()。
  const offscreen = await renderPdfPageCanvas(page, scale, token);
  if (!offscreen) return;
  if (renderToken !== state.renderToken || token !== state.loadToken) return;
  setCanvasSize(width, height);
  const ctx = els.scoreCanvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(offscreen, 0, 0);
  els.pageLabel.textContent = targetPage + " / " + state.pageCount;
  els.prevPage.disabled = targetPage <= 1;
  els.nextPage.disabled = targetPage >= state.pageCount;
  refreshScoreOverlay();
}
function removeCurrentFile() {
  stopPlayback();
  disposePartBuses();
  state.loadToken++;
  // 若正在听歌制谱，顺手让服务端取消，避免后台白跑几分钟。
  if (state.audioJobId) {
    const jobId = state.audioJobId;
    state.audioJobId = null;
    fetch(`/api/audio/jobs/${jobId}`, { method: "DELETE" }).catch(() => {});
  }
  if (els.audioProgress) els.audioProgress.hidden = true;
  if (els.audioCancelButton) els.audioCancelButton.hidden = true;
  destroyPdf();
  if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
  state.file = null;
  state.objectUrl = null;
  els.fileInput.value = "";
  els.currentFile.hidden = true;
  els.recognizeButton.disabled = true;
  els.recognizeLabel.textContent = "识别乐谱";
  els.clefSelect.disabled = false;
  updateBatchButtons();
  els.canvasWrap.hidden = true;
  els.emptyState.hidden = false;
  els.pageControls.hidden = true;
  clearScore();
}

// 谱线检测、谱表分组与二值化已移到 staff.js（纯函数，可单元测试）。
function naturalMidi(letter, octave) {
  const semitones = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  return (octave + 1) * 12 + semitones[letter];
}
function pitchForStaffStep(step, clef) {
  const bottomNotes = {
    treble: { letter: "E", octave: 4 },
    bass: { letter: "G", octave: 2 },
    alto: { letter: "F", octave: 3 },
    tenor: { letter: "D", octave: 3 },
  };
  const bottom = bottomNotes[clef] || bottomNotes.treble;
  const letters = ["C", "D", "E", "F", "G", "A", "B"];
  let index = letters.indexOf(bottom.letter) + step;
  const octave = bottom.octave + Math.floor(index / 7);
  index = ((index % 7) + 7) % 7;
  const letter = letters[index];
  return { name: letter + octave, midi: naturalMidi(letter, octave) };
}
function headScore(binary, width, height, cx, cy, spacing, staffRows) {
  const rx = Math.max(3, spacing * 0.42), ry = Math.max(2, spacing * 0.29);
  let ink = 0, samples = 0;
  for (let dy = -Math.ceil(ry); dy <= Math.ceil(ry); dy++) {
    const y = Math.round(cy + dy);
    if (y < 0 || y >= height || staffRows.has(y)) continue;
    for (let dx = -Math.ceil(rx); dx <= Math.ceil(rx); dx++) {
      if (dx * dx / (rx * rx) + dy * dy / (ry * ry) > 1) continue;
      const x = Math.round(cx + dx);
      if (x < 0 || x >= width) continue;
      samples++;
      ink += binary[y * width + x];
    }
  }
  return samples ? ink / samples : 0;
}
function hasStem(binary, width, height, x, y, spacing) {
  for (const side of [-1, 1]) {
    const sx = Math.round(x + side * spacing * 0.34);
    let ink = 0, samples = 0;
    for (let dy = -Math.round(spacing * 2.7); dy <= Math.round(spacing * 2.7); dy++) {
      if (Math.abs(dy) < spacing * 0.48) continue;
      const sy = Math.round(y + dy);
      if (sy < 0 || sy >= height || sx < 0 || sx >= width) continue;
      samples++;
      ink += binary[sy * width + sx];
    }
    if (samples > 3 && ink / samples > 0.62) return true;
  }
  return false;
}
/** 读取当前画布并二值化——识别流程的公共前置步骤。 */
function readPageBinary() {
  const canvas = els.scoreCanvas;
  const width = canvas.width, height = canvas.height;
  const pixels = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, width, height).data;
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = Math.round(pixels[p] * 0.299 + pixels[p + 1] * 0.587 + pixels[p + 2] * 0.114);
  }
  return { binary: binarize(gray), width, height };
}
/**
 * 浏览器内的粗略估算：只针对**单行谱表**。
 * 未安装专业引擎时用它兜底，结果带置信分，界面会标成"待校对"。
 */
function estimateStaffNotes(staff, binary, width, height, clef) {
  const spacing = staff.spacing;
  const staffRows = new Set();
  for (const y of staff.lines) for (let dy = -1; dy <= 1; dy++) staffRows.add(Math.round(y + dy));
  const raw = [], bottomY = staff.bottom, scanStep = Math.max(1, Math.round(spacing / 8));
  const left = Math.max(0, Math.round(staff.left ?? 0));
  const right = Math.min(width, Math.round(staff.right ?? width));
  for (let step = -8; step <= 19; step++) {
    const targetY = bottomY - step * spacing / 2;
    if (targetY < 0 || targetY >= height) continue;
    const hits = [];
    for (let x = left; x < right; x += scanStep) {
      let best = 0, bestY = targetY;
      for (let offset = -2; offset <= 2; offset++) {
        const score = headScore(binary, width, height, x, targetY + offset, spacing, staffRows);
        if (score > best) { best = score; bestY = targetY + offset; }
      }
      if (best >= 0.34) hits.push({ x, y: bestY, score: best });
    }
    const groups = [];
    for (const hit of hits) {
      const last = groups[groups.length - 1];
      if (last && hit.x - last[last.length - 1].x <= spacing * 0.68) last.push(hit);
      else groups.push([hit]);
    }
    for (const group of groups) {
      const best = group.reduce((a, b) => a.score >= b.score ? a : b);
      const pitch = pitchForStaffStep(step, clef);
      const stem = hasStem(binary, width, height, best.x, best.y, spacing);
      const duration = !stem && best.score < 0.49 ? "whole" : (!stem && best.score < 0.55 ? "half" : "quarter");
      raw.push({ name: pitch.name, midi: pitch.midi, x: group.reduce((sum, h) => sum + h.x, 0) / group.length, y: best.y, duration, score: best.score });
    }
  }
  raw.sort((a, b) => a.x - b.x || b.y - a.y);
  const events = [];
  for (const note of raw) {
    const last = events[events.length - 1];
    if (last && note.x - last.x <= spacing * 0.72) {
      if (!last.notes.some((item) => item.midi === note.midi)) last.notes.push(note);
      last.x = last.notes.reduce((sum, item) => sum + item.x, 0) / last.notes.length;
    } else events.push({ x: note.x, notes: [note] });
  }
  const notes = [];
  let startBeat = 0;
  events.forEach((event, eventId) => {
    const eventLength = Math.max(...event.notes.map((note) => durationBeats[note.duration] || 1));
    event.notes.forEach((note) => notes.push({
      id: makeId(), eventId, pitch: note.name, midi: note.midi, duration: note.duration,
      durationBeats: durationBeats[note.duration] || 1, startBeat, x: note.x, y: note.y,
      // 符头打分直接带出来当作置信度，让用户能看出哪些音是"猜"的。
      confidence: Number.isFinite(note.score) ? note.score : Number.NaN,
    }));
    startBeat += eventLength;
  });
  return { notes, tempo: 84, measureCount: 0, warnings: [], clef: CLEF_NAME_TO_SIGN[clef] || "" };
}
const CLEF_NAME_TO_SIGN = { treble: "G2", bass: "F4", alto: "C3", tenor: "C4" };
/**
 * 画（或取）谱面叠加层的「静态底图」：谱表框 + 每个音符的小圆点。
 *
 * 为什么单独缓存：OMR 识别出来的大谱有几千个带坐标的音符，原来鼠标在音符列表上
 * 每移动一行就把这几千个圆点整个重画一遍，单次几十毫秒——用户感受到的就是「卡」。
 * 底图只在「音符集合变了（renderNotes）/ 谱表框变了 / 画布尺寸变了」时才重画，
 * 悬停和点选只做一次 drawImage + 画当前高亮，单次降到 1–2 毫秒。
 */
function overlayBaseCanvas(notes, boxes) {
  const signature = state.overlayEpoch + "|" + notes.length + "|"
    + (boxes ? boxes.length : 0) + "|" + els.overlayCanvas.width + "x" + els.overlayCanvas.height;
  if (state.overlayBase && state.overlayBaseSignature === signature) return state.overlayBase;
  const canvas = document.createElement("canvas");
  canvas.width = els.overlayCanvas.width;
  canvas.height = els.overlayCanvas.height;
  const ctx = canvas.getContext("2d");
  // 多行谱表时把每行谱表的识别区域画出来，便于确认切分是否正确。
  if (boxes && boxes.length > 1) {
    boxes.forEach((staff) => {
      const left = Number.isFinite(staff.left) ? staff.left : 0;
      const right = Number.isFinite(staff.right) ? staff.right : canvas.width;
      ctx.beginPath();
      ctx.rect(left, staff.top - 3, right - left, staff.bottom - staff.top + 6);
      ctx.fillStyle = "rgba(71, 113, 93, .035)";
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(71, 113, 93, .16)";
      ctx.stroke();
    });
  }
  // 音符的纵坐标可以由音高精确推算（横坐标不能，所以不画点），
  // 例外：简谱/图片识别会回传音符在页面上的真实像素坐标，这类音符直接画点。
  for (const note of notes) {
    if (!Number.isFinite(note.x) || !Number.isFinite(note.y)) continue;
    ctx.beginPath();
    ctx.arc(note.x, note.y, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(71, 113, 93, .55)";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(note.x, note.y, 5, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(120, 167, 132, .19)";
    ctx.fill();
    ctx.lineWidth = 1.7;
    ctx.strokeStyle = "rgba(67, 117, 79, .82)";
    ctx.stroke();
  }
  state.overlayBase = canvas;
  state.overlayBaseSignature = signature;
  return canvas;
}

function drawNoteOverlay(notes, focusedNoteId = null, staffBoxes = null) {
  const ctx = els.overlayCanvas.getContext("2d");
  const boxes = staffBoxes || state.staffBoxes;
  const focusedNote = focusedNoteId ? notes.find((note) => note.id === focusedNoteId) : null;
  // 底图（几千个点）直接贴上来；没有聚焦时到这里就结束了
  clearOverlay();
  ctx.drawImage(overlayBaseCanvas(notes, boxes), 0, 0);
  if (!focusedNote) return;
  const focusedStaff = boxes ? boxes[focusedNote.staffIndex] : null;
  // 当前音符：高亮圈
  if (Number.isFinite(focusedNote.x) && Number.isFinite(focusedNote.y)) {
    ctx.beginPath();
    ctx.arc(focusedNote.x, focusedNote.y, 8, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(220, 145, 103, .35)";
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = "rgba(180, 92, 55, .95)";
    ctx.stroke();
  }
  // 当前谱表：整行加亮
  if (focusedStaff) {
    const left = Number.isFinite(focusedStaff.left) ? focusedStaff.left : 0;
    const right = Number.isFinite(focusedStaff.right) ? focusedStaff.right : els.overlayCanvas.width;
    ctx.beginPath();
    ctx.rect(left, focusedStaff.top - 3, right - left, focusedStaff.bottom - focusedStaff.top + 6);
    ctx.fillStyle = "rgba(71, 113, 93, .10)";
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = "rgba(71, 113, 93, .55)";
    ctx.stroke();
  }
  // 音高基准线（横坐标不可靠，只画纵坐标线帮助对准谱表）
  if (focusedStaff && focusedNote.pitch) {
    const match = /^([A-Ga-g])(?:\(([-+]?\d+(?:\.\d+)?)\)|(##|bb|#|b))?(-?\d{1,2})$/.exec(focusedNote.pitch.trim());
    if (match) {
      const y = yForPitch(match[1].toUpperCase(), Number(match[4]), focusedStaff, focusedNote.clefName || "treble");
      const left = Number.isFinite(focusedStaff.left) ? focusedStaff.left : 0;
      const right = Number.isFinite(focusedStaff.right) ? focusedStaff.right : els.overlayCanvas.width;
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = "rgba(180, 92, 55, .85)";
      ctx.stroke();
      ctx.restore();
      ctx.beginPath();
      ctx.arc(left + 10, y, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(180, 92, 55, .95)";
      ctx.fill();
    }
  }
}
/**
 * 按「当前显示的是哪一页」重画（或清掉）谱面上的音符点。
 *
 * 识别结果只与它被识别时的那一页（state.scorePage）坐标对应：
 * 翻页到别的页时**结果仍然保留**（可继续试听、导出、校对），只是不画坐标点，
 * 因为谱表几何 / 简谱像素坐标都只对那一页有效。整本合并结果与 MusicXML 没有单页坐标，传 null。
 */
function refreshScoreOverlay() {
  if (state.notes.length && state.scorePage !== null && state.scorePage === state.pageNumber) {
    drawNoteOverlay(state.notes, null, state.staffBoxes);
  } else {
    clearOverlay();
  }
}
function focusNearestScoreNote(event) {
  const bounds = els.overlayCanvas.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const x = (event.clientX - bounds.left) * els.overlayCanvas.width / bounds.width;
  const y = (event.clientY - bounds.top) * els.overlayCanvas.height / bounds.height;
  let nearest = null, nearestDistance = Infinity;
  for (const note of state.notes) {
    if (!Number.isFinite(note.x) || !Number.isFinite(note.y)) continue;
    const distance = Math.hypot(note.x - x, note.y - y);
    if (distance < nearestDistance) { nearest = note; nearestDistance = distance; }
  }
  // 引擎结果没有音符坐标：改成按谱表行定位——点哪一行就跳到该行第一个音符。
  if (!nearest || nearestDistance > 42) {
    const boxes = state.staffBoxes;
    if (!boxes) return;
    let staffIndex = -1;
    boxes.forEach((staff, index) => {
      if (y >= staff.top - 8 && y <= staff.bottom + 8) staffIndex = index;
    });
    if (staffIndex < 0) return;
    const first = state.notes.find((note) => note.staffIndex === staffIndex);
    if (!first) return;
    const row = Array.from(els.noteList.querySelectorAll(".note-row")).find((item) => item.dataset.noteId === first.id);
    if (!row) return;
    row.scrollIntoView({ block: "center" });
    row.querySelector(".note-pitch")?.focus();
    drawNoteOverlay(state.notes, first.id);
    return;
  }
  const row = Array.from(els.noteList.querySelectorAll(".note-row")).find((item) => item.dataset.noteId === nearest.id);
  if (!row) return;
  row.scrollIntoView({ block: "nearest" });
  row.querySelector(".note-pitch")?.focus();
  drawNoteOverlay(state.notes, nearest.id);
}
function parsePitch(value) {
  const match = /^([A-Ga-g])(?:\(([-+]?\d+(?:\.\d+)?)\)|(##|bb|#|b))?(-?\d{1,2})$/.exec(value.trim());
  if (!match) return null;
  const letter = match[1].toUpperCase(), accidental = match[3] || "", octave = Number(match[4]);
  const alteration = match[2] !== undefined ? Number(match[2]) : ({ "##": 2, "#": 1, b: -1, bb: -2, "": 0 })[accidental];
  const midi = naturalMidi(letter, octave) + alteration;
  if (midi < 0 || midi > 127) return null;
  return { label: letter + (match[2] !== undefined ? `(${match[2]})` : accidental) + octave, midi };
}
function formatBeatCount(beats) {
  return Number.isInteger(beats) ? String(beats) : String(Number(beats.toFixed(3)));
}
/**
 * 把一个音符建成可编辑的一行（音高 / 起拍 / 时值 / 删除）。
 *
 * 性能关键（8419 音的谱实测，整表重绘 732 ms → 约 100 ms）：
 *   · 不给每行挂 8 个事件监听，改成整个列表一套事件委托（见 installNoteListDelegation）：
 *     8419 行 × 8 = 6.7 万个监听，单是挂监听就要约 0.4 秒；
 *   · 时值不再用「每行一个 19 项 <select>」：19 个 option × 8419 行 = 16 万个 DOM 节点，
 *     单是建这些节点就占了大半渲染时间。改成轻量按钮 + 全局共用的弹出菜单。
 */
function buildNoteRow(note, index) {
  const row = document.createElement("div");
  row.className = "note-row";
  if (isLowConfidence(note)) row.classList.add("is-low-confidence");
  row.hidden = state.onlyLowConfidence && !isLowConfidence(note);
  row.dataset.noteId = note.id;
  row.dataset.eventId = String(note.eventId);
  row.dataset.partKey = voiceIdentity(note);
  const rowParts = [note.partName, note.voice ? `声部 ${note.voice}` : ""].filter(Boolean).join(" · ");
  const confidenceText = isLowConfidence(note) ? ` · 置信度偏低（${note.confidence.toFixed(2)}），建议校对` : "";
  row.title = rowParts + confidenceText;
  const indexLabel = document.createElement("span");
  indexLabel.className = "note-index";
  indexLabel.textContent = String(index + 1).padStart(2, "0");
  indexLabel.tabIndex = 0;
  indexLabel.setAttribute("role", "button");
  indexLabel.title = "点击设为选区起点，Shift+点击设为终点";
  const input = document.createElement("input");
  input.className = "note-pitch";
  input.type = "text";
  input.value = note.pitch;
  input.setAttribute("aria-label", "音符音高");
  input.autocomplete = "off";
  input.spellcheck = false;
  const startInput = document.createElement("input");
  startInput.className = "note-onset";
  startInput.type = "number";
  startInput.min = "0";
  startInput.step = "any";
  startInput.value = formatBeatCount(Number(note.startBeat) || 0);
  startInput.setAttribute("aria-label", "音符起拍（以四分音符为一拍）");
  startInput.title = "从乐曲开始计算的拍数，以四分音符为一拍";
  const durationButton = document.createElement("button");
  durationButton.className = "note-duration";
  durationButton.type = "button";
  durationButton.dataset.duration = note.duration;
  durationButton.textContent = durationLabelFor(note);
  durationButton.setAttribute("aria-label", "音符时值");
  durationButton.title = "点击选择时值";
  const deleteButton = document.createElement("button");
  deleteButton.className = "delete-note";
  deleteButton.type = "button";
  deleteButton.title = "删除音符";
  deleteButton.setAttribute("aria-label", "删除音符");
  deleteButton.textContent = "×";
  row.append(indexLabel, input, startInput, durationButton, deleteButton);
  if (state.noteRowById) state.noteRowById.set(note.id, row);
  return row;
}

/** 时值按钮上显示的文字；自定义时值显示「原值 X 拍」。 */
function durationLabelFor(note) {
  if (note.duration !== "custom") {
    const found = durations.find((entry) => entry[0] === note.duration);
    if (found) return found[1];
  }
  return `原值 ${formatBeatCount(beatsForNote(note))} 拍`;
}

/** 从行列里的任意子元素找到它所属的音符对象（事件委托用）。 */
function noteFromRowElement(element) {
  const row = element && element.closest ? element.closest(".note-row") : null;
  if (!row || !state.noteById) return null;
  return state.noteById.get(row.dataset.noteId) || null;
}

/** 点音符设置选区（原点击行 / 点序号的行为，保持不变）。 */
function applyNoteSelection(note, extend) {
  state.selection = extend && state.selection
    ? { anchorId: state.selection.anchorId, focusId: note.id }
    : { anchorId: note.id, focusId: note.id };
  markSelectedRows();
  updateSelectionUi();
}

/**
 * 整个音符列表只挂一套事件监听（而不是每行 8 个）。
 * 行里的控件用 class / data-* 区分，音符对象通过 state.noteById 查。
 */
function installNoteListDelegation() {
  if (state.noteListDelegated || !els.noteList) return;
  state.noteListDelegated = true;
  els.noteList.addEventListener("click", (event) => {
    const row = event.target.closest(".note-row");
    if (!row) return;
    const note = noteFromRowElement(row);
    if (!note) return;
    if (event.target.closest(".delete-note")) {
      state.notes = state.notes.filter((item) => item.id !== note.id);
      renderNotes();
      updatePartControls();
      refreshScoreOverlay();
      return;
    }
    if (event.target.closest(".note-duration")) {
      openDurationMenu(event.target.closest(".note-duration"), note);
      return;
    }
    // 输入框 / 其它按钮自己有交互，不当作"设选区"
    if (event.target.closest("input, button, select")) return;
    applyNoteSelection(note, event.shiftKey);
  });
  els.noteList.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const indexLabel = event.target.closest(".note-index");
    if (!indexLabel) return;
    const note = noteFromRowElement(indexLabel);
    if (!note) return;
    event.preventDefault();
    applyNoteSelection(note, event.shiftKey);
  });
  els.noteList.addEventListener("change", (event) => {
    const input = event.target;
    if (input.classList.contains("note-pitch")) {
      const note = noteFromRowElement(input);
      if (!note) return;
      const parsed = parsePitch(input.value);
      if (!parsed) {
        input.setCustomValidity("请输入音名，如 C4、F#4、Bb3 或 C(+0.5)4");
        input.reportValidity();
        input.value = note.pitch;
        input.setCustomValidity("");
        return;
      }
      note.pitch = parsed.label;
      note.midi = parsed.midi;
      updatePlaybackReady();
      return;
    }
    if (input.classList.contains("note-onset")) {
      const note = noteFromRowElement(input);
      if (!note) return;
      const rawStartBeat = input.value.trim();
      const startBeat = Number(rawStartBeat);
      if (!rawStartBeat || !Number.isFinite(startBeat) || startBeat < 0) {
        input.setCustomValidity("起拍需要是大于或等于 0 的数字。");
        input.reportValidity();
        input.value = formatBeatCount(Number(note.startBeat) || 0);
        input.setCustomValidity("");
        return;
      }
      note.startBeat = startBeat;
      updatePlaybackReady();
    }
  });
  els.noteList.addEventListener("focusin", (event) => {
    const note = noteFromRowElement(event.target);
    if (note) drawNoteOverlay(state.notes, note.id);
  });
  els.noteList.addEventListener("focusout", () => {
    state.hoverRow = null;
    drawNoteOverlay(state.notes);
  });
  els.noteList.addEventListener("mouseover", (event) => {
    const row = event.target.closest(".note-row");
    if (!row || row === state.hoverRow) return;
    state.hoverRow = row;
    const note = noteFromRowElement(row);
    if (note) drawNoteOverlay(state.notes, note.id);
  });
  els.noteList.addEventListener("mouseout", (event) => {
    const row = event.target.closest(".note-row");
    if (!row || row !== state.hoverRow) return;
    const next = event.relatedTarget && event.relatedTarget.closest
      ? event.relatedTarget.closest(".note-row")
      : null;
    if (next === row) return;
    state.hoverRow = null;
    drawNoteOverlay(state.notes);
  });
  // 菜单是 fixed 定位的：列表一滚动或窗口一改大小就收起来，避免飘在错的地方。
  els.noteList.addEventListener("scroll", closeDurationMenu, { passive: true });
  window.addEventListener("resize", closeDurationMenu);
}

/** 建（或取）全局唯一的时值选择菜单。19 个选项只建一次，所有行共用。 */
function ensureDurationMenu() {
  if (state.durationMenu) return state.durationMenu;
  const menu = document.createElement("div");
  menu.className = "duration-menu";
  menu.hidden = true;
  menu.setAttribute("role", "menu");
  for (const [value, label] of durations) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "duration-menu-item";
    item.dataset.duration = value;
    item.setAttribute("role", "menuitem");
    item.textContent = label;
    menu.append(item);
  }
  const custom = document.createElement("button");
  custom.type = "button";
  custom.className = "duration-menu-item";
  custom.dataset.duration = "custom";
  custom.setAttribute("role", "menuitem");
  custom.hidden = true;   // 只有当前音符本来就是「自定义时值」时才显示
  menu.append(custom);
  menu.addEventListener("click", (event) => {
    const item = event.target.closest(".duration-menu-item");
    const note = state.durationMenuNote;
    if (!item || !note) return;
    closeDurationMenu();
    applyNoteDuration(note, item.dataset.duration);
  });
  // 点菜单外面就关（capture 阶段，先于其它 click 处理）
  document.addEventListener("pointerdown", (event) => {
    if (!state.durationMenu || state.durationMenu.hidden) return;
    if (state.durationMenu.contains(event.target)) return;
    if (event.target.closest && event.target.closest(".note-duration")) return;
    closeDurationMenu();
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeDurationMenu();
  });
  document.body.append(menu);
  state.durationMenu = menu;
  return menu;
}

/** 在某个时值按钮旁边弹出菜单。 */
function openDurationMenu(button, note) {
  const menu = ensureDurationMenu();
  state.durationMenuNote = note;
  const custom = menu.querySelector('[data-duration="custom"]');
  if (custom) {
    custom.hidden = note.duration !== "custom";
    if (!custom.hidden) custom.textContent = durationLabelFor(note);
  }
  for (const item of menu.children) {
    item.classList.toggle("is-active", item.dataset.duration === note.duration);
  }
  menu.hidden = false;
  const rect = button.getBoundingClientRect();
  const menuHeight = menu.offsetHeight;
  const menuWidth = menu.offsetWidth;
  const spaceBelow = window.innerHeight - rect.bottom;
  const top = spaceBelow >= menuHeight + 8 ? rect.bottom + 4 : Math.max(8, rect.top - menuHeight - 4);
  const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.left - 40));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function closeDurationMenu() {
  if (!state.durationMenu || state.durationMenu.hidden) return;
  state.durationMenu.hidden = true;
  state.durationMenuNote = null;
}

/** 应用时值：只改音符模型和这一行的按钮文字，不重绘整表。 */
function applyNoteDuration(note, value) {
  note.duration = value;
  if (durationBeats[value]) note.durationBeats = durationBeats[value];
  const row = state.noteRowById && state.noteRowById.get(note.id);
  const button = row && row.querySelector(".note-duration");
  if (button) {
    button.dataset.duration = value;
    button.textContent = durationLabelFor(note);
  }
}

/** 一个「小节 × 声部」块；entries 形如 [{note, index}]。 */
function buildVoiceBlock(name, entries) {
  const block = document.createElement("div");
  block.className = "measure-voice";
  const label = document.createElement("div");
  label.className = "measure-voice-name";
  label.textContent = `${name} · ${entries.length} 个音`;
  block.append(label);
  for (const entry of entries) block.append(buildNoteRow(entry.note, entry.index));
  return block;
}

/** 小节序号（0 起）：优先用 MusicXML 的小节号，其次 measureIndex，最后按拍数推算。 */
function measureIndexForNote(note, beatsPerMeasure) {
  const measureNumber = Number(note.measure);
  const explicit = Number(note.measureIndex);
  if (note.measure !== undefined && note.measure !== null && note.measure !== "" && Number.isFinite(measureNumber)) {
    return Math.max(0, Math.floor(measureNumber - 1));
  }
  if (note.measureIndex !== undefined && note.measureIndex !== null && Number.isFinite(explicit)) {
    return Math.max(0, Math.floor(explicit));
  }
  return Math.floor((Number(note.startBeat) || 0) / beatsPerMeasure + 1e-6);
}

/** 只刷新某个声部的音高文本框（切八度用）：8419 音的谱全表重绘约 730 ms，这里约 3 ms。 */
function updatePartPitchRows(partKey) {
  if (!state.noteRowById || !state.noteRowById.size) {
    renderNotes();
    return;
  }
  const part = String(partKey);
  let missing = false;
  for (const note of state.notes) {
    if (voiceIdentity(note) !== part) continue;
    const row = state.noteRowById.get(note.id);
    if (!row) { missing = true; continue; }
    const input = row.querySelector(".note-pitch");
    if (input) input.value = note.pitch;
  }
  // 列表被截断时，没渲染的行本来就不存在，换八度不需要整表重绘（否则十几万行会卡几秒）。
  if (missing && !state.noteRowsCapped) renderNotes();
}

/**
 * 复制声部后只把新声部的行插进已有小节，不重绘整张表。
 *
 * 8419 音的谱全表重绘约 730 ms；复制一个 2112 音的声部只需要建 2112 行（约 30 ms）。
 * 新块追加在每小节末尾（声部面板里仍按名字排序，不影响使用）。
 */
function appendPartNoteRows(partKey, newNotes) {
  if (!newNotes.length || !state.noteById || !els.noteList.querySelector(".measure-group")) {
    renderNotes();
    return;
  }
  const per = beatsPerMeasureFromSummary(state.scoreInfo && state.scoreInfo.timeSummary);
  const baseIndex = state.notes.length - newNotes.length;   // 新音符都在数组末尾
  const byMeasure = new Map();
  for (let offset = 0; offset < newNotes.length; offset += 1) {
    const note = newNotes[offset];
    const measureIndex = measureIndexForNote(note, per);
    if (!byMeasure.has(measureIndex)) byMeasure.set(measureIndex, []);
    byMeasure.get(measureIndex).push({ note, index: baseIndex + offset });
  }
  const name = partDisplayName(partKey, newNotes[0].partName || "旋律");
  // 先把「空声部块」插进去（几十个块，很快），行在下一帧开始分批填：
  // 这样点「复制成新声部」立刻返回，几千行的谱也不会冻结界面。
  const pending = [];
  for (const [measureIndex, entries] of byMeasure) {
    const group = (state.measureGroups && state.measureGroups.get(measureIndex))
      || els.noteList.querySelector(`.measure-group[data-measure="${measureIndex + 1}"]`);
    if (!group) continue;
    entries.sort((left, right) => (Number(left.note.startBeat) || 0) - (Number(right.note.startBeat) || 0));
    const block = document.createElement("div");
    block.className = "measure-voice";
    const label = document.createElement("div");
    label.className = "measure-voice-name";
    label.textContent = `${name} · ${entries.length} 个音`;
    block.append(label);
    group.append(block);
    pending.push({ group, block, entries, cursor: 0, counted: false });
  }
  for (const note of newNotes) state.noteById.set(note.id, note);
  if (!pending.length) {
    // 列表被截断时，新声部的行可能落在截断范围之后：不渲染行即可，绝不能再整表重绘。
    if (state.noteRowsCapped) return;
    renderNotes();
    return;
  }
  if (newNotes.length <= 300) {
    fillNoteRows(pending, Infinity, Infinity);
    return;
  }
  state.rowFillPending = (state.rowFillPending || 0) + 1;
  const step = () => {
    const finished = fillNoteRows(pending, 180, 6);
    if (!finished) {
      requestAnimationFrame(step);
      return;
    }
    state.rowFillPending = Math.max(0, (state.rowFillPending || 1) - 1);
  };
  requestAnimationFrame(step);
}

/**
 * 把待填的行填进对应的声部块（每帧有行数/毫秒预算，用完先返回 false，下一帧再继续）。
 * @returns {boolean} 是否全部填完
 */
function fillNoteRows(pending, maxRows, maxMs) {
  const startedAt = performance.now();
  let built = 0;
  for (const item of pending) {
    while (item.cursor < item.entries.length) {
      if (built >= maxRows || performance.now() - startedAt > maxMs) return false;
      const entry = item.entries[item.cursor];
      item.block.append(buildNoteRow(entry.note, entry.index));
      item.cursor += 1;
      built += 1;
    }
    if (!item.counted) {
      const meta = item.group.querySelector(".measure-head span");
      if (meta) {
        const current = Number(String(meta.textContent).replace(/[^\d]/g, "")) || 0;
        meta.textContent = `${current + item.entries.length} 个音`;
      }
      item.counted = true;
    }
  }
  return true;
}

/** 等「渐进填行」全部完成（调试/测试用，避免读到半成品）。 */
function whenNoteRowsIdle() {
  if (!state.rowFillPending) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (!state.rowFillPending) resolve();
      else setTimeout(check, 30);
    };
    check();
  });
}
/**
 * 把音符按「小节 → 声部」分组。
 *
 * 用户要的是「左边第几小节，右边这个小节里从上到下的几个声部」，
 * 而不是一长条按时间排列、找一句要翻半天的平铺列表。
 */
function groupNotesByMeasure() {
  const per = beatsPerMeasureFromSummary(state.scoreInfo && state.scoreInfo.timeSummary);
  const measures = new Map();
  state.notes.forEach((note, index) => {
    // measure（跨页合并时已经按前面各页小节数累加）最可靠；
    // 直接用 measureIndex 的话，第 2 页的音会和第 1 页撞在同一小节里。
    const measureIndex = measureIndexForNote(note, per);
    if (!measures.has(measureIndex)) measures.set(measureIndex, new Map());
    const voices = measures.get(measureIndex);
    const key = voiceIdentity(note);
    if (!voices.has(key)) {
      voices.set(key, { key, name: partDisplayName(key, note.partName || "旋律"), items: [] });
    }
    voices.get(key).items.push({ note, index });
  });
  return [...measures.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([measureIndex, voices]) => {
      const list = [...voices.values()]
        .sort((left, right) => {
          const [leftHead, leftNumber] = partSortKey(left.key);
          const [rightHead, rightNumber] = partSortKey(right.key);
          return leftHead.localeCompare(rightHead) || leftNumber - rightNumber;
        })
        .map((voice) => ({
          ...voice,
          items: voice.items.sort((left, right) => (Number(left.note.startBeat) || 0) - (Number(right.note.startBeat) || 0)),
        }));
      return {
        measureIndex,
        voices: list,
        count: list.reduce((sum, voice) => sum + voice.items.length, 0),
      };
    });
}

function renderNotes() {
  const renderStartedAt = performance.now();
  els.noteList.replaceChildren();
  installNoteListDelegation();
  // 超大乐谱（十几万个音，通常是批量复制出来的叠加层）只渲染前 NOTE_ROW_RENDER_LIMIT 行；
  // 用户点「显示全部」才全渲染（会很慢，但这是用户自己的选择）。
  const rowLimit = state.showAllNoteRows ? Infinity : NOTE_ROW_RENDER_LIMIT;
  state.noteRowsCapped = state.notes.length > rowLimit;
  updateNoteLimitBanner();
  // 行索引 & 音符索引：事件委托靠它从 DOM 找回音符对象。
  state.noteRowById = new Map();
  state.noteById = new Map();
  state.overlayEpoch += 1;   // 音符集合变了：谱面叠加层底图作废
  state.overlayBase = null;
  for (const note of state.notes) state.noteById.set(note.id, note);
  state.measureGroups = new Map();
  state.hoverRow = null;
  if (!state.notes.length) {
    els.notesEmpty.hidden = false;
    els.noteList.append(els.notesEmpty);
  } else {
    els.notesEmpty.hidden = true;
    const measures = groupNotesByMeasure();
    // 先攒在 DocumentFragment 里一次插入：8419 行时比分多次 append 少很多重排。
    const fragment = document.createDocumentFragment();
    let renderedRows = 0;
    for (const measure of measures) {
      if (renderedRows >= rowLimit) break;
      const group = document.createElement("section");
      group.className = "measure-group";
      group.dataset.measure = String(measure.measureIndex + 1);
      const head = document.createElement("div");
      head.className = "measure-head";
      const title = document.createElement("strong");
      title.textContent = `第 ${measure.measureIndex + 1} 小节`;
      const meta = document.createElement("span");
      meta.textContent = `${measure.count} 个音`;
      head.append(title, meta);
      group.append(head);
      for (const voice of measure.voices) {
        if (renderedRows >= rowLimit) break;
        const slice = renderedRows + voice.items.length <= rowLimit
          ? voice.items
          : voice.items.slice(0, rowLimit - renderedRows);
        if (!slice.length) continue;
        group.append(buildVoiceBlock(voice.name, slice));
        renderedRows += slice.length;
      }
      group.hidden = Boolean(state.onlyLowConfidence) && !group.querySelector(".note-row:not([hidden])");
      state.measureGroups.set(measure.measureIndex, group);
      fragment.append(group);
    }
    els.noteList.append(fragment);
    if (els.measureJumpInput) els.measureJumpInput.max = String(measures.length ? measures[measures.length - 1].measureIndex + 1 : 1);
  }
  els.lowConfidenceButton.hidden = !hasLowConfidenceNotes();
  // 只有带谱面坐标的结果（图片路径）才有 overlay 圆点；MusicXML 导入没有坐标，别显示误导性的图例。
  els.scoreLegend.hidden = !state.notes.some((note) => Number.isFinite(note.x) && Number.isFinite(note.y));
  markSelectedRows();
  updateSelectionUi();
  const renderMs = Math.round(performance.now() - renderStartedAt);
  // 只有真的慢（>150 ms）才上报，避免正常编辑刷屏
  if (renderMs > 150) reportUiPerf("render-notes", { ms: renderMs, rows: state.noteRowById ? state.noteRowById.size : 0 });
}

/**
 * 更新音符列表上方的「只显示前 N 行」提示条（超大乐谱时出现）。
 *
 * 为什么不虚拟滚动：行里是可编辑输入框、时值菜单、选中等交互，虚拟化改动风险大；
 * 而「只渲染前 1.2 万行 + 一键显示全部」已经能把用户真实遇到的十几万行谱子
 * 从「卡顿/没声」救回来，播放和导出本来就包含全部音符。
 */
function updateNoteLimitBanner() {
  const banner = els.noteLimitBanner;
  if (!banner) return;
  if (!state.noteRowsCapped) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  banner.textContent = `这份乐谱有 ${state.notes.length} 个音，为保证流畅，列表只显示前 ${NOTE_ROW_RENDER_LIMIT} 行`
    + `（播放 / 导出 / MIDI 仍包含全部音符）。`;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "text-button small";
  button.textContent = "显示全部（可能卡）";
  button.addEventListener("click", () => {
    state.showAllNoteRows = true;
    renderNotes();
    showToast("正在渲染全部音符行……如果卡住，刷新页面即可恢复只显示前 1.2 万行。");
  });
  banner.append(" ", button);
}

/** 在音符列表里跳到第 index 小节（1 起），并短暂高亮小节标题。 */
function jumpToMeasureInList(index) {
  const target = Math.max(1, Math.floor(Number(index) || 1));
  const group = els.noteList.querySelector(`.measure-group[data-measure="${target}"]`);
  if (!group) {
    if (state.noteRowsCapped) {
      showToast(`这份乐谱有 ${state.notes.length} 个音，列表只渲染了前 ${NOTE_ROW_RENDER_LIMIT} 行；`
        + `第 ${target} 小节在截断范围之后，点列表上方的「显示全部」才能看到（会比较卡）。`);
    } else {
      showToast(`没有找到第 ${target} 小节。`);
    }
    return;
  }
  const listBox = els.noteList.getBoundingClientRect();
  const groupBox = group.getBoundingClientRect();
  els.noteList.scrollTop += groupBox.top - listBox.top - 2;
  group.classList.add("is-highlight");
  clearTimeout(state.measureHighlightTimer);
  state.measureHighlightTimer = setTimeout(() => group.classList.remove("is-highlight"), 1400);
}
// 常用声部名预设：零乐理用户不用自己打字，点一下就能把「声部1」改成谱面上的叫法。
const PART_NAME_PRESETS = [
  "女高1", "女高2", "女中", "男高", "男中", "男低", "女声", "男声",
  "童声", "独唱", "领唱", "合唱", "钢琴", "伴奏", "旋律",
  "SOPRANO", "ALTO", "TENOR", "BASS", "PIANO",
];
const PART_NAME_CUSTOM = "自定义…";
// 判定一个声部是不是钢琴伴奏：识别结果里钢琴声部的名字通常是 Piano/钢琴。
const looksLikePiano = (name) => /piano|钢琴|伴奏/i.test(name || "");

/** 声部标识 -> 当前显示名（用户改过就用改后的名字）。 */
function partDisplayName(key, fallback) {
  return state.partNames.get(key) || fallback;
}
// 声部排序：按标识里的数字自然排序（P1<P2<…<P10、staff-1<…、jianpu-1<…），
// 这样合唱谱的声部自上而下的顺序与谱面一致，钢琴伴奏排在最后。
function partSortKey(key) {
  const matched = String(key).match(/^(.*?)(\d+)$/);
  return matched ? [matched[1], Number(matched[2])] : [String(key), 0];
}

/** 收集当前乐谱里的声部（每个 part 一行），返回 [{ key, name, count, piano }]。 */
function collectParts() {
  // 缓存：播放（声部总线/声像）和分块导出会反复要声部列表；几十声部 × 几万音符时
  // 旧实现每次重扫全部音符 → O(声部数 × 音符数)，是「几十声部就卡死」的直接原因之一。
  if (state.partsCache && state.partsCacheSource === state.notes
    && state.partsCacheNotes === state.notes.length
    && state.partsCacheExpected === state.expectedParts) {
    return state.partsCache;
  }
  const groups = new Map();
  for (const note of state.notes) {
    const key = voiceIdentity(note);
    if (!groups.has(key)) {
      const fallback = note.partName || "乐谱";
      groups.set(key, {
        key, fallback, count: 0, name: partDisplayName(key, fallback),
        piano: looksLikePiano(note.partName),
      });
    }
    groups.get(key).count += 1;
  }
  // 本页/本曲应该有、但这批音符里一个音都没有的声部（例如第 1 页的陶笛整页休止）：
  // 也列成 0 音行，用户才不会以为「陶笛被裁掉了」。
  if (state.expectedPartsSource && state.expectedPartsSource === state.scoreInfo) {
    for (const expected of state.expectedParts || []) {
      if (!expected || !expected.key || groups.has(expected.key)) continue;
      const fallback = expected.name || "乐谱";
      groups.set(expected.key, {
        key: expected.key, fallback, count: 0, name: partDisplayName(expected.key, fallback),
        piano: looksLikePiano(fallback), silent: true,
      });
    }
  }
  const parts = [...groups.values()];
  parts.sort((a, b) => {
    const [aHead, aNum] = partSortKey(a.key);
    const [bHead, bNum] = partSortKey(b.key);
    return aHead.localeCompare(bHead) || aNum - bNum;
  });
  state.partsCache = parts;
  state.partsCacheNotes = state.notes.length;
  state.partsCacheSource = state.notes;
  state.partsCacheExpected = state.expectedParts;
  return parts;
}

/** 当前声部面板里勾选/最近操作的声部（加厚声部的来源）。 */
function focusedPartKey() {
  const parts = collectParts();
  if (!parts.length) return null;
  if (state.selectedParts instanceof Set) {
    const enabled = parts.filter((part) => state.selectedParts.has(part.key));
    if (enabled.length === 1) return enabled[0].key;
  }
  return parts[0].key;
}

/**
 * 把一个声部复制成新声部（加厚层次用）。
 *
 * 为什么要复制音符而不是只改音色：一份乐谱里「同一段旋律用两种乐器齐奏」在数据上就是两条音轨，
 * 复制成独立 part 之后，勾选、音量、音色、播放、MIDI 导出、MusicXML 导出全部照常生效，
 * 不需要为「加厚」单独写一套特殊的播放逻辑。
 *
 * @param {string} sourceKey 源声部
 * @param {{semitones?: number, name?: string, timbre?: string}} options
 *        semitones：整体移调半音（高/低八度叠加用 ±12）；name：新声部名；timbre：新声部音色
 * @returns {{key: string, name: string, count: number} | null}
 */
/**
 * 性能遥测：把「用户在真实电脑上点一次操作花了多久」上报到本机服务器。
 *
 * 为什么需要：只看开发机上的数字判断不了用户为什么还觉得卡——真实乐谱有多少音符、
 * 什么浏览器、机器几核，都会改变结论。这里把慢操作的关键阶段耗时 POST 到本机
 * /api/perf（serve.py 只写本地日志 .cache/perf/ui-perf.jsonl，不联网、不收集乐谱内容），
 * 用户正常使用就能留下证据，不用教他开控制台。
 */
let uiPerfSeq = 0;
function reportUiPerf(event, detail = {}) {
  try {
    uiPerfSeq += 1;
    const payload = {
      seq: uiPerfSeq,
      event,
      at: new Date().toISOString(),
      notes: state.notes.length,
      parts: state.partNames ? state.partNames.size : 0,
      measures: state.scoreInfo ? state.scoreInfo.measureCount : 0,
      source: state.recognitionSource,
      ua: navigator.userAgent,
      cores: navigator.hardwareConcurrency || 0,
      memory: navigator.deviceMemory || null,
      dpr: window.devicePixelRatio || 1,
      width: window.innerWidth,
      height: window.innerHeight,
      detail,
    };
    fetch("/api/perf", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {});
  } catch (error) {
    // 上报失败绝不影响功能
  }
}

function duplicatePart(sourceKey, options = {}) {
  const perf = { t0: performance.now(), sourceKey, existingNotes: state.notes.length };
  const source = state.notes.filter((note) => voiceIdentity(note) === sourceKey);
  if (!source.length) {
    showToast("这个声部还没有音符，先识别或添加音符再叠加。");
    return null;
  }
  const semitones = Math.round(Number(options.semitones) || 0);
  const baseName = options.name || (partDisplayName(sourceKey, sourceKey) + " · 叠加");
  let index = 1;
  let newId = `${sourceKey}-layer${index}`;
  const used = new Set(state.notes.map((note) => voiceIdentity(note)));
  while (used.has(newId)) {
    index += 1;
    newId = `${sourceKey}-layer${index}`;
  }
  const name = uniquePartName(baseName);
  const copies = source.map((note) => {
    const midi = Math.max(0, Math.min(127, Math.round(note.midi) + semitones));
    return {
      ...note,
      id: makeId(),
      partId: newId,
      partName: name,
      midi,
      pitch: midiToPitchName(midi),
      x: Number.NaN, y: Number.NaN,
      confidence: 1,
      isLowConfidence: false,
    };
  });
  perf.copyMs = Math.round(performance.now() - perf.t0);
  // 不用 push(...copies)：上千个参数展开有上限风险，也更容易触发大数组重排
  for (const copy of copies) state.notes.push(copy);
  state.partNames.set(newId, name);
  state.partsCache = null;
  if (options.timbre) state.partTimbres.set(newId, options.timbre);
  if (state.selectedParts instanceof Set) state.selectedParts.add(newId);
  // deferUi：批量复制时由调用方最后统一刷新一次界面。
  // 为什么需要：逐个复制要各刷一遍声部面板/谱面/播放按钮，几十个声部时会白卡 N 倍时间。
  if (!options.deferUi) {
    let mark = performance.now();
    updatePartControls();
    perf.partPanelMs = Math.round(performance.now() - mark);
    mark = performance.now();
    appendPartNoteRows(newId, copies);
    perf.rowsMs = Math.round(performance.now() - mark);
    mark = performance.now();
    refreshScoreOverlay();
    perf.overlayMs = Math.round(performance.now() - mark);
    mark = performance.now();
    updatePlaybackReady();
    perf.readyMs = Math.round(performance.now() - mark);
    const octaveText = semitones > 0 ? "高八度" : semitones < 0 ? "低八度" : "同音高";
    showToast(`已把「${partDisplayName(sourceKey, sourceKey)}」复制成新声部「${name}」（${octaveText}，${copies.length} 个音），可在声部行单独选音色。`);
    perf.totalMs = Math.round(performance.now() - perf.t0);
    perf.copiedNotes = copies.length;
    perf.notesAfter = state.notes.length;
    reportUiPerf("duplicate", perf);
  }
  return { key: newId, name, count: copies.length, copies };
}
/** 让新声部名不重复（否则声部面板会把同名合在一起，用户会以为没加上）。 */
function uniquePartName(baseName) {
  const alive = new Set(collectParts().map((part) => part.name));
  if (!alive.has(baseName)) return baseName;
  let index = 2;
  while (alive.has(`${baseName} ${index}`)) index += 1;
  return `${baseName} ${index}`;
}

/** 加厚声部的三个入口。 */
function addLayerPart() {
  const key = focusedPartKey();
  if (!key) return showToast("还没有声部可以复制，先识别或导入一份乐谱。");
  duplicatePart(key, {});
}

function addLayerOctave(semitones) {
  const key = focusedPartKey();
  if (!key) return showToast("还没有声部可以叠加，先识别或导入一份乐谱。");
  const label = semitones > 0 ? "高八度" : "低八度";
  duplicatePart(key, { semitones, name: `${partDisplayName(key, key)} · ${label}` });
}

/**
 * 一次把某个声部复制成 count 个新声部（批量加厚）。
 *
 * 结果和逐个点「复制成新声部」完全一样（每个新声部都有独立的音量/音色/勾选），
 * 区别只是界面只刷新一次，所以几十个声部也是一两秒内完成，而不是点几十次。
 *
 * @returns {Array<{key:string, name:string, count:number, copies:Array}>}
 */
function duplicatePartMany(sourceKey, count) {
  const wanted = Math.max(1, Math.min(48, Math.round(Number(count) || 0)));
  const created = [];
  for (let index = 0; index < wanted; index += 1) {
    const result = duplicatePart(sourceKey, { deferUi: true });
    if (!result) break;
    created.push(result);
  }
  if (!created.length) return created;
  // 界面只统一刷新一次
  updatePartControls();
  for (const item of created) appendPartNoteRows(item.key, item.copies || []);
  refreshScoreOverlay();
  updatePlaybackReady();
  return created;
}

/**
 * 「＋ 批量复制」按钮：按输入框里的份数，一次把当前声部复制成多个新声部。
 *
 * 用户反馈「想要复制多个声部，一个一个点太麻烦了」——这里份数由用户自己填（1–48），
 * 默认记住上次用的份数。一次加太多会先提示，避免几万个音符把浏览器拖死。
 */
function addLayerBatch() {
  const key = focusedPartKey();
  if (!key) return showToast("还没有声部可以复制，先识别或导入一份乐谱。");
  const sourceCount = state.notes.filter((note) => voiceIdentity(note) === key).length;
  if (!sourceCount) return showToast("这个声部还没有音符，先识别或添加音符再复制。");
  const input = els.layerBatchCount;
  const raw = input ? Number(input.value) : 4;
  const wanted = Math.round(Number(raw) || 0);
  const count = Math.max(1, Math.min(48, wanted || 1));
  if (input) input.value = String(count);
  if (wanted > 48) showToast("一次最多复制 48 个声部，已按 48 个处理。");
  // 防止一次造出太多音符把浏览器拖死（30 万个音已经是几万行音符列表的上限）
  if (sourceCount * count > 300000) {
    return showToast(`一次会新增 ${sourceCount * count} 个音符（超过 30 万），浏览器会非常卡；请把份数改小一点。`);
  }
  saveSettings({ layerBatchCount: count });
  const perf = { t0: performance.now(), sourceKey: key, copies: count, sourceNotes: sourceCount };
  const created = duplicatePartMany(key, count);
  perf.totalMs = Math.round(performance.now() - perf.t0);
  perf.created = created.length;
  perf.notesAfter = state.notes.length;
  reportUiPerf("duplicate-batch", perf);
  if (!created.length) return showToast("复制失败：这个声部还没有音符。");
  showToast(`已把「${partDisplayName(key, key)}」一次复制成 ${created.length} 个新声部`
    + `（共 ${state.notes.length} 个音），可在每条声部行分别改音色和音量。`);
}

/** 这个声部是否要参与演奏/导出。 */
function isPartEnabled(key) {
  return state.selectedParts === null || state.selectedParts.has(key);
}

/**
 * 声部面板：勾选参与演奏的声部、下拉改名、钢琴伴奏总开关。
 * `reset=true` 时恢复为「全部勾选」（换文件、重新识别时用）。
 */
function updatePartControls(reset = false) {
  const parts = collectParts();
  if (reset || !(state.selectedParts instanceof Set)) {
    state.selectedParts = null;
  } else {
    // 重新识别后某些声部可能消失：把已选集合里失效的键剔掉，避免「一个声部都没选」的空播放。
    const alive = new Set(parts.map((part) => part.key));
    state.selectedParts = new Set([...state.selectedParts].filter((key) => alive.has(key)));
  }
  state.pianoKeys = new Set(parts.filter((part) => part.piano).map((part) => part.key));
  // 从本地设置恢复「逐声部音色」（只认当前乐谱里存在的声部）。
  restorePartTimbres(parts.map((part) => part.key));

  els.partList.replaceChildren();
  for (const part of parts) {
    const row = document.createElement("div");
    row.className = "part-row";
    row.dataset.partKey = part.key;   // 便于测试/排查按声部定位

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = isPartEnabled(part.key);
    checkbox.id = "part-check-" + Math.abs([...part.key].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) | 0, 7));
    checkbox.addEventListener("change", () => {
      if (state.selectedParts === null) {
        state.selectedParts = new Set(parts.map((item) => item.key));
      }
      if (checkbox.checked) state.selectedParts.add(part.key);
      else state.selectedParts.delete(part.key);
      stopPlayback();
      updatePlaybackReady();
    });

    const select = document.createElement("select");
    select.className = "part-name-select";
    select.title = "点这里把声部改成谱面上的名字";
    select.setAttribute("aria-label", "声部名");
    const names = [...new Set([part.name, ...PART_NAME_PRESETS])];
    for (const name of names) {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      if (name === part.name) option.selected = true;
      select.append(option);
    }
    const custom = document.createElement("option");
    custom.value = PART_NAME_CUSTOM;
    custom.textContent = PART_NAME_CUSTOM;
    select.append(custom);
    select.addEventListener("change", () => {
      if (select.value === PART_NAME_CUSTOM) {
        const typed = window.prompt("给这个声部起个名字（例如：女高）", part.name);
        const name = typed && typed.trim();
        if (!name) {
          select.value = part.name;
          return;
        }
        applyPartName(part.key, name.trim());
        return;
      }
      applyPartName(part.key, select.value);
    });

    // 每个声部可以单独选音色（例如：女高用合唱人声、钢伴用钢琴；或反过来用弦乐垫底）。
    const timbreSelect = document.createElement("select");
    timbreSelect.className = "part-timbre-select";
    timbreSelect.title = `给「${part.name}」单独选音色（播放中切换会在下次播放生效）`;
    timbreSelect.setAttribute("aria-label", `${part.name} 的音色`);
    fillTimbreOptions(timbreSelect, { followGlobal: true });
    timbreSelect.value = partTimbre(part.key);
    timbreSelect.addEventListener("change", () => {
      if (!setPartTimbre(part.key, timbreSelect.value)) {
        timbreSelect.value = partTimbre(part.key);
        return;
      }
      timbreSelect.title = timbreSelect.value
        ? `「${part.name}」用「${TIMBRE_LABELS[timbreSelect.value]}」`
        : `「${part.name}」跟随全局音色`;
    });

    // 逐声部八度修正：识别引擎漏读男高音谱号的 8vb 时，整个声部会高八度，这里一键校回。
    const octaveSelect = document.createElement("select");
    octaveSelect.className = "part-octave-select";
    octaveSelect.title = `「${part.name}」听起来整体高/低八度时用它修正（只改这个声部）`;
    octaveSelect.setAttribute("aria-label", `${part.name} 的八度`);
    for (const [value, label] of [["0", "原八度"], ["-1", "低八度"], ["1", "高八度"]]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      octaveSelect.append(option);
    }
    octaveSelect.value = String(partOctave(part.key));
    octaveSelect.addEventListener("change", () => {
      setPartOctave(part.key, Number(octaveSelect.value));
      octaveSelect.title = partOctave(part.key) === 0
        ? `「${part.name}」原八度`
        : `「${part.name}」已${partOctave(part.key) > 0 ? "升" : "降"}八度`;
    });

    const volume = document.createElement("input");
    volume.type = "range";
    volume.className = "part-volume";
    volume.min = "0";
    volume.max = "100";
    volume.step = "2";
    volume.value = String(Math.round(partVolume(part.key) * 100));
    volume.setAttribute("aria-label", `${part.name} 的音量`);
    volume.title = `拖动调节「${part.name}」的音量：播放中也能实时调，声音立刻变、不会中断`;
    volume.addEventListener("input", () => {
      setPartVolume(part.key, Number(volume.value) / 100);
      volume.title = `「${part.name}」音量 ${volume.value}%（播放中也能实时调）`;
    });

    const count = document.createElement("small");
    count.textContent = part.silent ? "0音（休止）" : `${part.count}音`;
    count.title = part.silent
      ? `「${part.name}」在这里是整段休止（0 个音），不是被裁掉了`
      : `${part.name}：${part.count} 个音`;

    row.append(checkbox, select, timbreSelect, octaveSelect, volume, count);
    els.partList.append(row);
  }

  const pianoParts = parts.filter((part) => part.piano);
  els.pianoToggleWrap.hidden = pianoParts.length === 0;
  els.pianoToggle.checked = state.includePiano;
  els.partPanel.hidden = parts.length === 0;
  if (els.layerToolbar) els.layerToolbar.hidden = parts.length === 0;
  updatePlaybackReady();
}

/** 改名：改一次，整份乐谱里该声部的所有音符一起更新（含 MIDI 导出用的 partName）。 */
function applyPartName(key, name) {
  state.partNames.set(key, name);
  state.partsCache = null;
  for (const note of state.notes) {
    if (voiceIdentity(note) === key) note.partName = name;
  }
  updatePartControls();
  if (state.scoreInfo && Array.isArray(state.scoreInfo.partNames)) {
    state.scoreInfo.partNames = collectParts().map((part) => part.name);
  }
  showToast(`这个声部的名字已改为「${name}」`);
}

// 选区：以音符在列表中的顺序区间表示（锚点 + 焦点）
function selectionRange() {
  if (!state.selection) return null;
  const ids = state.notes.map((note) => note.id);
  const anchorIndex = ids.indexOf(state.selection.anchorId);
  const focusIndex = ids.indexOf(state.selection.focusId ?? state.selection.anchorId);
  if (anchorIndex < 0 || focusIndex < 0) return null;
  const start = Math.min(anchorIndex, focusIndex), end = Math.max(anchorIndex, focusIndex);
  return { start, end, ids: ids.slice(start, end + 1) };
}
function markSelectedRows() {
  const range = selectionRange();
  // 用渲染时建好的索引（8419 行时遍历全表要 11 ms，选一次就卡一下）
  const selectedIds = range ? new Set(range.ids) : null;
  if (state.noteRowById && state.noteRowById.size) {
    for (const [id, row] of state.noteRowById) {
      row.classList.toggle("is-selected", Boolean(selectedIds && selectedIds.has(id)));
    }
    return;
  }
  for (const row of els.noteList.querySelectorAll(".note-row")) {
    row.classList.toggle("is-selected", Boolean(selectedIds && selectedIds.has(row.dataset.noteId)));
  }
}
function updateSelectionUi() {
  const range = selectionRange();
  if (range) {
    els.selectionBar.classList.add("is-active");
    els.selectionLabel.textContent = `已选第 ${range.start + 1}–${range.end + 1} 个音符，共 ${range.ids.length} 个`;
    els.clearSelection.hidden = false;
  } else {
    els.selectionBar.classList.remove("is-active");
    els.selectionLabel.textContent = "未选择片段：点音符序号设起点，Shift+点设终点";
    els.clearSelection.hidden = true;
  }
  els.loopToggle.checked = state.loop;
  updatePlaybackReady();
}
function getPlaybackNotes() {
  // 演奏范围 = 勾选的声部（默认全部勾选）→ 再看「是否包含钢琴伴奏」→ 最后套用选中的片段。
  const voiceNotes = state.notes.filter((note) => {
    const key = voiceIdentity(note);
    if (!isPartEnabled(key)) return false;
    if (!state.includePiano && state.pianoKeys.has(key)) return false;
    return true;
  });
  const range = selectionRange();
  if (!range) return voiceNotes;
  const selectedIds = new Set(range.ids);
  return voiceNotes.filter((note) => selectedIds.has(note.id));
}
// 试听/导出的时间轴：把选区（或整曲）整体平移到从第 0 拍开始，
// 这样选中片段不会因为前面的空白而延迟很久才响。
function playbackTimeline() {
  const notes = getPlaybackNotes();
  if (!notes.length) return { notes: [], offset: 0, finishBeat: 0 };
  const rawOffset = notes.reduce((min, note) => Math.min(min, Number(note.startBeat) || 0), Infinity);
  const offset = Number.isFinite(rawOffset) ? rawOffset : 0;
  const finishBeat = notes.reduce((end, note) => Math.max(end, (Number(note.startBeat) || 0) - offset + beatsForNote(note)), 0);
  return { notes, offset, finishBeat };
}
function updatePlaybackReady() {
  const activeNotes = getPlaybackNotes();
  els.noteCount.innerHTML = activeNotes.length + " <small>个</small>";
  els.playButton.disabled = activeNotes.length === 0 || activeNotes.some((note) => !Number.isFinite(note.midi))
    || state.isPlaying || state.isExporting;
  els.midiButton.disabled = activeNotes.length === 0 || state.isExporting;
  if (els.audioButton) els.audioButton.disabled = activeNotes.length === 0 || state.isPlaying;
  els.midiButton.title = selectionRange() ? "下载所选片段的 MIDI 文件" : "下载 MIDI 文件";
  // 播放控件文案与选区状态保持一致：没有选区时就是「播放全曲」，选了片段就只播那一段。
  els.playIcon.textContent = state.isPlaying ? "Ⅱ" : "▶";
  els.playLabel.textContent = state.isPlaying ? "正在播放" : (selectionRange() ? "播放选中片段" : "播放全曲");
  els.stopButton.disabled = !state.isPlaying;
}
function addNote() {
  // 同样不能用 Math.max(...notes.map())：几十万音符时调用栈会溢出
  let maxEventId = 0;
  for (const note of state.notes) {
    if (Number.isFinite(note.eventId) && note.eventId > maxEventId) maxEventId = note.eventId;
  }
  const eventId = state.notes.length ? maxEventId + 1 : 0;
  const startBeat = state.notes.reduce((end, note) => Math.max(end, note.startBeat + beatsForNote(note)), 0);
  state.notes.push({ id: makeId(), eventId, pitch: "C4", midi: 60, duration: "quarter", durationBeats: 1, startBeat, x: NaN, y: NaN });
  renderNotes();
  // 手动加的音符不属于任何声部：把声部勾选恢复为全选，否则用户可能看不见这个新音符。
  state.selectedParts = null;
  updatePartControls();
  els.noteList.scrollTop = els.noteList.scrollHeight;
}
/** 整体移调：按增量应用到当前音符，这样已经手动校对过的音符不会被覆盖。 */
function applyTranspose(nextSemitones) {
  const value = Math.max(-12, Math.min(12, Math.round(Number(nextSemitones) || 0)));
  els.transposeInput.value = String(value);
  const delta = value - (state.transposeOffset || 0);
  state.transposeOffset = value;
  if (!delta || !state.notes.length) return;
  state.notes = transposeNotes(state.notes, delta);
  renderNotes();
  refreshScoreOverlay();
  showToast(`已整体移调 ${value > 0 ? "+" : ""}${value} 个半音。`);
}
/** 把一张图片交给本机引擎识别，返回解析后的乐谱。engine: "audiveris" 整页 / "homr" 单谱表。 */
async function recognizeImageBlob(blob, engine = "homr", attempt = 0, timeSignature = "") {
  try {
    const response = await fetch("/api/omr/recognize?engine=" + engine, {
      method: "POST",
      // 必须和实际图片格式一致：服务端按 Content-Type 校验图片头。识谱图现在是 PNG。
      headers: { "Content-Type": blob.type || "image/jpeg" },
      body: blob,
    });
    const payload = await response.json();
    if (response.status === 503 && payload.reason === "engine-missing") return { unavailable: true };
    if (response.status === 503) {
      // 只是"任务繁忙"：稍等后重试，不要因为一次抖动就放弃整页的专业识别。
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
        return recognizeImageBlob(blob, engine, attempt + 1, timeSignature);
      }
      return { error: payload.error || "本机识谱任务繁忙，请稍后重试。" };
    }
    // 整行没有符头（休止/声部未进入）是正常结果，不算故障。
    if (payload.empty) return { empty: true };
    if (!response.ok) return { error: payload.error || "本机 OMR 引擎没有完成识谱。", engine };
    const scoreInfo = parseMusicXmlText(payload.musicxml, timeSignature ? { timeSignature } : undefined);
    return { scoreInfo, engine };
  } catch (error) {
    console.info("本机 OMR 未响应，改用浏览器粗略估算。", error);
    return { unavailable: true };
  }
}

/** 整页交给 Audiveris 识别：一次调用得到完整的多声部结构，不再需要逐行裁切。 */
async function recognizeWholePage() {
  const blob = await omrPageBlob(state.pageNumber);
  if (!blob) return { error: "当前页面无法导出为图片。" };
  // 拍号提示：同一份文件里第 1 页识别过以后，后面几页即使没印拍号也能按拍号算小节长度。
  return recognizeImageBlob(blob, "audiveris", 0, state.timeSignatureHint);
}

/**
 * 把一张画布导出成图片。
 * 默认给简谱识别用 JPEG（体积小、够用）；五线谱识谱走 PNG 无损（见 omrPageBlob）。
 */
function canvasToBlob(canvas = els.scoreCanvas, type = "image/jpeg", quality = 0.92) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/** 把 Blob 读成 base64（去掉 data: 前缀），供整本批量识别接口使用。 */
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取页面图片失败。"));
    reader.onload = () => {
      const text = String(reader.result || "");
      const comma = text.indexOf(",");
      resolve(comma >= 0 ? text.slice(comma + 1) : text);
    };
    reader.readAsDataURL(blob);
  });
}

/**
 * 把一组图片分块送到 `/api/omr/recognize-batch`，返回与输入同序的 MusicXML 字符串数组（失败的为 null）。
 *
 * 为什么分块：服务端一次最多 32 页；逐系统识别时一页有 2 个系统，整本 20 页就是 40 张图。
 * 分块请求既不超过上限，也让进度条能按「第 N/M 个系统」刷新。
 */
async function recognizeImageBlobsInBatch(blobs, { superseded = () => false, onProgress = () => {}, unit = "页" } = {}) {
  if (!blobs.length) return [];
  // 分块要同时看「张数」和「base64 体积」：放大 2× 的系统裁片单张可达 1MB+，
  // 24 张就可能超过服务端 64MB 上限，所以按实际体积切块（留一半余量给 JSON 外壳）。
  const chunks = [];
  let current = [];
  let currentBytes = 0;
  for (let index = 0; index < blobs.length; index++) {
    const estimated = Math.max(1, blobs[index].size) * 1.37;
    if (current.length && (current.length >= Math.min(OMR_BATCH_CHUNK, MAX_OMR_BATCH_IMAGES)
      || currentBytes + estimated > OMR_BATCH_MAX_BASE64_BYTES)) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(index);
    currentBytes += estimated;
  }
  if (current.length) chunks.push(current);
  const results = new Array(blobs.length).fill(null);
  let done = 0;
  const batchStart = performance.now();
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const indices = chunks[chunkIndex];
    if (superseded()) return [];
    onProgress({
      done,
      total: blobs.length,
      label: `正在送出第 ${indices[0] + 1}–${indices[indices.length - 1] + 1} 个${unit}…`,
    });
    const encodeStart = performance.now();
    const images = [];
    for (const index of indices) {
      if (superseded()) return [];
      images.push(await blobToBase64(blobs[index]));
    }
    if (superseded()) return [];
    const encodedMs = Math.round(performance.now() - encodeStart);
    const requestStart = performance.now();
    let response;
    try {
      response = await fetch("/api/omr/recognize-batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ images }),
      });
    } catch {
      return [];
    }
    if (!response.ok) {
      if (response.status === 503) audiverisAvailable = false;
      console.info("批量识别请求失败：", response.status, await response.text().catch(() => ""));
      return [];
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      return [];
    }
    console.info(`逐系统识别批次：第 ${chunkIndex + 1}/${chunks.length} 批 ${indices.length} 张（编码 ${encodedMs} ms，引擎 ${Math.round(performance.now() - requestStart)} ms）`);
    const pages = Array.isArray(payload.pages) ? payload.pages : [];
    for (let local = 0; local < indices.length; local++) {
      if (superseded()) return [];
      const page = pages[local];
      results[indices[local]] = page && page.musicxml ? page.musicxml : null;
      done += 1;
    }
    onProgress({ done, total: blobs.length, label: `已识别 ${done} / ${blobs.length} 个${unit}` });
  }
  console.info(`逐系统识别批次汇总：${chunks.length} 批 ${blobs.length} 张，共 ${Math.round(performance.now() - batchStart)} ms`);
  return results;
}

/** 读取 PDF 文字层里的排版信息（声部标签/印刷小节号/拍号字形），整个文件只请求一次。 */
let pdfLayoutCache = { token: -1, promise: null };
function pdfLayoutForFile() {
  // 图片型 PDF 没有文字层：不用白跑一次服务端解析。
  if (!state.pdfBytes || state.lowResPdf || state.imageOnlyPdf) return Promise.resolve(null);
  if (pdfLayoutCache.token === state.loadToken) return pdfLayoutCache.promise;
  const token = state.loadToken;
  const promise = (async () => {
    try {
      const response = await fetch("/api/omr/pdf-layout", {
        method: "POST",
        headers: { "Content-Type": "application/pdf" },
        body: state.pdfBytes.slice(0),
      });
      if (!response.ok) return null;
      const payload = await response.json();
      if (token !== state.loadToken) return null;
      const pages = Array.isArray(payload.pages) ? payload.pages : [];
      return pages.length ? pages : null;
    } catch (error) {
      console.info("PDF 文字层排版读取失败，退回按识别结果推断：", error);
      return null;
    }
  })();
  pdfLayoutCache = { token, promise };
  return promise;
}

/** 把 PDF 点坐标的排版信息换算到识谱图像素坐标（谱表几何/小节线都在像素坐标系里）。 */
function layoutInImagePixels(pageLayout, scaleX, scaleY) {
  const mapItem = (item) => ({
    ...item,
    x: (Number(item.x) || 0) * scaleX,
    y: (Number(item.y) || 0) * scaleY,
    width: (Number(item.width) || 0) * scaleX,
    height: (Number(item.height) || 0) * scaleY,
  });
  return {
    labels: (pageLayout.labels || []).map(mapItem),
    bars: (pageLayout.bars || []).map(mapItem),
    timeGlyphs: (pageLayout.timeGlyphs || []).map(mapItem),
  };
}

/**
 * 准备一页的「逐系统识别任务」：高分辨率画布 → 检测谱表/系统/小节线 → 裁系统图，
 * 并用 PDF 文字层把每个系统的声部标签、印刷小节号、逐小节拍号配好。
 *
 * @returns {Promise<{systems: object[], staves: object[], width: number, height: number, scaleToDisplay: number}|null>}
 */
async function preparePageSystems(number, token, { displayStaves = null, initialMeter = "" } = {}) {
  const canvas = await omrPageCanvas(number, token);
  if (!canvas) return null;
  const { binary, width, height } = binaryFromCanvas(canvas);
  const staves = detectStaves(binary, width, height);
  if (!staves.length) return { systems: [], staves: [], width, height, scaleToDisplay: 1 };
  const crops = detectSystemCrops(binary, width, height, staves);
  // 小节线：用来核对「这个系统实际有几小节」以及给变拍号定位（第几小节开始变）。
  for (const crop of crops) {
    crop.barlines = detectBarlines(binary, width, height, crop.staves);
  }
  let metas = crops.map(() => ({ labels: [], anchorBar: null, measureCount: null, meterMap: [] }));
  const layoutPages = await pdfLayoutForFile();
  const pageLayout = layoutPages && layoutPages[number - 1];
  // 有文字层就按文字层对账；没有文字层（扫描/图片型 PDF）也要把小节线条数变成
  // 「这个系统应该有几小节」——否则小节数完全依赖 OMR 自己数，漏一条小节线就整页错位。
  let layoutPixels = { labels: [], bars: [], timeGlyphs: [] };
  if (pageLayout && (pageLayout.width || pageLayout.labels?.length || pageLayout.timeGlyphs?.length)) {
    const scaleX = width / Math.max(1, Number(pageLayout.width) || width);
    const scaleY = height / Math.max(1, Number(pageLayout.height) || height);
    layoutPixels = layoutInImagePixels(pageLayout, scaleX, scaleY);
  }
  metas = assignLayoutToSystems(layoutPixels, crops.map((crop) => ({
    top: crop.y,
    bottom: crop.y + crop.height,
    firstStaffTop: crop.firstStaffTop,
    lastStaffBottom: crop.lastStaffBottom,
    barlines: crop.barlines,
  })), { initialMeter });
  const systems = [];
  for (let index = 0; index < crops.length; index++) {
    if (token !== state.loadToken) return null;
    const crop = crops[index];
    const meta = metas[index] || {};
    // 裁片送引擎前的放大倍数：
    // · 图片型 PDF 的识谱图已经按 4200px 长边渲染（约 360 DPI），谱表间距约 21px，
    //   正好是 Audiveris 最擅长的 300 DPI 级别——再放大 2× 只会让它多处理约 3 倍像素、
    //   识别慢 2–3 倍（实测《绒花》9 页 19 个系统：整本 160 秒里引擎占了大头，
    //   改成 1× 后同样的 19 个系统只要 36 秒）。
    //   但每页第一个系统上方的速度/排练记号字号很小：实测《绒花》第 4 页页顶的「♩=68」
    //   要谱表间距 ≥28px 才能读对（1× 时读不到、1.2× 读成 6s），所以第一系统放 1.35×。
    // · 矢量 PDF（2600px 渲染，谱表间距约 13px）仍然放大 2×，保证小符头读得清楚。
    let cropScale;
    if (!state.imageOnlyPdf) cropScale = OMR_CROP_UPSCALE;
    else cropScale = index === 0 ? OMR_IMAGE_CROP_SCALE_TOP_SYSTEM : 1;
    const blob = await cropCanvasToBlob(canvas, crop, cropScale ? { scale: cropScale } : undefined);
    if (!blob) continue;
    systems.push({
      page: number,
      index: crop.index,
      blob,
      box: { x: crop.x, y: crop.y, width: crop.width, height: crop.height },
      // 送引擎前的放大倍数（调试诊断用：对不上号时先看这一条是不是和别的系统不一样）。
      scale: cropScale,
      staves: crop.staves,
      firstStaffTop: crop.firstStaffTop,
      lastStaffBottom: crop.lastStaffBottom,
      labels: meta.labels || [],
      anchorBar: Number.isFinite(meta.anchorBar) ? meta.anchorBar : null,
      measureCount: Number.isFinite(meta.measureCount) ? meta.measureCount : null,
      meterMap: Array.isArray(meta.meterMap) ? meta.meterMap : [],
    });
  }
  // 谱表框（给谱面高亮用）：显示画布坐标系。
  let displayBoxes = displayStaves;
  let scaleToDisplay = 1;
  if (!displayBoxes && els.scoreCanvas.width) {
    scaleToDisplay = els.scoreCanvas.width / width;
    displayBoxes = staves.map((staff) => ({ ...staff, top: staff.top * scaleToDisplay, bottom: staff.bottom * scaleToDisplay, left: (staff.left || 0) * scaleToDisplay, right: (staff.right || width) * scaleToDisplay, spacing: staff.spacing * scaleToDisplay }));
  }
  return { systems, staves: displayBoxes || staves, width, height, scaleToDisplay };
}

/** 取字符串里的纯拍号（"4/4"、"4/4（第 54 小节为 6/4）" → "4/4"）；取不到返回空串。 */
function normalizeMeterText(value) {
  const matched = /(\d+(?:\+\d+)*)\s*\/\s*(\d+)/.exec(String(value || ""));
  return matched ? `${matched[1]}/${matched[2]}` : "";
}

/**
 * 逐系统解析：每个系统用自己那套「拍号地图」，拍号未知时继承上一系统的拍号。
 *
 * 分两遍：
 *  1. 先按 PDF 文字层（若有）/ 继承拍号解析一遍；
 *  2. 对「没有印刷拍号来源」的系统，用每小节的**实际内容拍数**推断变拍子并重解析。
 * 为什么需要第 2 遍：图片型 PDF 只在变拍子的那一条谱表上印一次新拍号（如《Goodbye Mr Lawrence》
 * 第 29 小节 6/8→2/4），后面的系统都不印、Audiveris 也不输出 `<time>`。不推断的话，
 * 后面所有 2/4 小节都会被当成 6/8 的 3 拍，每小节末尾多出 1 拍空拍（用户听到的「莫名其妙的空拍」）。
 *
 * @param {string} [options.initialMeter] 只重解析个别系统时传入「它前面已经确定的拍号」。
 */
function parseSystemBatch(systemJobs, xmlList, { superseded = () => false, initialMeter = "" } = {}) {
  const inheritedMeter = normalizeMeterText(initialMeter);
  const parsed = [];
  let contextTime = "";
  for (let index = 0; index < systemJobs.length; index++) {
    if (superseded()) return [];
    const xml = xmlList[index];
    const job = systemJobs[index];
    if (!xml) { parsed.push(null); continue; }
    const meterMap = Array.isArray(job.meterMap) && job.meterMap.some(Boolean) ? job.meterMap : null;
    try {
      const scoreInfo = parseMusicXmlText(xml, {
        timeSignature: contextTime || inheritedMeter || undefined,
        meterMap: meterMap || undefined,
        // 印了拍号（或从 PDF 文字层读到拍号）时严格按拍号算小节长度：
        // 否则 Audiveris 多读一个音就会把整小节拉长，后面所有音整体后移（用户听到的就是「节拍跟不上」）。
        strictMeters: Boolean(meterMap),
        // 每个系统的第一小节不是乐曲开头，不能当弱起处理。
        assumeFirstMeasurePickup: false,
      });
      if (/^\d+\/\d+$/.test(scoreInfo.timeSummary || "")) contextTime = scoreInfo.timeSummary;
      parsed.push(scoreInfo);
    } catch (error) {
      console.info("系统识别结果解析失败：", error);
      parsed.push(null);
    }
  }
  // 第二遍：变拍子推断（只对没有文字层拍号的系统；文字层的拍号是精确值，不能被内容推断覆盖）。
  let runningMeter = inheritedMeter;
  for (let index = 0; index < parsed.length; index++) {
    if (superseded()) return [];
    const job = systemJobs[index];
    const info = parsed[index];
    if (!info) continue;
    const textMeterMap = Array.isArray(job.meterMap) && job.meterMap.some(Boolean) ? job.meterMap : null;
    if (textMeterMap) {
      runningMeter = normalizeMeterText(textMeterMap[textMeterMap.length - 1]) || runningMeter;
      continue;
    }
    const explicitMeter = info.printedMeter && /^\d+\/\d+$/.test(info.timeSummary || "")
      ? info.timeSummary : "";
    if (explicitMeter) {
      // 本系统确实印了拍号（Audiveris 读到了 <time>）：直接采用，并作为后面系统的起点。
      runningMeter = explicitMeter;
      continue;
    }
    const inferred = inferMeterMapFromContents(info.measureContents || [], runningMeter);
    const lastMeter = inferred.filter(Boolean).pop() || "";
    const currentMeters = Array.isArray(info.measureMeters) ? info.measureMeters : [];
    const differs = inferred.some((meter, i) => meter && meter !== normalizeMeterText(currentMeters[i] || ""));
    if (inferred.some(Boolean) && (differs || !runningMeter)) {
      try {
        const reparsed = parseMusicXmlText(xmlList[index], {
          meterMap: inferred,
          strictMeters: true,
          assumeFirstMeasurePickup: false,
        });
        parsed[index] = reparsed;
      } catch (error) {
        console.info("变拍子重解析失败，沿用第一次结果：", error);
      }
    }
    if (lastMeter) runningMeter = lastMeter;
  }
  return parsed;
}

/**
 * 这个系统「读得可疑吗」？返回原因数组（空 = 没问题）。
 *
 * 为什么要这一步：图片型 PDF（206 DPI 扫描）在 1× 裁片下，Audiveris 偶尔会把两小节并成一节、
 * 或整小节吞掉只留一个空小节（实测《Goodbye Mr Lawrence》p7s4 只剩 3 小节、第 2 小节全空，
 * 听感就是「这里莫名空两拍」）。这些系统的共同特征是「小节内容拍数和当前拍号明显对不上」，
 * 用它们当特征把它们挑出来，再放大 1.5×/2× 重识别——实测同样的核，放大后就能读对。
 *
 * @param {object} info 单个系统的解析结果
 * @param {string} expectedMeter 这个系统应该是什么拍号（前面系统延续下来的）
 * @param {string[]} [printedMeters] PDF 文字层读到的逐小节拍号（矢量谱才有；有就按小节精确对照）
 * @returns {string[]} 可疑原因
 */
function systemSuspicionReasons(info, expectedMeter, printedMeters = null) {
  if (!info) return ["解析失败"];
  const contents = Array.isArray(info.measureContents) ? info.measureContents : [];
  const notesByMeasure = new Map();
  for (const note of info.notes || []) {
    const measure = Number(note.measure) || 1;
    notesByMeasure.set(measure, (notesByMeasure.get(measure) || 0) + 1);
  }
  const expectedBeats = beatsPerMeter(normalizeMeterText(expectedMeter)) || 0;
  const hasPrinted = Array.isArray(printedMeters) && printedMeters.some((meter) => normalizeMeterText(meter));
  const nonZeroMeasures = contents.filter((value) => Number(value) > 0).length;
  // 没有「前面延续下来的拍号」时（单页识别第 1 个系统），拿本系统最短的非空小节当参照：
  // 同拍号系统里各小节拍数应大致相同，明显更长的那个多半是「两小节被并成一节」。
  const shortestContent = contents.reduce((min, value) => {
    const content = Number(value) || 0;
    if (!(content > 0)) return min;
    return min > 0 ? Math.min(min, content) : content;
  }, 0);
  const referenceBeats = expectedBeats || shortestContent;
  const reasons = [];
  contents.forEach((value, index) => {
    const content = Number(value) || 0;
    const noteCount = notesByMeasure.get(index + 1) || 0;
    // 文字层有逐小节拍号时按小节精确对照（避免把「真的变拍子」当成可疑）。
    const measureBeats = hasPrinted
      ? (beatsPerMeter(normalizeMeterText(printedMeters[index] || "")) || referenceBeats)
      : referenceBeats;
    // 1) 一串非空小节里夹着一个「零内容、零音符」的小节：引擎多半把这一小节吞了。
    //    （整小节休止不是这种形态：Audiveris 会给整休止一个 4 拍的内容时值。）
    if (content === 0 && noteCount === 0 && nonZeroMeasures >= 2 && index > 0) {
      reasons.push(`第 ${index + 1} 小节内容为空`);
      return;
    }
    if (noteCount === 0) return;
    // 2) 有音符的小节内容拍数明显超过参照拍号：两小节被并成一节，或时值读错。
    if (measureBeats > 0 && content > measureBeats * 1.2 + 0.01) {
      reasons.push(`第 ${index + 1} 小节超长（${content} 拍 vs ${measureBeats} 拍）`);
      return;
    }
    // 3) 有音符但内容不是半拍的整数倍：时值读错（三连音等 1/3 拍内容也属于这种，
    //    重识别一次不亏；读对了就不算可疑）。
    if (Math.abs(content * 2 - Math.round(content * 2)) > 0.06 && Math.abs(content * 3 - Math.round(content * 3)) > 0.06) {
      reasons.push(`第 ${index + 1} 小节内容拍数不对齐（${Math.round(content * 100) / 100}）`);
    }
  });
  return reasons;
}

/** 一个系统解析完后，「从它开始往后应该是什么拍号」：最后一个有效拍号。 */
function meterAfterSystem(info) {
  if (!info) return "";
  const meters = Array.isArray(info.measureMeters) ? info.measureMeters : [];
  for (let index = meters.length - 1; index >= 0; index--) {
    const meter = normalizeMeterText(meters[index]);
    if (meter) return meter;
  }
  return normalizeMeterText(info.timeSummary || "");
}

/**
 * 一个系统「内容拍数 vs 应有拍数」的总偏差：用来判断重识别的结果是不是真的更准。
 *
 * 只看可疑原因个数不够：例如 p11s1 从「4+2 拍」重识别成「2.5+2 拍」，
 * 可疑原因个数没变少，但超出小节的内容从 2 拍降到 0.5 拍，明显更接近原谱——应该采用。
 */
function systemContentError(info, expectedMeter, printedMeters = null) {
  if (!info) return Infinity;
  const contents = Array.isArray(info.measureContents) ? info.measureContents : [];
  const expectedBeats = beatsPerMeter(normalizeMeterText(expectedMeter)) || 0;
  const hasPrinted = Array.isArray(printedMeters) && printedMeters.some((meter) => normalizeMeterText(meter));
  // 没有延续拍号时用本系统最短的非空小节当参照（和 systemSuspicionReasons 同一套判断）。
  const shortestContent = contents.reduce((min, value) => {
    const content = Number(value) || 0;
    if (!(content > 0)) return min;
    return min > 0 ? Math.min(min, content) : content;
  }, 0);
  const fallbackReference = expectedBeats || shortestContent;
  if (!(fallbackReference > 0) && !hasPrinted) return Infinity;
  let error = 0, counted = 0;
  for (let index = 0; index < contents.length; index++) {
    const content = Number(contents[index]) || 0;
    if (content <= 0) continue;
    const reference = hasPrinted
      ? (beatsPerMeter(normalizeMeterText(printedMeters[index] || "")) || fallbackReference)
      : fallbackReference;
    if (!(reference > 0)) continue;
    error += Math.abs(content - reference);
    counted += 1;
  }
  return counted ? error : Infinity;
}

/**
 * 对「读得可疑」的系统放大重识别（只在需要时发生，整本通常只有个位数个系统）。
 *
 * 两轮：先 1.5×，仍可疑的再 2×；只有「可疑原因变少」才采用新结果（避免越重试越差）。
 * 每轮只重新渲染「包含可疑系统的那些页」再裁图，不会重渲染/重识别整本。
 * 重识别裁片允许比常规上限（5000px）宽到 6400px：只重识别几个系统，请求体不大，
 * 但 2× 分辨率是引擎读对「两小节被并成一节」这类错误的关键（实测 p10s5 1.68× 仍读错、2× 才读对）。
 *
 * @returns {Promise<Array>} 就地更新并返回 parsed
 */
async function retrySuspiciousSystems(systemJobs, xmlList, parsed, { superseded = () => false, onProgress = () => {} } = {}) {
  if (!Array.isArray(parsed) || !parsed.length) return parsed;
  // 只对「低清图片型 PDF」做放大复核：这类扫描件在 1× 裁片下才会被 Audiveris 并/吞小节。
  // 高分辨率图片型谱（如 661 DPI 的《绒花》）和矢量 PDF 第一遍就够准，放大重识别只会改变
  // 原本正确的切分（实测《绒花》被误判出 5/8、117 小节等假拍号）——所以直接跳过，避免回归。
  if (!state.lowResPdf) return parsed;
  // 单页识别时第一个系统前面没有拍号可继承：用整页/整本出现最多的拍号兜底
  // （单页第 11 页：前面没拍号时第一个系统会被当成 4 拍，拿同页第二个系统的 2/4 当参照就能发现它可疑）。
  // 真印了拍号的系统（如第 1 页的 6/8）不受兜底影响，否则会把 6/8 的 3 拍误判成超长。
  const meterCounts = new Map();
  for (const info of parsed) {
    const meter = meterAfterSystem(info);
    if (meter) meterCounts.set(meter, (meterCounts.get(meter) || 0) + 1);
  }
  let fallbackMeter = "";
  for (const [meter, count] of meterCounts) {
    if (!fallbackMeter || count > (meterCounts.get(fallbackMeter) || 0)) fallbackMeter = meter;
  }
  // 先按「前一个系统延续下来的拍号」给每个系统算可疑原因。
  const contexts = [];
  const reasons = [];
  const errors = [];
  let contextMeter = "";
  for (let index = 0; index < parsed.length; index++) {
    const info = parsed[index];
    let expectedMeter = contextMeter;
    if (!expectedMeter && fallbackMeter && !(info && info.printedMeter)) expectedMeter = fallbackMeter;
    contexts.push(expectedMeter);
    const printedMeters = Array.isArray(systemJobs[index] && systemJobs[index].meterMap) ? systemJobs[index].meterMap : null;
    reasons.push(systemSuspicionReasons(info, expectedMeter, printedMeters));
    errors.push(systemContentError(info, expectedMeter, printedMeters));
    const after = meterAfterSystem(info);
    if (after) contextMeter = after;
  }
  let pending = reasons.map((items, index) => (items.length ? index : -1)).filter((index) => index >= 0);
  if (!pending.length) return parsed;
  console.info(`可疑系统重识别：${pending.length} 个（${pending.map((index) => `p${systemJobs[index].page}s${systemJobs[index].index + 1}`).join("、")}）`);
  const describe = (index) => `p${systemJobs[index].page}s${systemJobs[index].index + 1}`;
  // 放大复核的「倍数方案」：每个方案给出「对某个系统用多大的绝对放大倍数」。
  //   · 普通系统：第一轮直接 2.0× —— 实测 1.5× 有一半系统仍读不出（《Goodbye Mr Lawrence》的
  //     p7s4 / p10s5），而 2× 一轮就能修好；比起「先 1.5× 再 2×」省掉一整批引擎调用（约 20 秒）。
  //   · 每页第一个系统原本按 1.35× 裁（页顶速度记号），用「相对 1.5×」（≈ 绝对 2.0×）才是验证过的倍数。
  //   · 万一某个系统恰好只有 1.5× 读得对：第一轮没变好的系统会在第二轮换另一个倍数再试（通常不触发）。
  const retryPlans = [
    { label: "2.0×", scaleFor: (job) => ((Number(job.scale) || 1) > 1 ? (Number(job.scale) || 1) * 1.5 : 2.0) },
    { label: "1.5×", scaleFor: (job) => ((Number(job.scale) || 1) > 1 ? (Number(job.scale) || 1) * 2.0 : 1.5) },
  ];
  for (const plan of retryPlans) {
    if (superseded() || !pending.length) break;
    onProgress({ done: 0, total: 1, label: `正在放大复核 ${pending.length} 个可疑系统（${pending.map(describe).join("、")}）…` });
    const canvases = new Map();
    const blobs = [];
    const targets = [];
    for (const index of pending) {
      if (superseded()) return parsed;
      const job = systemJobs[index];
      const box = job.box || {};
      if (!(box.width > 0) || !(box.height > 0)) continue;
      let canvas = canvases.get(job.page);
      if (!canvas) {
        canvas = await omrPageCanvas(job.page, state.loadToken);
        if (canvas) canvases.set(job.page, canvas);
      }
      if (!canvas) continue;
      const retryScale = Math.max(1, plan.scaleFor(job));
      const blob = await cropCanvasToBlob(canvas, box, { scale: retryScale, maxWidth: Math.max(OMR_CROP_MAX_WIDTH, 6400) });
      if (!blob) continue;
      blobs.push(blob);
      targets.push(index);
    }
    if (!blobs.length) break;
    const retryXmls = await recognizeImageBlobsInBatch(blobs, { superseded, unit: "系统" });
    if (superseded() || !retryXmls.length) break;
    const improvedThisRound = new Set();
    for (let local = 0; local < targets.length; local++) {
      const index = targets[local];
      const xml = retryXmls[local];
      if (!xml) continue;
      try {
        const retried = parseSystemBatch([systemJobs[index]], [xml], {
          superseded, initialMeter: contexts[index],
        })[0];
        if (!retried) continue;
        const printedMeters = Array.isArray(systemJobs[index] && systemJobs[index].meterMap) ? systemJobs[index].meterMap : null;
        const newReasons = systemSuspicionReasons(retried, contexts[index], printedMeters);
        const newError = systemContentError(retried, contexts[index], printedMeters);
        // 采用条件：可疑原因变少，或「内容拍数总偏差」变小（更接近原谱）。
        if (newReasons.length < reasons[index].length || newError < errors[index] - 0.001) {
          console.info(`可疑系统重识别：${describe(index)} 用 ${plan.label} 重识别后从「${reasons[index].join("；") || "正常"}，内容偏差 ${errors[index].toFixed(2)}」变成「${newReasons.join("；") || "正常"}，内容偏差 ${newError.toFixed(2)}」`);
          parsed[index] = retried;
          reasons[index] = newReasons;
          errors[index] = newError;
          improvedThisRound.add(index);
        }
      } catch (error) {
        console.info("可疑系统重识别结果解析失败：", error);
      }
    }
    // 第二轮只重试「这一轮没有任何改善」的系统（换另一个倍数再试一次）。
    // 已经改善过的系统不再重试：实测 p11s1 第一轮已从「4 拍」修到「2.5 拍」（内容偏差 2.0→0.5），
    // 再花 30 多秒换 2.7× 只会更差、白白多等——这类「残留小误差」留给用户逐音校对更划算。
    pending = pending.filter((index) => reasons[index].length > 0 && !improvedThisRound.has(index));
  }
  if (superseded()) return parsed;
  onProgress({ done: 1, total: 1, label: "可疑系统复核完成" });
  return parsed;
}

/** 把一页的「系统 → 解析结果」装配成这一页的 scoreInfo（小节号页内连续，跨页由 mergePageScores 平移）。 */
function assemblePageFromSystems(systemJobs, parsedList, { measureBase = 1, fallbackRoles = [], deferStatsWarnings = false } = {}) {
  const systems = [];
  for (let index = 0; index < systemJobs.length; index++) {
    const scoreInfo = parsedList[index];
    if (!scoreInfo) continue;
    const job = systemJobs[index];
    systems.push({
      scoreInfo,
      labels: job.labels,
      meterMap: job.meterMap,
      measureCount: job.measureCount,
      anchorBar: job.anchorBar,
    });
  }
  if (!systems.length) return null;
  // 拍号变化会影响小节长度：取第一个系统里第一个「印刷拍号」作为本页/本曲主拍号。
  const assembled = assembleSystemScores(systems, { measureBase, beatBase: 0, fallbackRoles, deferStatsWarnings });
  assembled.title = "";
  return assembled;
}

/**
 * 单页「逐系统识别」：把当前页切成系统 → 一次批量送识谱引擎 → 按系统装配成多声部乐谱。
 *
 * 相比整页识别：声部不会错位、钢琴不会被拆开、小节数和原谱（印刷小节线）一致。
 *
 * @returns {{scoreInfo, staves, diagnostics}|null} 失败/取消返回 null
 */
async function recognizePageBySystems(number, { displayStaves = null, superseded = () => false, onProgress = () => {} } = {}) {
  // 单页识别时这一页可能整页都没印拍号（拍号只在第 1 页印）。
  // 拍号来源**只用 PDF 文字层里真实印刷的拍号字形**：它属于「这一页/这一份谱」的确定信息。
  // 不能用「上一次识别得到的 state.timeSignatureHint」——多段变拍子的谱（如《绒花》前半 6/8、
  // 后半 2/4）里，识别过第 1 页后再单页识别第 5 页会把 6/8 强加给 2/4 的页面。
  // 文字层没有字形时留空：逐系统解析会按 MusicXML 自己印的拍号 / 音符实际时值推算小节长度。
  let initialMeter = "";
  try {
    const layoutPages = await pdfLayoutForFile();
    const glyph = (layoutPages || []).flatMap((page) => page.timeGlyphs || [])[0];
    if (glyph && /^\d+(?:\+\d+)*\/\d+$/.test(glyph.meter || "")) initialMeter = glyph.meter;
  } catch { /* 排版信息只是辅助 */ }
  const prepared = await preparePageSystems(number, state.loadToken, { displayStaves, initialMeter });
  if (!prepared) return null;
  if (superseded()) return null;
  if (!prepared.systems.length) return null;
  const jobs = prepared.systems;
  const xmls = await recognizeImageBlobsInBatch(jobs.map((job) => job.blob), {
    superseded,
    onProgress: ({ done, total, label }) => onProgress({ done, total, label: label || `正在识别第 ${done + 1} / ${total} 个系统` }),
    unit: "系统",
  });
  if (superseded() || !xmls.length || !xmls.some(Boolean)) return null;
  const parsed = parseSystemBatch(jobs, xmls, { superseded });
  // 单页识别同样对「可疑系统」放大重识别（图片型 PDF 的个别系统会被引擎并/吞小节）。
  await retrySuspiciousSystems(jobs, xmls, parsed, { superseded, onProgress });
  if (superseded()) return null;
  // 单页识别：小节号尽量按「原谱印刷的小节号」显示（第 2 页就是从 11 开始），
  // 这样用户对着纸谱校对时不会错位。拿不到印刷小节号时就从 1 开始。
  const firstAnchor = jobs.find((job) => Number.isFinite(job.anchorBar) && job.anchorBar > 0)?.anchorBar;
  const measureBase = Number.isFinite(firstAnchor) ? firstAnchor : 1;
  const scoreInfo = assemblePageFromSystems(jobs, parsed, { measureBase });
  if (!scoreInfo || !scoreInfo.notes.length) return null;
  // 速度：PDF 文字层的 ♩=68 是精确值，单页识别也优先用它。
  // （识别引擎偶尔把速度读成 6/68 之类的怪值；文字层读不到时再用这一页的识谱图跑速度 OCR 兜底。）
  let tempoResolved = false;
  // 速度：PDF 文字层的 ♩=68 是精确值，单页识别也优先用它。
  // （图片型 PDF 没有文字层，跳过这个注定白跑的请求；识别引擎偶尔把速度读成 6/68 之类的怪值，
  //  文字层读不到时再用这一页的识谱图跑速度 OCR 兜底——引擎已经把谱面 metronome 读出来时不跑。）
  if (!state.lowResPdf && !state.imageOnlyPdf) {
    try {
      const marks = await requestTempoFromPdfText(state.pdfBytes);
      const first = (marks || []).find((mark) => Number(mark.bpm) >= 20 && Number(mark.bpm) <= 320);
      if (first) {
        scoreInfo.tempo = Number(first.bpm);
        scoreInfo.tempoDetected = true;
        scoreInfo.tempoMarks = [{ beat: 0, bpm: Number(first.bpm) }];
        tempoResolved = true;
      }
    } catch { /* 文字层读不到就走 OCR */ }
  }
  // 谱面已经读出速度范围（如 ♩=60-65 → 60）：不需要再用几何数字 OCR 去猜。
  if (scoreInfo.tempoDetected && (scoreInfo.tempoMarks || []).length) tempoResolved = true;
  if (!tempoResolved && !scoreInfo.tempoDetected) {
    try {
      const blob = await omrPageBlob(number, state.loadToken);
      if (blob) {
        const ocrPages = await requestTempoOcr([blob]);
        const tempos = (ocrPages && ocrPages[0] && ocrPages[0].tempos) || [];
        const first = tempos.find((item) => Number(item.bpm) >= 20 && Number(item.bpm) <= 320);
        if (first) {
          scoreInfo.tempo = Number(first.bpm);
          scoreInfo.tempoDetected = true;
          scoreInfo.tempoMarks = [{ beat: 0, bpm: Number(first.bpm) }];
        }
      }
    } catch { /* 读不到就保持默认，界面会提示手填 BPM */ }
  }
  const systemStats = scoreInfo.systemStats || {};
  return {
    scoreInfo,
    staves: prepared.staves,
    diagnostics: {
      staves: prepared.staves,
      targets: jobs.flatMap((job) => job.staves.map((_, staffIndex) => staffIndex)),
      singleStaff: false,
      systemCount: jobs.length,
      wholePage: true,
      systemMode: true,
      wholePageError: "",
      estimatedCount: 0,
      emptyCount: 0,
      failedCount: jobs.length - parsed.filter(Boolean).length,
      source: "engine",
      systemStats,
    },
  };
}

/**
 * 整本「逐系统识别」：逐页切成系统（共 N 个系统图）→ 一次批量送引擎 →
 * 用 PDF 文字层的小节号/拍号/声部标签把每个系统对回原位 → 按页装配。
 *
 * @returns {{entries: (object|null)[], skippedNoStaff: number[], stats: object}|null}
 */
async function recognizeBookBySystems({ totalPages, superseded = () => false, onProgress = () => {} } = {}) {
  const layoutPromise = pdfLayoutForFile();
  const pageJobs = new Map();       // 页码 → {systems, staves}
  const skippedNoStaff = [];
  const jobs = [];
  let preparedPages = 0;
  try {
    const prepareStart = performance.now();
    // 页面准备（渲染 4200px 画布 + 切系统 + 捡小节线）是一页一页的纯前端计算，
    // 同时做 3 页能把 11 页的准备时间从 ~5 秒压到 ~2 秒（画布/二值图都是临时对象，峰值内存可控）。
    const PREPARE_CONCURRENCY = 3;
    for (let start = 1; start <= totalPages; start += PREPARE_CONCURRENCY) {
      if (superseded()) return null;
      const group = [];
      for (let number = start; number < Math.min(totalPages, start + PREPARE_CONCURRENCY - 1) + 1; number++) group.push(number);
      onProgress({ done: 0, total: totalPages, label: `正在准备第 ${group[0]}–${group[group.length - 1]} / ${totalPages} 页（切系统）…` });
      const preparedGroup = await Promise.all(group.map((number) => preparePageSystems(number, state.loadToken)));
      if (superseded()) return null;
      for (let local = 0; local < group.length; local++) {
        const number = group[local];
        const prepared = preparedGroup[local];
        if (!prepared) continue;
        if (!prepared.systems.length) {
          skippedNoStaff.push(number);
          continue;
        }
        pageJobs.set(number, prepared);
        for (const job of prepared.systems) jobs.push(job);
        preparedPages += 1;
        onProgress({ done: number, total: totalPages, label: `已切好第 ${number} / ${totalPages} 页（${prepared.systems.length} 个系统）` });
      }
    }
    const prepareMs = Math.round(performance.now() - prepareStart);
    if (superseded()) return null;
    if (!jobs.length) {
      // 整本都没有五线谱：交给调用方按「简谱页」处理。
      return { entries: new Array(totalPages).fill(null), skippedNoStaff, stats: { systemCount: 0 } };
    }
    // 一次性批量识别所有系统图（服务端会自动按 32 张上限分批跑）。
    const engineStart = performance.now();
    const blobBytes = jobs.reduce((sum, job) => sum + (job.blob?.size || 0), 0);
    const xmls = await recognizeImageBlobsInBatch(jobs.map((job) => job.blob), {
      superseded,
      onProgress: ({ done, total, label }) => onProgress({ done, total, label: label || `已识别 ${done} / ${total} 个系统` }),
      unit: "系统",
    });
    const engineMs = Math.round(performance.now() - engineStart);
    // 调试诊断（?debug=1）：把「每个系统裁片的信息 + 引擎原始 XML」挂到 window 上，
    // 排查「哪个系统没读对」时不用重新识别一遍。裁片二进制按需读取（__pujianDumpBlobs），不占常驻内存。
    if (/[?&]debug=1/.test(location.search)) {
      window.__pujianOmrDump = {
        jobs: jobs.map((job) => ({
          page: job.page, index: job.index, box: job.box, scale: job.scale,
          measureCount: job.measureCount, meterMap: job.meterMap,
          labels: job.labels, anchorBar: job.anchorBar,
        })),
        xmls,
      };
      window.__pujianDumpBlobs = async () => {
        const dumpBlobs = [];
        for (const job of jobs) dumpBlobs.push(await blobToBase64(job.blob));
        return dumpBlobs;
      };
    }
    // 耗时诊断：页面准备（渲染/切系统/裁图编码）与识别引擎各占多少，用户反馈慢时一眼能看出来。
    console.info(`逐系统识别耗时：切系统 ${prepareMs} ms（${preparedPages} 页 ${jobs.length} 个系统，约 ${(blobBytes / 1048576).toFixed(1)} MB）· 引擎 ${engineMs} ms`);
    if (superseded()) return null;
    if (!xmls.length) return null;
    const parsed = parseSystemBatch(jobs, xmls, { superseded });
    // 图片型 PDF 在 1× 裁片下个别系统会被 Audiveris 并/吞小节：对可疑系统放大重识别（通常只有几个）。
    await retrySuspiciousSystems(jobs, xmls, parsed, { superseded, onProgress });
    if (/[?&]debug=1/.test(location.search)) {
      window.__pujianParseDump = parsed.map((info, index) => (info ? {
        page: jobs[index].page, index: jobs[index].index,
        measureContents: info.measureContents, measureMeters: info.measureMeters,
        printedMeter: info.printedMeter, timeSummary: info.timeSummary,
        measureCount: info.measureCount, totalBeats: info.totalBeats,
        partNames: info.partNames, partIds: info.partIds,
        partDetails: info.partDetails, clef: info.clef,
        measures: (info.measures || []).map((measure) => ({
          number: measure.number, implicit: measure.implicit, lengthBeats: measure.lengthBeats,
        })),
      } : null));
    }
    if (superseded()) return null;
    // 按页装配：每页内的系统依次相接（小节号页内从 1 开始，跨页由 mergePageScores 平移）。
    const entries = new Array(totalPages).fill(null);
    let fallbackRoles = [];
    let jobOffset = 0;
    let failedSystems = 0;
    for (let number = 1; number <= totalPages; number++) {
      if (superseded()) return null;
      const prepared = pageJobs.get(number);
      if (!prepared) continue;
      const count = prepared.systems.length;
      const pageJobsSlice = prepared.systems;
      const pageParsed = parsed.slice(jobOffset, jobOffset + count);
      jobOffset += count;
      try {
        const scoreInfo = assemblePageFromSystems(pageJobsSlice, pageParsed, { measureBase: 1, fallbackRoles, deferStatsWarnings: true });
        if (!scoreInfo || !scoreInfo.notes.length) { failedSystems += 1; continue; }
        fallbackRoles = scoreInfo.partNames.slice();
        // 诊断日志：逐系统对比「小节线数 / 印刷拍号 / 解析小节数」，出问题时能一眼看出是哪一页哪个系统。
        const systemTrace = pageJobsSlice.map((job, index) => {
          const info = pageParsed[index];
          return `p${number}s${job.index + 1}[线${job.measureCount}/解析${info ? info.measureCount : "失败"}]`;
        }).join(" ");
        console.info(`逐系统识别：第 ${number} 页 → ${scoreInfo.notes.length} 音 ${scoreInfo.measureCount} 小节 ${scoreInfo.timeSummary} | ${systemTrace}`);
        entries[number - 1] = {
          scoreInfo,
          staves: prepared.staves,
          diagnostics: {
            wholePage: true, source: "engine", emptyCount: 0, failedCount: 0, estimatedCount: 0,
            systemCount: prepared.systems.length,
          },
        };
      } catch (error) {
        console.info(`第 ${number} 页装配失败：`, error);
      }
      onProgress({ done: number, total: totalPages, label: `已装配第 ${number} / ${totalPages} 页` });
    }
    // 调试诊断：每页装配出的声部名（「本该 5 个声部却出来 11 个」时，一眼看出是哪一页/哪个系统拆出来的）。
    if (/[?&]debug=1/.test(location.search)) {
      window.__pujianBookDump = entries.map((entry, index) => (entry ? {
        page: index + 1,
        partNames: entry.scoreInfo.partNames,
        partIds: entry.scoreInfo.partIds,
        noteCounts: (entry.scoreInfo.notes || []).reduce((counts, note) => {
          counts[note.partId] = (counts[note.partId] || 0) + 1;
          return counts;
        }, {}),
        measureCount: entry.scoreInfo.measureCount,
        timeSummary: entry.scoreInfo.timeSummary,
        systemCount: entry.diagnostics?.systemCount || 0,
      } : null));
    }
    try { await layoutPromise; } catch { /* 排版信息只是辅助，失败不影响识别 */ }
    return {
      entries,
      skippedNoStaff,
      stats: {
        pageCount: preparedPages,
        systemCount: jobs.length,
        failedSystems,
        meterSummary: (entries.find(Boolean) || {}).scoreInfo?.timeSummary || "",
      },
    };
  } catch (error) {
    console.info("逐系统整本识别失败，退回逐页识别：", error);
    return null;
  }
}

/**
 * 整本简谱识别（批量）：把 N 页图片**一次**送到 `/api/jianpu/recognize-batch`。
 *
 * 为什么要批量：每页单独调一次 jianpu.py 都要付一次 Python 启动 + numpy/cv2 导入 +
 * 数字模板渲染的开销（实测约 0.42 秒/页）；一次送多页只付一次，实测降到 0.09 秒/页。
 *
 * 返回按页索引的数组，元素是 `{ scoreInfo }` 或 `null`（该页失败）；失败页不中断整批。
 */
async function recognizeJianpuPagesInBatch(blobs, doMidi, beats, { superseded = () => false, onProgress = () => {} } = {}) {
  if (!blobs.length) return [];
  onProgress({ done: 0, total: blobs.length, label: "正在一次送出整本简谱识别（省去每页的解释器启动）…" });
  const images = [];
  for (let index = 0; index < blobs.length; index++) {
    if (superseded()) return [];
    images.push(await blobToBase64(blobs[index]));
  }
  if (superseded()) return [];
  let response;
  try {
    response = await fetch("/api/jianpu/recognize-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ images, do: doMidi, beats }),
    });
  } catch {
    return [];
  }
  if (!response.ok) {
    if (response.status === 503) jianpuAvailable = false;
    return [];
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    return [];
  }
  const pages = Array.isArray(payload.pages) ? payload.pages : [];
  const results = [];
  for (let index = 0; index < blobs.length; index++) {
    if (superseded()) return [];
    const page = pages[index];
    onProgress({ done: index + 1, total: blobs.length, label: `第 ${index + 1} / ${blobs.length} 页已识别` });
    if (!page || page.error) {
      results.push(null);
      continue;
    }
    try {
      const scoreInfo = jianpuToScoreInfo(page, beats);
      results.push(scoreInfo && scoreInfo.notes.length ? { scoreInfo } : null);
    } catch {
      results.push(null);
    }
  }
  return results;
}

/** 从画布裁出一块区域并转成 JPEG。 */
function cropToBlob(box) {
  const offscreen = document.createElement("canvas");
  offscreen.width = box.width;
  offscreen.height = box.height;
  const ctx = offscreen.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, box.width, box.height);
  ctx.drawImage(els.scoreCanvas, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);
  return new Promise((resolve) => offscreen.toBlob(resolve, "image/jpeg", 0.95));
}

function setRecognizeProgress(done, total, label) {
  state.recognizeProgress = { done, total };
  if (!els.recognizeProgress) return;
  els.recognizeProgress.hidden = total <= 0;
  els.recognizeProgressBar.style.width = total ? `${Math.round((done / total) * 100)}%` : "0%";
  els.recognizeProgressLabel.textContent = label || (total ? `已完成 ${done} / ${total} 行谱表` : "");
}

/**
 * 识别"当前画布上的这一页"，返回 { scoreInfo, staves, diagnostics }，不改动主界面状态。
 * 单页识别（recognizeScore）与整本批量识别（recognizeAllPages）共用这一份核心逻辑。
 *
 * @param {object} options
 * @param {(staves: object[]) => (number|"all")} options.pickStaff 决定识别全部谱表还是单行
 * @param {() => boolean} options.superseded 令牌/取消判断，返回 true 时中止并返回 null
 * @param {(progress: {done:number,total:number,label:string}) => void} options.onProgress 进度回调
 */
async function collectPageScore({ pickStaff = () => "all", superseded = () => false, onProgress = () => {} }) {
  const { binary, width, height } = readPageBinary();
  const staves = detectStaves(binary, width, height);
  if (!staves.length) {
    throw new Error("没有检测到五线谱。这页可能是简谱（数字谱）——目前识谱引擎只支持五线谱；也请检查图片是否清晰完整。");
  }
  const selection = pickStaff(staves);
  const singleStaff = Number.isInteger(selection) && selection >= 0 && selection < staves.length;
  const targets = singleStaff ? [selection] : staves.map((_, index) => index);
  const diagnostics = {
    staves, targets, singleStaff, systemCount: 1, wholePage: false, wholePageError: "",
    estimatedCount: 0, emptyCount: 0, failedCount: 0, source: "engine",
  };

  // Audiveris 逐系统识别（主路径）：一页里的每个「行」单独识别，天然保证同一行各声部对齐，
  // 钢琴也不会被拆成两个声部；再用 PDF 文字层的小节号/拍号把各系统接回去。
  // 失败时退回老的「整页识别」，再失败才逐行（homr/粗略估算）。
  if (!singleStaff && audiverisAvailable !== false) {
    onProgress({ done: 0, total: 1, label: "正在逐系统识别（Audiveris）…" });
    let systemOutcome = null;
    try {
      systemOutcome = await recognizePageBySystems(state.pageNumber, {
        displayStaves: staves,
        superseded,
        onProgress: ({ done, total, label }) => onProgress({ done, total, label: label || "正在逐系统识别…" }),
      });
    } catch (error) {
      console.info("逐系统识别失败，退回整页识别：", error);
    }
    if (superseded()) return null;
    if (systemOutcome && systemOutcome.scoreInfo && systemOutcome.scoreInfo.notes.length) {
      return { ...systemOutcome, staves: systemOutcome.staves || staves };
    }
    onProgress({ done: 0, total: 1, label: "正在整页识别（Audiveris，约 10–20 秒）…" });
    const engineResult = await recognizeWholePage();
    if (superseded()) return null;
    if (engineResult.scoreInfo && engineResult.scoreInfo.notes.length) {
      return { scoreInfo: engineResult.scoreInfo, staves, diagnostics: { ...diagnostics, wholePage: true } };
    }
    if (engineResult.unavailable) {
      audiverisAvailable = false;
      updateEngineHint();
    }
    // 整页识别失败（例如分辨率不足或这一页是简谱）：记下原因，继续走逐行流程。
    diagnostics.wholePageError = engineResult.error || "";
  }

  const systems = targets.length === 1
    ? [[targets[0]]]
    : detectSystems(binary, width, height, staves.filter((_, index) => targets.includes(index)))
        .map((system) => system.map((staff) => staves.indexOf(staff)));
  diagnostics.systemCount = systems.length;

  const results = new Map();
  let done = 0;
  let engineMissing = false;
  onProgress({ done: 0, total: targets.length, label: "" });

  for (const index of targets) {
    if (superseded()) return null;
    const staff = staves[index];
    const box = staffCropBox(staff, width, height, staves[index - 1], staves[index + 1]);
    onProgress({ done, total: targets.length, label: `正在识别第 ${done + 1} / ${targets.length} 行谱表` });

    let result = null;
    let clef = els.clefSelect.value;
    if (!engineMissing && homrAvailable !== false) {
      const blob = await cropToBlob(box);
      if (superseded()) return null;
      const engineResult = blob ? await recognizeImageBlob(blob, "homr", 0, state.timeSignatureHint) : { unavailable: true };
      if (superseded()) return null;
      if (engineResult.unavailable) {
        engineMissing = true;
      } else if (engineResult.empty) {
        result = { notes: [], tempo: 84, measureCount: 0, warnings: [], clef: "", empty: true };
        diagnostics.emptyCount++;
      } else if (engineResult.scoreInfo) {
        result = engineResult.scoreInfo;
        clef = CLEF_BY_SIGN[result.clef] || clef;
        if (!result.notes.length) {
          result.empty = true;
          diagnostics.emptyCount++;
        }
      } else {
        // 这一行引擎确实失败了：如实标记，不用像素估算去"猜"（那只会产生假音符）。
        result = { notes: [], tempo: 84, measureCount: 0, warnings: [], clef: "", error: engineResult.error };
        diagnostics.failedCount++;
      }
    }
    // 只有整台引擎都不可用时，才退回浏览器内的粗略估算。
    if (!result) {
      result = estimateStaffNotes(staff, binary, width, height, clef);
      diagnostics.estimatedCount++;
    }

    // 本机引擎不返回音符在谱面上的坐标，这里不再尝试用像素检测去"反推"位置：
    // 在真实雕版谱上（谱号涡卷、歌词、圆滑线）误检率很高，画出来的点反而会误导。
    // 谱面导航改用"谱表框 + 行高亮 + 音高基准线"，这三者是 100% 可靠的。
    result.staffIndex = index;
    result.clefName = clef;
    results.set(index, result);
    done++;
    onProgress({ done, total: targets.length, label: "" });
  }

  if (superseded()) return null;
  const merged = mergeSystemScores(systems, results);
  if (!merged.notes.length) {
    // 所有谱表都没能读出音符：最常见的两种情况是这一页是简谱（数字谱），
    // 或者图片分辨率不足。明确说出来，不要让用户对着"失败"干猜。
    if (diagnostics.failedCount === targets.length && !diagnostics.estimatedCount && !diagnostics.emptyCount) {
      throw new Error("没有识别出任何音符。这页可能是简谱（数字谱）——识谱引擎只支持五线谱；也可能是图片不清晰，可换更清晰的整页图片再试。");
    }
    throw new Error("逐行识别没有提取到音符，可点击“添加”手动录入。");
  }
  diagnostics.source = diagnostics.estimatedCount === targets.length ? "estimate" : (diagnostics.estimatedCount ? "mixed" : "engine");
  return { scoreInfo: merged, staves, diagnostics };
}

/**
 * 把「全曲级别」的提醒合并进 scoreInfo.warnings：
 *  - 记号类的（歌词、装饰音、琶音）按全曲总数说一次，不逐页刷屏；
 *  - 识别结构类的（补小节/裁小节/音符超出小节）按全曲总数说一次。
 * 逐系统识别是一页页装配的，这些提示若不合并会出现十几条几乎一样的文字。
 */
function mergeScoreWarnings(scoreInfo) {
  if (!scoreInfo) return;
  const warnings = new Set(scoreInfo.warnings || []);
  const counts = scoreInfo.symbolCounts || {};
  if (counts.lyrics) warnings.add(`识别到歌词（${counts.lyrics} 处），试听不演唱歌词。`);
  if (counts.ornaments) warnings.add("装饰音（波音/颤音/回音等）已识别，但试听不会模拟这些效果。");
  if (counts.arpeggiates) warnings.add("琶音记号已识别，试听按和弦同时发声处理。");
  const stats = scoreInfo.systemStats || {};
  if (stats.trimmedMeasures) warnings.add(`有 ${stats.trimmedMeasures} 个多识别出来的小节没有并入结果（已按印刷小节线为准）。`);
  if (stats.appendedMeasures) warnings.add(`原谱比识别结果多 ${stats.appendedMeasures} 个小节（识别漏读了小节线），已按印刷拍号补齐空小节。`);
  if (stats.overflowNotes) warnings.add(`有 ${stats.overflowNotes} 个音符超出了一小节的范围（识别误差），试听时它们会挤到下一小节开头。`);
  scoreInfo.warnings = [...warnings];
}

/** 谱面记号的中文摘要：让用户看到「圆滑线/连音线/力度/渐强渐弱…确实被识别出来了」。 */
function symbolSummaryText(scoreInfo) {
  const counts = (scoreInfo && scoreInfo.symbolCounts) || {};
  const items = [];
  const push = (label, value) => {
    const count = Math.round(Number(value) || 0);
    if (count > 0) items.push(`${label} ${count}`);
  };
  push("圆滑线", counts.slurs);
  push("连音线", counts.ties);
  push("断奏", (counts.staccato || 0) + (counts.staccatissimo || 0));
  push("重音", (counts.accent || 0) + (counts.marcato || 0));
  push("保持音", counts.tenuto);
  push("延长号", counts.fermatas);
  push("力度记号", counts.dynamics);
  push("渐强/渐弱", Math.round((counts.wedges || 0) / 2));
  push("三连音", counts.tuplets);
  push("琶音", counts.arpeggiates);
  push("装饰音", counts.ornaments);
  push("歌词", counts.lyrics);
  if (!items.length) return "";
  return `识别到谱面记号：${items.join(" · ")}`;
}

/**
 * 「这份/这页应该有哪些声部」——包含整段休止、0 个音的声部。
 *
 * 逐系统识别会把整页休止的声部也保留下来（例如《敕勒歌》第 1 页陶笛全是整小节休止），
 * 但如果声部面板只按「有音符的 partId」列行，用户会以为「陶笛被裁掉了」。
 * 只有标准 P1..Pn 标识才做这个推断；简谱等自定义标识不猜。
 */
function expectedPartsForScore(scoreInfo) {
  if (!scoreInfo) return [];
  const partNames = Array.isArray(scoreInfo.partNames) ? scoreInfo.partNames : [];
  if (!partNames.length) return [];
  let partIds = Array.isArray(scoreInfo.partIds) ? [...scoreInfo.partIds] : [];
  if (partIds.length !== partNames.length) {
    const notes = scoreInfo.notes || [];
    const standard = notes.length > 0 && notes.every((note) => /^P\d+$/.test(String(note.partId || "")));
    if (!standard) return [];
    partIds = partNames.map((_, index) => `P${index + 1}`);
  }
  const nameByPart = new Map();
  for (const note of scoreInfo.notes || []) {
    if (note.partId && !nameByPart.has(note.partId)) nameByPart.set(note.partId, note.partName || "");
  }
  return partIds.map((key, index) => ({
    key: String(key),
    name: nameByPart.get(key) || partNames[index] || `声部 ${index + 1}`,
  }));
}

/** 本页/本曲「整段休止、一个音都没有」的声部名（用于详情行提醒，避免误会成声部丢失）。 */
function silentPartNames(scoreInfo) {
  if (!scoreInfo) return [];
  const sounding = new Set((scoreInfo.notes || []).map((note) => note.partId));
  return expectedPartsForScore(scoreInfo)
    .filter((part) => !sounding.has(part.key))
    .map((part) => part.name);
}

/** 识别结果详情行（单页/整本共用的中文说明）。 */
function describeScoreDetails(scoreInfo, extra = "") {
  if (!scoreInfo) return "";
  const silentParts = silentPartNames(scoreInfo);
  const parts = [
    `${scoreInfo.notes.length} 个音符`,
    `${(scoreInfo.partNames || []).length} 个声部`,
    `${scoreInfo.measureCount} 小节`,
    scoreInfo.timeSummary,
    scoreInfo.keySummary,
    scoreInfo.tempoDetected ? `♩=${Math.round(scoreInfo.tempo)}` : "",
    silentParts.length ? `${silentParts.join("、")}当前整段休止（不是被裁掉）` : "",
    symbolSummaryText(scoreInfo),
  ].filter(Boolean);
  return parts.join(" · ") + selfCheckSummary(scoreInfo) + (extra || "");
}

/**
 * 把谱面上的演奏记号落到「试听/MIDI 导出真正用到的字段」上：
 *  - playBeats：断奏变短、保持音/延长号变长、圆滑线连到下一个音（连奏不中断）；
 *  - velocity：力度记号 p/mf/f、渐强渐弱、重音 → 每个音的强弱。
 * 只改演奏用的派生字段，不改 durationBeats（谱面显示的时值保持原样）。
 */
function applyScoreExpression(scoreInfo) {
  if (!scoreInfo || !Array.isArray(scoreInfo.notes) || !scoreInfo.notes.length) return;
  const notes = scoreInfo.notes;
  const dynamics = (scoreInfo.dynamicsMarks || [])
    .map((mark) => ({ beat: Number(mark.beat) || 0, value: Number(mark.dynamics) }))
    .filter((mark) => Number.isFinite(mark.value))
    .sort((left, right) => left.beat - right.beat);
  const wedges = (scoreInfo.wedgeMarks || [])
    .map((mark) => ({
      start: Number(mark.startBeat) || 0,
      end: Number(mark.endBeat) || 0,
      direction: mark.type === "diminuendo" ? -1 : 1,
      spread: Number(mark.spread) > 0 ? Number(mark.spread) : 12,
    }))
    .filter((mark) => mark.end > mark.start)
    .sort((left, right) => left.start - right.start);
  // 同一个「声部+行+声部号」里，下一个音的起拍（圆滑线要连到它；断奏/延长号不能盖过它）。
  const groups = new Map();
  for (const note of notes) {
    const key = `${note.partId}|${note.voice || "1"}|${note.staff || "1"}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(note);
  }
  const nextOnset = new Map();
  for (const list of groups.values()) {
    list.sort((left, right) => (Number(left.startBeat) || 0) - (Number(right.startBeat) || 0));
    for (let index = 0; index < list.length; index++) {
      if (index + 1 < list.length) nextOnset.set(list[index], Number(list[index + 1].startBeat) || 0);
    }
  }
  let dynamicsIndex = 0;
  let wedgeIndex = 0;
  const ordered = [...notes].sort((left, right) => (Number(left.startBeat) || 0) - (Number(right.startBeat) || 0));
  for (const note of ordered) {
    const start = Number(note.startBeat) || 0;
    const duration = Number.isFinite(Number(note.durationBeats)) ? Number(note.durationBeats) : 1;
    let value = 80;
    while (dynamicsIndex < dynamics.length && dynamics[dynamicsIndex].beat <= start + 0.0001) {
      value = dynamics[dynamicsIndex].value;
      dynamicsIndex += 1;
    }
    while (wedgeIndex < wedges.length && wedges[wedgeIndex].end <= start + 0.0001) wedgeIndex += 1;
    for (let index = wedgeIndex; index < wedges.length; index++) {
      const wedge = wedges[index];
      if (wedge.start > start) break;
      if (start <= wedge.end) {
        const progress = (start - wedge.start) / (wedge.end - wedge.start);
        value += wedge.direction * wedge.spread * progress;
        break;
      }
    }
    if (note.articulation === "accent") value += 14;
    else if (note.articulation === "marcato") value += 22;
    note.velocity = Math.max(20, Math.min(127, Math.round(value)));

    // 断奏/保持音/延长号：改变「实际发声时长」，但不改谱面时值。
    let playBeats = duration;
    if (note.articulation === "staccato") playBeats = duration * 0.6;
    else if (note.articulation === "staccatissimo") playBeats = duration * 0.4;
    else if (note.articulation === "tenuto") playBeats = duration * 1.05;
    if (note.fermata) playBeats = Math.max(playBeats, duration) * 1.6;
    const next = nextOnset.get(note);
    if (Number.isFinite(next) && next > start) {
      const reach = next - start;
      if (note.slurStart && reach <= duration * 2.6) {
        // 圆滑线：连到下一个音（不留缝），听感是连奏。
        playBeats = Math.max(playBeats, reach);
      } else if (playBeats > reach + 0.0001 && !note.fermata) {
        // 断奏/保持音不要盖过下一个音的起拍。
        playBeats = Math.min(playBeats, reach);
      }
    }
    if (Number.isFinite(playBeats) && playBeats > 0) {
      note.playBeats = Math.max(0.05, Math.round(playBeats * 1000) / 1000);
    }
  }
}

/** 试听/MIDI 真正使用的音长：优先 playBeats（带断奏/连奏/延长号处理），否则用谱面时值。 */
function soundingBeats(note) {
  if (!note) return 1;
  if (Number.isFinite(Number(note.playBeats)) && Number(note.playBeats) > 0) return Number(note.playBeats);
  return beatsForNote(note);
}

/** 把一页识别结果写进主界面（单页识别与整本识别共用的收尾步骤）。
 *  `page` = 这份结果对应哪一页（翻页时决定要不要在谱面上画音符点）；整本合并结果传 null。 */
function commitScore(scoreInfo, staves, source, { title, page } = {}) {
  // 本机引擎的识别结果：把散乱的时值吸附到拍号网格上（只改节奏、不改音高），
  // 否则扫描谱里那些 0.375 拍、3.75 拍的零头会让整曲听起来「散」。MusicXML 导入不动。
  if (source === "engine") quantizeScoreRhythm(scoreInfo);
  for (const note of scoreInfo.notes) note.duration = durationFromBeats(note.durationBeats);
  // 整曲级别的提示合并成一条条（歌词/补小节/超出小节…），避免逐页重复十几遍。
  mergeScoreWarnings(scoreInfo);
  // 演奏记号落地：断奏/保持音/延长号/圆滑线/力度/渐强渐弱 → 试听与 MIDI 导出的音长、强弱。
  applyScoreExpression(scoreInfo);
  dedupePartNames(scoreInfo.notes);
  // 「这份/这页应该有哪些声部」：含整段休止、0 个音的声部（例如《敕勒歌》第 1 页陶笛）。
  // 声部面板会把它们列成「0音（休止）」，避免用户以为声部被裁掉了。
  state.expectedParts = expectedPartsForScore(scoreInfo);
  state.expectedPartsSource = scoreInfo;
  clearTimbreCache();
  state.scoreInfo = scoreInfo;
  state.notes = scoreInfo.notes;
  state.staffBoxes = staves;
  state.scorePage = page === undefined ? state.pageNumber : page;
  state.recognitionSource = scoreInfo.notes.length ? source : null;
  state.transposeOffset = 0;
  if (els.transposeInput) els.transposeInput.value = "0";
  updatePartControls(true);
  state.recognized = true;
  els.clefSelect.disabled = false;
  if (title) els.scoreTitle.textContent = title;
  renderNotes();
  refreshScoreOverlay();
  updateRecognitionBanner();
  // 记住这次识别到的拍号：同一份文件后面几页/后面几次识别可以复用它。
  // 变拍子的谱（如《敕勒歌》第 54、66 小节转 6/4）timeSummary 是一句说明而不是纯拍号，
  // 这时取「第一个拍号」当主拍号。
  const hintMeter = /^\d+\/\d+$/.test(scoreInfo.timeSummary || "")
    ? scoreInfo.timeSummary
    : ((scoreInfo.meterChanges && scoreInfo.meterChanges[0] && scoreInfo.meterChanges[0].meter) || "");
  if (hintMeter) state.timeSignatureHint = hintMeter;
  // 谱面速度（如 ♩=66）：识别/导入到就自动填进右上角 BPM。
  // 以前这里只对 MusicXML 导入生效，扫描谱识别出的速度进不了输入框，试听会退回默认 84 BPM
  // （用户反馈「怎么这么快」的根因：原谱 66，默认 84 快了 27%）。
  // 起始速度：优先用「第 0 拍的速度标记」，没有就从全曲速度标记里推断
  // （很多谱只在中间某页印一次 ♩=138，例如 Hall of the Mountain King；
  //   以前只取第 0 拍，读不到就一路用默认 84，听感就是「怎么这么快/这么慢」）。
  applyDetectedTempo(scoreInfo);
  if (!scoreInfo.tempoDetected && source === "engine") {
    const tempoNote = "谱面上没有识别到速度标记（也可能本机没装 OCR 语言包），当前试听用的是右上角 BPM；"
      + "请按谱面左上角的 ♩=?? 改一下，速度才会和原谱一致。";
    if (!(scoreInfo.warnings || []).includes(tempoNote)) scoreInfo.warnings = [...(scoreInfo.warnings || []), tempoNote];
  }
  // 图片型低清 PDF：把「为什么不准」如实写进结果，而不是让用户对着错音纳闷。
  scheduleTimbrePreload();

  if (state.lowResPdf) {
    const note = `这份 PDF 是图片型文档（每页约 ${state.lowResPdf.dpi} DPI），谱面字号太小，识别准确率会明显下降；`
      + "建议换 300 DPI 以上的清晰扫描件或矢量 PDF，并逐音校对后再使用。";
    if (!(scoreInfo.warnings || []).includes(note)) scoreInfo.warnings = [...(scoreInfo.warnings || []), note];
  } else if (state.imageOnlyPdf) {
    const note = "这份 PDF 每页是一张位图（不是矢量谱）：已按高分辨率识别；"
      + "图片型谱的声部/节奏准确率仍会低于矢量 PDF，建议逐音校对后再使用。";
    if (!(scoreInfo.warnings || []).includes(note)) scoreInfo.warnings = [...(scoreInfo.warnings || []), note];
  }
}

/**
 * 空闲时后台预加载「这次识别/导入会用到」的采样音源。
 *
 * 为什么值得：真实钢琴/人声这些采样音源第一次加载要 2–8 秒（11 分钟大谱实测 8 秒），
 * 以前要等用户点「导出 MP3」才开始加载，那几秒全加在导出耗时上；点播放也会卡一下。
 * 现在识别完成 1.5 秒后（用户通常还在看谱面）就在后台按需加载，导出/试听时已经就绪。
 * 只加载当前乐谱实际用到的音色，不会把 83 个音源全读进来。
 */
let timbrePreloadTimer = null;
function scheduleTimbrePreload() {
  if (timbrePreloadTimer) clearTimeout(timbrePreloadTimer);
  timbrePreloadTimer = setTimeout(() => {
    timbrePreloadTimer = null;
    if (!state.notes.length) return;
    // 按「音色」去重而不是按声部：几个声部（包括复制出来的重复声部）用同一份音源时只加载一次。
    const neededTimbres = new Set();
    for (const part of collectParts()) {
      const timbre = timbreForPart(part.key);
      if (!isSampledTimbre(timbre) || neededTimbres.has(timbre)) continue;
      neededTimbres.add(timbre);
      // 不 await：让它在后台慢慢加载，界面上只会看到状态栏的进度提示。
      // 只加载这份乐谱用到的音高（+粗网格），首次加载比整库加载快 3 倍以上。
      preloadTimbreBank(timbre, { reason: "score" });
    }
  }, 1500);
}

/**
 * 把「识别到的速度」落到界面上。
 *
 * 为什么不是简单地把 scoreInfo.tempo 填进去：识别引擎给出的 tempo 只代表第 0 拍附近有没有标记，
 * 像 Hall of the Mountain King 这种「开头没印、中段才印 ♩=138」的谱，按老逻辑会一路用默认 84。
 * 这里用 detectStartTempo 从全曲速度标记推断，并把「本谱有几处变速」如实告诉用户。
 */
function applyDetectedTempo(scoreInfo) {
  if (!scoreInfo) return;
  const marks = scoreInfo.tempoMarks || [];
  const detected = detectStartTempo(marks);
  if (detected) {
    scoreInfo.tempo = detected.bpm;
    scoreInfo.tempoDetected = true;
    scoreInfo.tempoSource = detected.source;
    if (els.tempoInput) els.tempoInput.value = String(Math.round(detected.bpm));
  }
  updateTempoHint(marks, detected);
}

/** 速度输入框下面的说明：这一整份谱有几处速度变化、播放会不会跟着变。 */
function updateTempoHint(marks, detected) {
  const hint = els.tempoHint;
  if (!hint) return;
  const count = Array.isArray(marks) ? marks.length : 0;
  hint.hidden = false;
  if (!count) {
    hint.textContent = "谱面上没有读到速度标记：当前 BPM 用于整曲。";
    return;
  }
  if (count === 1) {
    const source = detected && detected.source === "opening"
      ? "开头就有标记"
      : (detected && detected.source === "single" ? "标记在乐曲中段，已用作整曲速度" : "已按标记设定");
    hint.textContent = `读到 1 处速度标记（♩=${Math.round(marks[0].bpm)}，${source}）；播放会按它走。`;
    return;
  }
  const first = Math.round(marks[0].bpm), last = Math.round(marks[marks.length - 1].bpm);
  hint.textContent = `读到 ${count} 处速度变化（♩=${first} → ♩=${last}）；播放会自动分段变速，改 BPM 会整体等比缩放。`;
}

/**
 * 把一页的「速度标记像素坐标」换算成「第几拍」。
 *
 * 依靠已识别的谱表几何（state.staffBoxes 里每行谱表的 y 范围）与小节数：
 *   · y 决定标记属于哪个系统（取 y 最接近、且不高于标记的那一行谱表作为该系统的起点）；
 *   · 系统内按「第几个系统」换算成小节号（整本识别时各系统依次排下去）；
 *   · x 在系统宽度内的相对位置 → 小节内第几拍（谱面左侧是第 1 拍）。
 * 这套换算是近似的（速度记号一般印在小节线左侧、系统开头），但足以让播放"在该小节变速"。
 */
function mapTempoMarksToBeats(pages, stavesByPage, measuresPerPage) {
  const marks = [];
  pages.forEach((pageInfo, pageIndex) => {
    const staves = stavesByPage[pageIndex] || [];
    const measureBase = measuresPerPage[pageIndex] || 0;
    const measureCount = measuresPerPage[pageIndex] || 0;
    if (!staves.length || !measureCount) return;
    // 按谱表 y 排序，同一系统内的多行谱表归并成一个"系统"
    const sorted = [...staves].sort((a, b) => a.top - b.top);
    const systems = [];
    for (const staff of sorted) {
      const last = systems[systems.length - 1];
      if (last && staff.top - last.bottom < 220) {
        last.bottom = Math.max(last.bottom, staff.bottom);
        last.staves.push(staff);
      } else {
        systems.push({ top: staff.top, bottom: staff.bottom, staves: [staff] });
      }
    }
    // 小节数按系统均分（识别的谱表几何不细分小节边界，这里按拍位近似）
    const perSystem = Math.max(1, Math.round(measureCount / Math.max(1, systems.length)));
    for (const tempo of pageInfo.tempos || []) {
      let systemIndex = 0;
      for (let index = 0; index < systems.length; index += 1) {
        if (tempo.y >= systems[index].top - 80) systemIndex = index;
      }
      const system = systems[systemIndex] || systems[0];
      const measureIndex = Math.min(measureCount - 1, systemIndex * perSystem);
      // x 归一化到 0–1 → 小节内第几拍（速度记号通常在最左，约第 0–1 拍）
      const width = Math.max(1, system.staves[0].right - system.staves[0].left);
      const relative = Math.max(0, Math.min(1, (tempo.x - system.staves[0].left) / width));
      const beatInMeasure = Math.min(3.5, Math.max(0, relative * 4));
      const beat = (measureBase + measureIndex) * 4 + beatInMeasure;
      marks.push({ beat, bpm: tempo.bpm, source: "spatial-ocr", page: pageInfo.page, x: tempo.x, y: tempo.y });
    }
  });
  return marks;
}

/**
 * 对当前文件的所有页跑一次「速度 OCR」，返回 [{page, tempos}]。
 * 用的是识别时同一套 OMR 高清图（omrPageBlob），所以不需要再渲染一遍。
 */
async function requestTempoOcr(pageBlobs) {
  if (!pageBlobs.length) return [];
  const images = [];
  for (const blob of pageBlobs) {
    try {
      const buffer = await blob.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let binary = "";
      const chunk = 0x8000;
      for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
      }
      images.push(btoa(binary));
    } catch (error) {
      console.info("速度 OCR：图片编码失败", error);
    }
  }
  if (!images.length) return [];
  try {
    const response = await fetch("/api/omr/tempo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ images }),
    });
    if (!response.ok) return [];
    const payload = await response.json();
    return payload.pages || [];
  } catch (error) {
    console.info("速度 OCR 接口不可用", error);
    return [];
  }
}

/**
 * 合并「MusicXML 自带的速度标记」与「谱面 OCR 读到的速度标记」。
 *
 * 以 OCR 为准：Audiveris 实测会把 ♩=138 读成 66、5 处只认出 1 处；
 * 但 OCR 也可能读空（比如谱面速度用斜体字印刷）。所以：
 *   · OCR 有结果 → 用 OCR（并按 beat 排序去重）；
 *   · OCR 没有 → 保留 MusicXML 的；
 *   · 两者都有且相差很大 → 保留 OCR，同时把差异写进 warnings 让用户知道。
 */
/** 把「4/4」「3/8」这类拍号换算成每小节多少拍（四分音符 = 1 拍）。 */
function beatsPerMeasureFromSummary(timeSummary) {
  const matched = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(String(timeSummary || ""));
  if (!matched) return 4;
  const beats = Number(matched[1]);
  const beatType = Number(matched[2]);
  if (!beats || !beatType) return 4;
  return (beats * 4) / beatType;
}

/**
 * 整本识别流程里调用速度 OCR，并把结果映射成拍位。
 *
 * 页面来源：`prepared` 里已经存了每页的 OMR 高清图 blob（识别时渲染的同一份），
 * 直接复用，不需要再渲染一遍。返回 [{beat, bpm}]（已按拍位排序、去重）。
 */
/**
 * 从 PDF 文字层读速度标记（最可靠：速度和印刷小节号都是精确值）。
 *
 * 只有 PDF 有文字层；图片文件直接返回 []（走 OCR 兜底）。
 * @param {Blob|null} pdfBlob 当前文件的 PDF 数据
 * @returns {Promise<Array<{page, bpm, bar}>>}
 */
async function requestTempoFromPdfText(pdfBlob) {
  if (!pdfBlob) return [];
  try {
    const response = await fetch("/api/omr/tempo-text", {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: pdfBlob,
    });
    if (!response.ok) return [];
    const payload = await response.json();
    return payload.marks || [];
  } catch (error) {
    console.info("PDF 文字层速度读取不可用，回退 OCR", error);
    return [];
  }
}

/**
 * 把「文字层速度标记」换算成播放用的拍位。
 *
 * 文字层给的是 (页, 印刷小节号, BPM)，换算只需要：小节号 × 每小节拍数 = 拍位。
 * 每小节拍数用识别结果里的 timeSummary（4/4 → 4 拍）。
 */
function tempoMarksFromPdfText(marks, { beatsPerMeasure = 4 } = {}) {
  const result = [];
  for (const mark of marks) {
    const bpm = Number(mark.bpm);
    const bar = Number(mark.bar);
    if (!Number.isFinite(bpm) || bpm < 20 || bpm > 320) continue;
    // 没有小节号的（例如开头的「Alla marcia ... ♩=138」）当作乐曲起始速度
    const beat = Number.isFinite(bar) && bar > 0 ? (bar - 1) * beatsPerMeasure : 0;
    result.push({ beat, bpm, source: "pdf-text", bar: Number.isFinite(bar) ? bar : null });
  }
  // 去重：同一拍位保留第一个；按拍位排序
  const seen = new Set();
  const unique = [];
  for (const mark of result.sort((left, right) => left.beat - right.beat)) {
    const key = `${mark.beat}|${mark.bpm}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(mark);
  }
  return unique;
}

/**
 * 速度查询的「现做」入口：先试 PDF 文字层，再回退到图片 OCR。
 *
 * 返回 [{beat, bpm}]（已按拍位排序、去重）；`prefetched` 传入整本识别快路径里
 * 在识别期间就并行启动的速度查询（见 startTempoLookup），直接复用它的结果。
 * 语义与改动前一致：文字层优先、OCR 兜底、映射规则不变。
 */
async function applyTempoOcr(prepared, entries, totalPages, superseded, prefetched = null) {
  // 主路径：PDF 文字层（速度和印刷小节号都是精确值，实测 Hall 曲 22 处全部读出）
  if (prefetched) {
    const marks = await prefetched.textMarksPromise;
    if (superseded()) return [];
    if (marks.length) {
      const beats = beatsPerMeasureFromSummary((entries.find(Boolean) || {}).scoreInfo?.timeSummary);
      console.info("速度：从 PDF 文字层读到", marks.length, "处");
      return tempoMarksFromPdfText(marks, { beatsPerMeasure: beats });
    }
    const { pages: ocrPages, pageNumbers } = await prefetched.ocrPromise;
    if (superseded() || !ocrPages.length) return [];
    const mapped = mapOcrTempoMarksToBeats(ocrPages, entries, pageNumbers);
    console.info("速度 OCR 结果：", mapped);
    return mapped;
  }
  // 逐页兜底路径：识别已经全部结束，这里现场读文字层 / 跑 OCR
  if (state.file && state.pdf && state.pdfBytes) {
    const marks = await requestTempoFromPdfText(state.pdfBytes);
    if (superseded()) return [];
    if (marks.length) {
      const beats = beatsPerMeasureFromSummary((entries.find(Boolean) || {}).scoreInfo?.timeSummary);
      console.info("速度：从 PDF 文字层读到", marks.length, "处");
      return tempoMarksFromPdfText(marks, { beatsPerMeasure: beats });
    }
  }
  // 兜底：图片文件的 OCR（没有文字层）
  const pages = prepared.filter((item) => item.blob).map((item) => item.blob);
  if (!pages.length) return [];
  const pageNumbers = prepared.filter((item) => item.blob).map((item) => item.number);
  let ocrPages = [];
  try {
    ocrPages = await requestTempoOcr(pages);
  } catch (error) {
    console.info("速度 OCR 失败，使用 MusicXML 自带的速度标记", error);
    return [];
  }
  if (superseded() || !ocrPages.length) return [];
  const mapped = mapOcrTempoMarksToBeats(ocrPages, entries, pageNumbers);
  console.info("速度 OCR 结果：", mapped);
  return mapped;
}

/**
 * 把每页的 OCR 候选（x/y 坐标 + bpm）映射成全曲拍位。
 *
 * 原先这段逻辑内联在 applyTempoOcr 后半段，抽出来供「并行快路径」和「逐页兜底路径」
 * 共用，避免两处各写一遍、将来只改一处导致行为分叉。
 */
function mapOcrTempoMarksToBeats(ocrPages, entries, pageNumbers) {
  // 每页的小节数与谱表几何（谱表几何从识别结果里拿；拿不到就只按页均分估计）
  const measuresPerPage = [];
  const stavesByPage = [];
  for (const number of pageNumbers) {
    const index = number - 1;
    const entry = entries[index];
    const count = entry && entry.scoreInfo ? entry.scoreInfo.measureCount : 0;
    measuresPerPage.push(count);
    // 优先用整页识别时返回的谱表框（state.staffBoxes 只对应最后一页，所以用 entries 里的）
    const staffs = entry && entry.staves && entry.staves.length
      ? entry.staves.map((staff) => ({ top: staff.top, bottom: staff.bottom, left: staff.left, right: staff.right }))
      : [];
    if (!staffs.length && entry && entry.scoreInfo) {
      // 没有谱表几何：按「页面纵向均分成系统」的粗略估计（宁可位置偏一点，也别丢掉速度变化）
      // 用当前已渲染的画布尺寸（识别时它就是这一页的显示图，坐标系与 OMR 图按比例一致）
      const pageHeight = els.scoreCanvas?.height || els.overlayCanvas?.height || 2600;
      const pageWidth = els.scoreCanvas?.width || els.overlayCanvas?.width || 2000;
      const systems = Math.max(1, Math.round(count / 3));
      for (let sysIndex = 0; sysIndex < systems; sysIndex += 1) {
        const top = Math.round((sysIndex + 0.15) * pageHeight / systems);
        const bottom = Math.round((sysIndex + 0.85) * pageHeight / systems);
        staffs.push({ top, bottom, left: 100, right: pageWidth - 100 });
      }
    }
    stavesByPage.push(staffs);
  }
  return mapTempoMarksToBeats(ocrPages, stavesByPage, measuresPerPage);
}

/**
 * 在「整本识别请求已发出、等 Audiveris 返回」的空档里，并行准备速度记号材料。
 *
 * 为什么值得：识别一整本要几十秒（实测 8 页 150 DPI 图片型 PDF 约 45–85 秒），
 * 客户端原本完全空转，等识别结束后才串行跑速度 OCR（8 页实测文字层尝试 ~5 秒 +
 * 图片 OCR ~10 秒 ≈ 15 秒）。现在把这段时间挪到空档里，识别结果回来时通常已经就绪。
 *
 * 语义与改动前一致：
 * - 图片型 PDF（state.lowResPdf 为真）没有文字层 → 跳过 /api/omr/tempo-text（原来白跑约 5 秒）；
 * - 有文字层的 PDF 仍以文字层结果优先，文字层读不到才回退图片 OCR；
 * - OCR 用 3 倍高清图（OMR 图上等号横线太细，检不全），结果仍交给
 *   mapTempoMarksToBeats 映射，不改变去重与优先级。
 *
 * @returns {{textMarksPromise: Promise<Array>, ocrPromise: Promise<{pages: Array, pageNumbers: number[]}>}}
 */
function startTempoLookup(staffPages, fileToken, superseded) {
  const textMarksPromise = (state.file && state.pdf && state.pdfBytes && !state.lowResPdf && !state.imageOnlyPdf)
    ? requestTempoFromPdfText(state.pdfBytes)
    : Promise.resolve([]);
  const ocrPromise = (async () => {
    let textMarks = [];
    try {
      textMarks = await textMarksPromise;
    } catch {
      textMarks = [];
    }
    // 文字层已经读到速度：不必再渲染 3 倍图跑 OCR（识别期间客户端的活到此为止）
    if (superseded() || textMarks.length) return { pages: [], pageNumbers: [] };
    const sources = [];
    for (const item of staffPages) {
      if (superseded()) return { pages: [], pageNumbers: [] };
      try {
        const blob = await tempoPageBlob(item.number, fileToken);
        if (blob) sources.push({ number: item.number, blob });
      } catch (error) {
        console.info("第 " + item.number + " 页速度 OCR 取图失败：", error);
      }
    }
    if (superseded() || !sources.length) return { pages: [], pageNumbers: [] };
    let ocrPages = [];
    try {
      ocrPages = await requestTempoOcr(sources.map((item) => item.blob));
    } catch (error) {
      console.info("速度 OCR 失败，使用 MusicXML 自带的速度标记", error);
      return { pages: [], pageNumbers: [] };
    }
    return { pages: ocrPages, pageNumbers: sources.map((item) => item.number) };
  })();
  return { textMarksPromise, ocrPromise };
}

function mergeTempoMarks(xmlMarks, ocrMarks) {
  const clean = (list) => (list || [])
    .map((mark) => ({ beat: Number(mark.beat) || 0, bpm: Number(mark.bpm) }))
    .filter((mark) => Number.isFinite(mark.bpm) && mark.bpm >= 20 && mark.bpm <= 320)
    .sort((left, right) => left.beat - right.beat);
  const fromXml = clean(xmlMarks);
  const fromOcr = clean(ocrMarks);
  if (!fromOcr.length) return fromXml;
  // OCR 的拍位是近似值，同一小节内的多个标记按 beat 去重
  const merged = [];
  for (const mark of fromOcr) {
    if (merged.length && Math.abs(merged[merged.length - 1].beat - mark.beat) < 2
        && Math.abs(merged[merged.length - 1].bpm - mark.bpm) < 0.5) continue;
    merged.push(mark);
  }
  return merged;
}

/**
 * 单页识别：整页交给 Audiveris（优先）；失败则把整页切成一行行谱表分别识别，
 * 再按"系统内并行、系统间顺序"拼回多声部（避免多声部被压平成单一旋律）。
 */
async function recognizeScore() {
  if (!state.file || !els.scoreCanvas.width) return;
  if (state.isRecognizing) return;
  state.isRecognizing = true;
  state.cancelRecognize = false;
  const token = ++state.recognizeToken;
  const fileToken = state.loadToken;
  const superseded = () => token !== state.recognizeToken || fileToken !== state.loadToken || state.cancelRecognize;
  stopPlayback();
  state.selection = null;
  els.processingOverlay.hidden = false;
  els.recognizeButton.disabled = true;
  els.recognizeLabel.textContent = "正在识别…";
  els.recognizeAllButton.disabled = true;
  els.clefSelect.disabled = true;
  els.staffSelect.disabled = true;
  els.cancelRecognize.hidden = false;
  setRecognizeProgress(0, 0, "正在分析谱表…");
  els.scoreHint.textContent = audiverisAvailable === false && homrAvailable === false
    ? "未检测到专业引擎，正在逐行做粗略估算"
    : audiverisAvailable !== false
      ? "正在逐系统识别（每个系统单独送引擎，声部/小节才对得上）；若 Audiveris 不可用则逐行谱表识别"
      : "正在逐行谱表识别（每行单独送引擎，避免多声部被压平）";
  await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 30)));

  try {
    const outcome = await collectPageScore({
      superseded,
      onProgress: ({ done, total, label }) => setRecognizeProgress(done, total, label),
      pickStaff: (staves) => {
        updateStaffOptions(staves.length);
        const wanted = Number(els.staffSelect.value);
        return Number.isInteger(wanted) && wanted >= 0 && wanted < staves.length ? wanted : "all";
      },
    });
    if (!outcome || superseded()) return;
    const { scoreInfo, staves, diagnostics } = outcome;

    if (diagnostics.wholePage) {
      commitScore(scoreInfo, staves, "engine");
      // 详情/警告要和整本识别一样显示出来（例如「这份 PDF 是图片型文档，只有 155 DPI」）。
      els.scoreInfo.hidden = false;
      els.scoreDetails.textContent = describeScoreDetails(scoreInfo);
      els.scoreWarnings.textContent = (scoreInfo.warnings || []).join(" ");
      els.scoreWarnings.hidden = !(scoreInfo.warnings || []).length;
      const systemCount = diagnostics.systemCount || 1;
      els.scoreHint.textContent = diagnostics.systemMode
        ? `逐系统识别完成：${systemCount} 个系统 · ${scoreInfo.notes.length} 个音符 · ${scoreInfo.partNames.length} 个声部 · ${scoreInfo.measureCount} 小节 · ${scoreInfo.timeSummary}`
        : `Audiveris 整页识别完成：${scoreInfo.notes.length} 个音符 · ${scoreInfo.partNames.length} 个声部 · ${scoreInfo.measureCount} 小节`;
      const warning = scoreInfo.warnings[0] ? ` ${scoreInfo.warnings[0]}` : "";
      showToast(`Audiveris 识别到 ${scoreInfo.notes.length} 个音符（${scoreInfo.partNames.length} 个声部），请逐音校对。${warning}`);
      return;
    }

    commitScore(scoreInfo, staves, diagnostics.source);
    const extra = [
      diagnostics.emptyCount ? `${diagnostics.emptyCount} 行整行休止` : "",
      diagnostics.failedCount ? `${diagnostics.failedCount} 行识别失败` : "",
    ].filter(Boolean).join(" · ");
    els.scoreHint.textContent = `逐行识别完成：${diagnostics.targets.length} 行谱表 · ${scoreInfo.notes.length} 个音符 · ${diagnostics.systemCount} 个系统${extra ? " · " + extra : ""}`;
    if (diagnostics.wholePageError) {
      // 把整页识别失败的原因如实告诉用户（例如这一页是简谱、数字谱，任何引擎都不支持）。
      els.scoreHint.textContent += ` · 整页识别未成功：${diagnostics.wholePageError}`;
    }
    const sourceLabel = diagnostics.source === "engine"
      ? "本机专业引擎"
      : diagnostics.source === "estimate" ? "粗略估算" : "专业引擎 + 部分估算";
    const warning = scoreInfo.warnings[0] ? ` ${scoreInfo.warnings[0]}` : "";
    showToast(`${sourceLabel}识别到 ${scoreInfo.notes.length} 个音符（${diagnostics.targets.length} 行谱表），请逐音校对。${warning}`);
  } catch (error) {
    if (superseded()) return;
    console.error(error);
    // 识别失败时清掉上一次的结果，避免旧音符继续被当作"本次识别结果"试听和导出。
    state.notes = [];
    state.scoreInfo = null;
    state.recognitionSource = null;
    state.staffBoxes = null;
    state.scorePage = null;
    state.recognized = false;
    renderNotes();
    updatePartControls(true);
    clearOverlay();
    updateRecognitionBanner();
    // 把真实原因告诉用户（例如"这页是简谱"、"没找到五线谱"），而不是一句笼统的失败。
    const message = error && error.message ? error.message : "识别时遇到问题，请换一张更清晰的图片再试。";
    showToast(message);
    els.scoreHint.textContent = "识别失败，已清空上一次的结果 · " + message;
  } finally {
    state.isRecognizing = false;
    els.processingOverlay.hidden = true;
    els.cancelRecognize.hidden = true;
    setRecognizeProgress(0, 0, "");
    els.recognizeProgress.hidden = true;
    els.recognizeAllButton.disabled = false;
    // 文件已经换掉时不要再去改主界面状态，交给新的加载流程处理。
    if (fileToken === state.loadToken) {
      els.recognizeButton.disabled = !state.file;
      els.recognizeLabel.textContent = idleRecognizeLabel();
      els.clefSelect.disabled = false;
      els.staffSelect.disabled = false;
    }
  }
}

/**
 * 整本批量识别（P0-1）：渲染第 N 页 → 识别 → 渲染第 N+1 → …… 全程进度条 + 可取消，
 * 最后用 mergePageScores 把各页结果跨页拼成一份小节序号连续、各声部起拍单调递增的多声部乐谱。
 * 单页失败不会中断整批：失败的页会被标记出来，成功的页照常合并。
 */
async function recognizeAllPages() {
  if (!state.file || !state.pdf || !els.scoreCanvas.width) return;
  if (state.isRecognizing) return;
  state.isRecognizing = true;
  state.cancelRecognize = false;
  const token = ++state.recognizeToken;
  const fileToken = state.loadToken;
  const superseded = () => token !== state.recognizeToken || fileToken !== state.loadToken || state.cancelRecognize;
  stopPlayback();
  state.selection = null;
  els.processingOverlay.hidden = false;
  els.recognizeButton.disabled = true;
  els.recognizeAllButton.disabled = true;
  els.recognizeAllLabel.textContent = "正在识别…";
  els.clefSelect.disabled = true;
  els.staffSelect.disabled = true;
  els.cancelRecognize.hidden = false;
  const totalPages = state.pageCount;
  const entries = [];
  // 速度 OCR 的输入：每页的 OMR 高清图（识别时渲染的同一份，复用不重渲染）
  const tempoSources = [];
  // 整本快路径里，速度查询在识别期间并行启动（见 startTempoLookup），结果暂存在这里
  let tempoPrefetch = null;
  // 图片型 PDF 且谱面已读出速度时为 true：跳过几何数字 OCR（见下方 batchHandled 分支）。
  let skipTempoOcr = false;
  try {
    // ---- 主路径：逐系统识别（准确率优先）----
    // 逐页把每个「系统」单独裁出来识别：同一行里的各声部天然对齐、钢琴不会被拆成两个声部；
    // 再用 PDF 文字层里的印刷小节号/拍号/声部标签把系统接回整曲。
    // 实测《敕勒歌》10 页 19 个系统：5 个声部 / 69 小节 / ♩=68 全部对齐；
    // 老的整页识别是 8 个声部（钢琴拆开）、速度 84、大量音符错位。
    let batchHandled = false;
    const noStaffPages = new Set();
    let skippedNoStaff = [];
    let systemStats = null;
    if (audiverisAvailable !== false && totalPages > 1 && totalPages <= 32) {
      const bookResult = await recognizeBookBySystems({
        totalPages,
        superseded,
        onProgress: ({ done, total, label }) => setRecognizeProgress(done, Math.max(total, 1), label || `已完成 ${done} / ${total}`),
      });
      if (superseded()) return;
      if (bookResult && bookResult.entries && bookResult.entries.some(Boolean)) {
        for (const entry of bookResult.entries) entries.push(entry);
        skippedNoStaff = bookResult.skippedNoStaff || [];
        for (const number of skippedNoStaff) noStaffPages.add(number);
        systemStats = bookResult.stats || null;
        // 速度 OCR 材料：有文字层的 PDF 直接读文字层（≈1 秒）；图片型 PDF 才渲染高倍图跑 OCR。
        // 图片型 PDF 例外：Audiveris 自己就能读出谱面 metronome（实测《绒花》读到 ♩=60 与
        // ♩=72-84），而几何数字 OCR 在密集钢琴谱上容易把符杠当等号（把 65 读成 286、
        // 72 读成 286），所以谱面已读出速度时不再跑 OCR，避免拿错的覆盖对的。
        const xmlTempoAvailable = entries.some((entry) => entry && entry.scoreInfo && (entry.scoreInfo.tempoMarks || []).length);
        const staffPages = entries
          .map((entry, index) => ({ number: index + 1 }))
          .filter((item) => !noStaffPages.has(item.number));
        if (!(state.imageOnlyPdf && xmlTempoAvailable)) {
          tempoPrefetch = startTempoLookup(staffPages, fileToken, superseded);
        } else {
          skipTempoOcr = true;
        }
        batchHandled = true;
      }
    }
    if (!batchHandled) {
      if (!skippedNoStaff.length && noStaffPages.size) {
        skippedNoStaff = [...noStaffPages].sort((a, b) => a - b);
      }
      for (let number = 1; number <= totalPages; number++) {
        if (superseded()) return;
        if (noStaffPages.has(number)) {
          // 这一页已经确认没有五线谱（多半是简谱页）：逐页流程也不必再白跑一次。
          entries.push(null);
          continue;
        }
        setRecognizeProgress(number - 1, totalPages, `正在识别第 ${number} / ${totalPages} 页…`);
        await renderPdfPage(number, fileToken);
        if (superseded()) return;
        // 逐页路径也要给速度 OCR 准备图（同款 OMR 图，供 /api/omr/tempo 使用）
        try {
          const tempoBlob = await tempoPageBlob(number, fileToken);
          if (tempoBlob) tempoSources.push({ number, blob: tempoBlob });
        } catch (error) {
          console.info("第 " + number + " 页速度 OCR 取图失败：", error);
        }
        try {
          const outcome = await collectPageScore({
            pickStaff: () => "all",
            superseded,
            onProgress: ({ done, total, label }) => {
              // 页内的逐行进度换算成整本进度：已完成页数 + 本页内百分比。
              const fraction = total > 0 ? done / total : (label ? 0 : 1);
              setRecognizeProgress(number - 1 + fraction, totalPages,
                label ? `第 ${number} / ${totalPages} 页 · ${label}` : `正在识别第 ${number} / ${totalPages} 页…`);
            },
          });
          if (superseded()) return;
          if (!outcome) return;
          entries.push(outcome);
        } catch (error) {
          if (superseded()) return;
          // 单页失败不中断整批：记下来，继续识别后面的页，最后如实告知哪几页失败。
          console.info(`第 ${number} 页识别失败：`, error);
          entries.push(null);
        }
      }
    }
    if (superseded()) return;
    // —— 速度 OCR：Audiveris 的速度记号实测漏读/误读严重（Hall 曲 5 处只给 1 处、还读成 66），
    //    而谱面速度快慢数字本身用几何 OCR 能全部读对。这里在合并前补一次；
    //    整本快路径的速度查询已在识别期间并行跑（tempoPrefetch），这里只是收结果。
    //    图片型 PDF 且引擎已读出 metronome 时跳过（几何 OCR 在密集钢琴谱上会误读，见 skipTempoOcr）。
    const tempoOcrApplied = skipTempoOcr
      ? []
      : await applyTempoOcr(tempoSources, entries, totalPages, superseded, tempoPrefetch);
    if (superseded()) return;
    const merged = mergePageScores(entries.map((entry) => (entry ? entry.scoreInfo : null)), new Set(skippedNoStaff));
    if (tempoOcrApplied.length) {
      // OCR 结果按拍位合并进 merged（OCR 优先，因为 Audiveris 的读数是错的）
      merged.tempoMarks = mergeTempoMarks(merged.tempoMarks, tempoOcrApplied);
      const start = detectStartTempo(merged.tempoMarks);
      if (start) {
        merged.tempo = start.bpm;
        merged.tempoDetected = true;
        merged.tempoSource = start.source;
      }
    }
    if (!merged.notes.length) {
      throw new Error("整本都没有识别出音符。请检查 PDF 是否清晰，或改用单页识别逐页处理。");
    }
    merged.title = state.file.name.replace(/\.[^.]+$/, "");
    if (skippedNoStaff.length) {
      // 不许静默丢页：明确告诉用户哪几页没参与合并、以及该用什么功能处理它们。
      merged.warnings = [...(merged.warnings || []),
        `第 ${skippedNoStaff.join("、")} 页没有检测到五线谱（多为简谱页），已跳过；简谱页请用「按简谱识别全部 N 页」处理。`];
    }
    const recognized = entries.filter(Boolean);
    const estimatedPages = recognized.filter((entry) => entry.diagnostics.estimatedCount > 0).length;
    const source = estimatedPages === 0 ? "engine" : (estimatedPages === recognized.length ? "estimate" : "mixed");
    commitScore(merged, null, source, { title: merged.title, page: null });
    // 回到第 1 页预览：直接调 renderPdfPage（它只重画谱面，不会碰识别结果）。
    await renderPdfPage(1, fileToken);
    if (superseded()) return;
    // 失败页与「跳过页」分开说：简谱页不是识别失败，而是这份功能本来就不处理它。
    const failed = merged.failedPages || [];
    const mergedPages = totalPages - skippedNoStaff.length;
    const skippedText = skippedNoStaff.length
      ? ` · 第 ${skippedNoStaff.join("、")} 页没有五线谱（简谱）已跳过，请用「按简谱识别全部 N 页」`
      : "";
    els.scoreInfo.hidden = false;
    els.scoreDetails.textContent = describeScoreDetails(merged,
      systemStats && systemStats.systemCount ? ` · 逐系统识别 ${systemStats.systemCount} 个系统` : "");
    els.scoreWarnings.textContent = (merged.warnings || []).join(" ");
    els.scoreWarnings.hidden = !(merged.warnings || []).length;
    els.scoreHint.textContent = `整本识别完成：合并 ${mergedPages} 页 · ${merged.notes.length} 个音符 · ${merged.partNames.length} 个声部 · ${merged.measureCount} 个小节 · ${merged.timeSummary}${failed.length ? ` · 第 ${failed.join("、")} 页识别失败` : ""}${skippedText}`;
    showToast(`已合并 ${mergedPages} 页共 ${merged.notes.length} 个音符（${merged.partNames.length} 个声部、${merged.measureCount} 小节），请逐音校对。${failed.length ? `（第 ${failed.join("、")} 页失败）` : ""}${skippedNoStaff.length ? `（第 ${skippedNoStaff.join("、")} 页无五线谱，已跳过）` : ""}`);
  } catch (error) {
    if (superseded()) return;
    console.error(error);
    state.notes = [];
    state.scoreInfo = null;
    state.recognitionSource = null;
    state.staffBoxes = null;
    state.scorePage = null;
    state.recognized = false;
    renderNotes();
    updatePartControls(true);
    clearOverlay();
    updateRecognitionBanner();
    const message = error && error.message ? error.message : "整本识别时遇到问题，请改用单页识别逐页处理。";
    showToast(message);
    els.scoreHint.textContent = "整本识别失败 · " + message;
  } finally {
    state.isRecognizing = false;
    els.processingOverlay.hidden = true;
    els.cancelRecognize.hidden = true;
    setRecognizeProgress(0, 0, "");
    els.recognizeProgress.hidden = true;
    if (fileToken === state.loadToken) {
      els.recognizeButton.disabled = !state.file;
      els.recognizeLabel.textContent = idleRecognizeLabel();
      els.recognizeAllButton.disabled = false;
      els.recognizeAllLabel.textContent = `识别全部 ${totalPages} 页`;
      els.clefSelect.disabled = false;
      els.staffSelect.disabled = false;
    }
  }
}
/**
 * 整本简谱识别：逐页走本机简谱模块（`/api/jianpu/recognize`），再用 mergePageScores 跨页
 * 拼成一份小节序号连续、各声部起拍单调递增的乐谱。
 *
 * 为什么必须单独有这条线：简谱是**逐页**识别的，单页「按简谱识别这一页」每次都会用
 * commitScore **整份替换** state.notes —— 所以多页简谱若不整本识别，就永远只能演奏最后一页。
 */
async function recognizeAllJianpuPages() {
  if (!state.file || !state.pdf || !els.scoreCanvas.width) return;
  if (state.isRecognizing) return;
  if (jianpuAvailable === false) {
    showToast("未检测到简谱识别所需的解释器：请先安装 homr（会一并装好 opencv），或用 JIANPU_PYTHON 指定解释器。");
    return;
  }
  const beats = Number(els.jianpuBeats.value) || 4;
  const doMidi = Number(els.jianpuKey.value) || 65;
  state.isRecognizing = true;
  state.cancelRecognize = false;
  const token = ++state.recognizeToken;
  const fileToken = state.loadToken;
  const superseded = () => token !== state.recognizeToken || fileToken !== state.loadToken || state.cancelRecognize;
  stopPlayback();
  state.selection = null;
  els.processingOverlay.hidden = false;
  els.recognizeButton.disabled = true;
  els.jianpuButton.disabled = true;
  els.jianpuAllButton.disabled = true;
  els.recognizeAllButton.disabled = true;
  els.cancelRecognize.hidden = false;
  els.jianpuAllLabel.textContent = "正在整本识别…";
  const totalPages = state.pageCount;
  const pages = new Array(totalPages).fill(null);   // 下标 = 页码-1，页识别失败就留 null
  try {
    // 快速路径：先把每一页渲染成图片，再**一次**送给简谱引擎。
    // 简谱每页识别本身只要约 0.09 秒，真正的开销是每页启动一次 Python（约 0.4 秒），
    // 所以整本一起送能快 4 倍以上。批量失败（接口不可用等）再退回逐页流程。
    let batchHandled = false;
    if (totalPages > 1 && totalPages <= 32 && jianpuAvailable !== false) {
      const blobs = [];
      for (let number = 1; number <= totalPages; number++) {
        if (superseded()) return;
        setRecognizeProgress(number - 1, totalPages, `正在准备第 ${number} / ${totalPages} 页…`);
        els.scoreHint.textContent = `正在准备第 ${number} / ${totalPages} 页（渲染页面）`;
        await renderPdfPage(number, fileToken);
        if (superseded()) return;
        const blob = await canvasToBlob();
        blobs.push(blob || null);
      }
      if (blobs.every(Boolean)) {
        const batchResults = await recognizeJianpuPagesInBatch(blobs, doMidi, beats, {
          superseded,
          onProgress: ({ done, total, label }) => {
            setRecognizeProgress(done, total, label);
            els.scoreHint.textContent = `正在整本按简谱识别：${label}`;
          },
        });
        batchHandled = batchResults.length === totalPages;
        if (batchHandled) batchResults.forEach((result, index) => { pages[index] = result ? result.scoreInfo : null; });
      }
    }
    if (!batchHandled) {
      for (let number = 1; number <= totalPages; number++) {
        if (superseded()) return;
        setRecognizeProgress(number - 1, totalPages, `正在按简谱识别第 ${number} / ${totalPages} 页…`);
        els.scoreHint.textContent = `正在按简谱识别第 ${number} / ${totalPages} 页（数字模板匹配 + 版面解析）`;
        await renderPdfPage(number, fileToken);
        if (superseded()) return;
        try {
          const blob = await canvasToBlob();
          if (!blob) throw new Error("当前页面无法导出为图片。");
          const scoreInfo = await requestJianpuScore(blob, doMidi, beats);
          if (scoreInfo.notes.length) pages[number - 1] = scoreInfo;
          else console.info(`第 ${number} 页没有读出简谱音符，跳过。`);
        } catch (error) {
          // 单页失败不中断整批：记下来，最后如实告知哪几页没读出来（mergePageScores 会汇总）。
          console.info(`第 ${number} 页简谱识别失败：`, error);
        }
      }
    }
    if (superseded()) return;
    const recognized = pages.filter(Boolean);
    if (!recognized.length) throw new Error("整本都没有读出简谱音符（这些页面可能不是简谱）。");
    const merged = recognized.length === 1 ? recognized[0] : mergePageScores(pages);
    // 自检结果也要合并：每页报的是「本页第 N 小节」，整本要把小节号按前面各页的小节数累加，
    // 否则用户会按错误的第 N 小节去谱面上找。
    merged.selfCheck = recognized.length === 1 ? merged.selfCheck : mergeSelfChecks(pages);
    merged.title = state.file.name.replace(/\.[^.]+$/, "");
    commitScore(merged, null, "jianpu", { title: merged.title, page: null });
    // 回到第 1 页预览：直接调 renderPdfPage（它只重画谱面，不会碰识别结果）。
    await renderPdfPage(1, fileToken);
    if (superseded()) return;
    const failed = merged.failedPages || [];
    els.scoreInfo.hidden = false;
    els.scoreDetails.textContent = `${merged.notes.length} 个音符 · ${merged.partNames.length} 个声部 · ${merged.measureCount} 小节 · ${merged.timeSummary} · ${merged.keySummary}${selfCheckSummary(merged)}`;
    els.scoreWarnings.textContent = merged.warnings.join(" ");
    els.scoreWarnings.hidden = merged.warnings.length === 0;
    els.scoreHint.textContent = `整本简谱识别完成：${totalPages} 页 · ${merged.notes.length} 个音符 · ${merged.measureCount} 小节${failed.length ? ` · 第 ${failed.join("、")} 页没读出来` : ""}`;
    showToast(`已把 ${totalPages} 页简谱拼成一份乐谱（${merged.notes.length} 个音符），现在可以整曲播放。${failed.length ? `（第 ${failed.join("、")} 页没读出来）` : ""}`);
  } catch (error) {
    if (superseded()) return;
    console.error(error);
    state.notes = [];
    state.scoreInfo = null;
    state.recognitionSource = null;
    state.staffBoxes = null;
    state.scorePage = null;
    state.recognized = false;
    renderNotes();
    updatePartControls(true);
    clearOverlay();
    updateRecognitionBanner();
    const message = error && error.message ? error.message : "整本简谱识别时遇到问题，请改用单页识别逐页处理。";
    showToast(message);
    els.scoreHint.textContent = "整本简谱识别失败 · " + message;
  } finally {
    state.isRecognizing = false;
    els.processingOverlay.hidden = true;
    els.cancelRecognize.hidden = true;
    setRecognizeProgress(0, 0, "");
    els.recognizeProgress.hidden = true;
    if (fileToken === state.loadToken) {
      updateBatchButtons();
      els.recognizeButton.disabled = !state.file;
      els.jianpuButton.disabled = false;
    }
  }
}
function updateStaffOptions(count) {
  const previous = els.staffSelect.value;
  els.staffSelect.replaceChildren();
  const allOption = document.createElement("option");
  allOption.value = "-1";
  allOption.textContent = count > 1 ? `全部谱表（${count} 行）` : "当前谱表";
  els.staffSelect.append(allOption);
  for (let index = 0; index < count; index++) {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = `只识别第 ${index + 1} 行谱表（从上往下）`;
    els.staffSelect.append(option);
  }
  els.staffSelect.value = Array.from(els.staffSelect.options).some((option) => option.value === previous) ? previous : "-1";
  els.staffSelectField.hidden = count < 2;
}
function variableLength(value) {
  let remaining = Math.max(0, Math.floor(value));
  const bytes = [remaining & 0x7f];
  remaining = Math.floor(remaining / 128);
  while (remaining > 0) {
    bytes.unshift((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  return bytes;
}
function buildMidiFile(notes = getPlaybackNotes(), offset = 0) {
  const ticksPerBeat = 480;
  const tempo = clampTempo(Number(els.tempoInput.value) || 84);
  // 分段速度：谱面有中途变速时（如 ♩=66 → ♩=138），MIDI 里也写成一串速度事件，
  // 这样在别的软件里打开、或导出音频时速度也是对的，而不是整曲一个固定值。
  const tempoEvents = midiTempoEvents((state.scoreInfo && state.scoreInfo.tempoMarks) || [], {
    detectedBpm: state.scoreInfo ? state.scoreInfo.tempo : null,
    userBpm: tempo,
    ticksPerBeat,
  });
  const events = tempoEvents.map((event) => ({
    tick: event.tick, priority: 0,
    bytes: [0xff, 0x51, 0x03, (event.microsPerBeat >> 16) & 0xff, (event.microsPerBeat >> 8) & 0xff, event.microsPerBeat & 0xff],
  }));
  // 同音高、同通道的音不能重叠：MIDI 里 note-off 是按 (通道, 音高) 关的，
  // 前一个音的 off 会把后一个还在响的同音高音一起关掉（听感上「后面那个音提前断了」）。
  // 所以先把每个音高的时间段整理成互不重叠：与前一音重叠的，从前一音结束处开始。
  const byPitch = new Map();
  for (const note of notes) {
    if (!Number.isFinite(note.midi)) continue;
    const midi = Math.min(127, Math.max(0, Math.round(note.midi)));
    const startTick = Math.max(0, Math.round(((note.startBeat || 0) - offset) * ticksPerBeat));
    const endTick = startTick + Math.max(1, Math.round(soundingBeats(note) * ticksPerBeat));
    if (!byPitch.has(midi)) byPitch.set(midi, []);
    byPitch.get(midi).push({ start: startTick, end: endTick });
  }
  for (const [midi, spans] of byPitch) {
    spans.sort((a, b) => a.start - b.start || a.end - b.end);
    let previousEnd = -1;
    for (const span of spans) {
      if (span.start < previousEnd) span.start = previousEnd;      // 截断重叠部分
      if (span.end <= span.start) span.end = span.start + 1;       // 保底至少 1 tick
      previousEnd = Math.max(previousEnd, span.end);
    }
    for (const span of spans) {
      events.push({ tick: span.start, priority: 2, bytes: [0x90, midi, 88] });
      events.push({ tick: span.end, priority: 1, bytes: [0x80, midi, 0] });
    }
  }
  events.sort((a, b) => a.tick - b.tick || a.priority - b.priority);
  const track = [];
  let previousTick = 0;
  for (const event of events) {
    track.push(...variableLength(event.tick - previousTick), ...event.bytes);
    previousTick = event.tick;
  }
  track.push(0x00, 0xff, 0x2f, 0x00);
  const header = [0x4d, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x01, 0x01, 0xe0];
  const trackHeader = [0x4d, 0x54, 0x72, 0x6b, (track.length >>> 24) & 0xff, (track.length >>> 16) & 0xff, (track.length >>> 8) & 0xff, track.length & 0xff];
  return new Blob([new Uint8Array([...header, ...trackHeader, ...track])], { type: "audio/midi" });
}

// ===== 导出 MP3 / WAV 音频 =====
/** 采样率与码率：44.1 kHz / 128 kbps 立体声，兼容性最好。 */
const AUDIO_EXPORT_RATE = 44100;
const AUDIO_EXPORT_KBPS = 128;

/**
 * 导出采样率选项（越低越快）。
 *
 * 为什么降采样率能大幅提速：导出成本 ≈ 帧数 × (混音声部数 + 卷积混响的脉冲长度)，
 * 而卷积混响的成本是「帧数 × 脉冲帧数」——采样率减半，混响成本直接降到 1/4。
 * 音源本身是 24 kHz 解码的，导出用 24 kHz 时大多数音还能 1:1 播放（不用重采样）。
 * 听感：44.1k 最保真（20 kHz 带宽）；32k 约 15 kHz 带宽、人声/乐器几乎听不出；
 *       24k 约 11 kHz 带宽，会明显偏闷（只推荐听音高校对时用）。
 */
const EXPORT_RATES = { standard: 44100, fast: 32000, turbo: 24000 };
const EXPORT_RATE_LABELS = {
  auto: "自动", standard: "标准 44.1kHz", fast: "快速 32kHz", turbo: "极速 24kHz",
};

/** 用户在界面上选的导出音质（auto/standard/fast/turbo）。 */
function exportRateMode() {
  const saved = loadSettings().exportRate;
  return EXPORT_RATES[saved] || saved === "auto" ? (saved || "auto") : "auto";
}

/**
 * 这次导出用多少采样率。
 *
 * 自动模式：普通乐谱 44.1kHz（音质最好）；长曲（≥4 分钟）或声部多（≥12 个）自动用 32kHz。
 * 实测 32kHz 比 44.1kHz 快 1.5–2 倍，听感几乎没差别；用户想更快可以手动选「极速 24kHz」。
 */
function exportRateForPlan(plan) {
  const mode = exportRateMode();
  if (mode === "standard") return EXPORT_RATES.standard;
  if (mode === "fast") return EXPORT_RATES.fast;
  if (mode === "turbo") return EXPORT_RATES.turbo;
  const seconds = Math.max(1, Number(plan.totalSeconds) || 1);
  const parts = plan.partKeys ? plan.partKeys.length : 1;
  const notesPerSecond = (plan.notes ? plan.notes.length : 0) / seconds;
  const longOrMany = seconds >= 240 || parts >= 12;
  if (!longOrMany) return EXPORT_RATES.standard;
  // 实测：声部很多、音符很密的极端导出，32kHz 反而比 44.1kHz 慢（24k 音源升到 32k 的
  // 重采样成本盖过了帧数减少的收益），而 24kHz 时音源基本 1:1 播放、反而最快。
  // 所以「超密超大」导出自动用 24kHz（实测 80 声部 × 30 分钟：24k 275 秒 vs 44.1k 317 秒），
  // 其余长曲/多声部用 32kHz（音质损失小、普遍快 1.5–3 倍）。
  if (notesPerSecond >= 90 && parts >= 24) return EXPORT_RATES.turbo;
  return EXPORT_RATES.fast;
}
// 一次导出最多同时加载几种真实音源。大内存（≥16GB）机器上直接放开到 96 种——
// 用户实测的极端场景是 74 个声部各一种乐器，大内存下让全部声部保持真实音色
//（实测真实采样音色比合成兜底更快：74 音色全真实导出反而比降级成合成更快）。
// 超出上限的音色在渲染时自动退回同类合成音色（不会没声），优先保留音符最多的。
const EXPORT_MAX_TIMBRES = BIG_MEMORY ? 96 : 16;

/**
 * 导出渲染的分块策略。
 *
 * 为什么分块并行：实测 89.6 秒的谱，整块渲染要 12.7 秒——其中 88% 花在主链
 * （混响卷积器）。切成 4 块并行渲染只要 1.2 秒，原因是：
 *   1) 多核真正并行：每块各用一个 OfflineAudioContext，浏览器在不同线程上算；
 *   2) Chrome 对「超长离线渲染」有一次性额外开销（实测同一段音频第一次 12.6 秒、
 *      之后 4.2 秒），块变小后这部分几乎消失。
 *
 * 保真的四条约束（缺一条拼出来就是坏的）：
 *   · 所有块共用同一份混响脉冲（见 sharedImpulse），否则边界处音色会跳；
 *   · 每个音的人性化参数在 plan 里预先算好（audio-export.js），不依赖调度顺序；
 *   · 每块向前多看「最长音时长 + 混响长度」，避免长音被块边界截断；
 *   · 每块前后多渲一段 overlap，用来让混响尾音和压限器进入稳定状态。
 */
const EXPORT_RENDER = {
  minSecondsPerChunk: 15,   // 每块至少这么长；太碎反而更慢（每块都有固定开销）
  // 长曲的目标块长。为什么不是块越大越好：几十个声部同时发声时，块越长单位时间渲染越慢
  // （实测同一段 288 秒音频：24 秒的块渲染 18.7 秒，48 秒的块要 44.8 秒），
  // 而一次能并行渲染的块数受 CPU 核数限制 → 长曲切成很多短块、分「波」并行。
  // 21 分钟 / 40 声部实测：12 块（每块 105 秒）264 秒 → 按 20 秒切块后约 1/3 的时间。
  targetChunkSeconds: 20,
  maxChunks: 96,            // 块数上限（21 分钟按 20 秒切 = 63 块）
  maxParallel: 16,          // 一波最多同时渲染几块（实际按 CPU 核数-1 收敛；超过核数只会互相抢）
  overlapSeconds: 2.4,      // 前后多渲：混响 1.9 秒 + 压限器 release 0.24 秒，留余量
  // 往前看超过这么远就不值得分块了（长音太多）：12 秒能覆盖钹 8.5 / 碰铃 6.3 秒这类
  // 常见打击乐长尾；小锣 19.5、大锣 27.3 秒则退回整块渲染（宁慢勿错）。
  maxLookback: 12,
};

/**
 * 一个音「实际会响多久」（秒）。
 *
 * 为什么不能只看时值：碰铃/木鱼/钹/锣这类 oneShot 音色是整段采样自然衰减，
 * playSampledTone 里**不**按时值调用 stop（一个 0.08 秒的锣音符实际会响 19–27 秒）。
 * 分块渲染时如果只按「时值 + 混响」算 lookback，块边界附近的锣声尾音会整段丢失
 * （实测分块 vs 整块 RMS 差 -9.8 dB，等于完全不同的音频）。
 */
function audibleSecondsForNote(note) {
  let seconds = note.durationSeconds;
  if (isSampledTimbre(note.timbre)) {
    const bank = state.sampleBanks.get(note.timbre);
    if (bank && bank.oneShot) {
      for (const layer of bank.layers || []) {
        for (const sample of layer.samples || []) {
          const clip = sample.buffer ? sample.buffer.duration : 0;
          if (clip > seconds) seconds = clip;
        }
      }
    }
  }
  return seconds;
}

/** 一份计划里最长的「可听时长」（秒）。 */
function longestNoteSeconds(plan) {
  let longest = 0;
  for (const note of plan.notes) {
    const seconds = audibleSecondsForNote(note);
    if (seconds > longest) longest = seconds;
  }
  return longest;
}

/** 决定分几块；返回 1 表示整块渲染。 */
function decideExportChunks(plan) {
  const totalSeconds = Math.max(0.1, Number(plan.totalSeconds) || 0.1);
  const longest = longestNoteSeconds(plan);
  const lookback = longest + REVERB.seconds + 0.5;
  // 有超长音时，每块都要多渲很久，分块收益被吃掉，直接整块
  if (lookback > EXPORT_RENDER.maxLookback) return 1;
  // maxChunks=1 是测试用的「强制整块渲染」开关（分块/整块保真比对）
  if (EXPORT_RENDER.maxChunks <= 1) return 1;
  if (totalSeconds < EXPORT_RENDER.minSecondsPerChunk * 2) return 1;
  const target = Math.max(EXPORT_RENDER.minSecondsPerChunk, EXPORT_RENDER.targetChunkSeconds);
  const needed = Math.ceil(totalSeconds / target);
  return Math.max(2, Math.min(EXPORT_RENDER.maxChunks, needed));
}

/** 保存渲染期间会被改写的全局音频状态。 */
function snapshotAudioState() {
  return {
    audio: state.audio,
    master: state.master,
    reverbBuffer: state.reverbBuffer,
    vibrato: state.vibrato,
    noiseBuffer: state.noiseBuffer,
    waves: new Map(state.waves),
    partBuses: new Map(state.partBuses),
    partPanners: new Map(state.partPanners),
    sources: new Set(state.sources),
  };
}

/** 恢复全局音频状态（渲染结束后必须原样还原，否则试听会串）。 */
function restoreAudioState(saved) {
  state.audio = saved.audio;
  state.master = saved.master;
  state.reverbBuffer = saved.reverbBuffer;
  state.vibrato = saved.vibrato;
  state.noiseBuffer = saved.noiseBuffer;
  state.waves = saved.waves;
  state.partBuses = saved.partBuses;
  state.partPanners = saved.partPanners;
  state.sources = saved.sources;
}

/**
 * 把主线程让出去一小段（让浏览器有机会处理点击/绘制/进度条）。
 *
 * 用 MessageChannel 而不是 setTimeout(0)：不受「后台标签页定时器 1 秒节流」影响，
 * 一个来回通常几十微秒，几十次让出也感觉不到。
 */
const yieldChannel = typeof MessageChannel === "function" ? new MessageChannel() : null;
function yieldToMain() {
  if (!yieldChannel) return new Promise((resolve) => setTimeout(resolve, 0));
  return new Promise((resolve) => {
    yieldChannel.port1.onmessage = () => resolve();
    yieldChannel.port2.postMessage(0);
  });
}

/** 把全局音频状态切到某个离线上下文（每次分块建图都要重来一遍）。 */
function prepareWindowAudioState(offline, options) {
  state.audio = offline;
  state.master = null;
  // 直接塞入共用脉冲：masterChain 建链时会用它，保证每块混响完全一致
  state.reverbBuffer = options.sharedImpulse || null;
  state.vibrato = null;
  state.noiseBuffer = null;
  state.waves = new Map();
  state.partBuses = new Map();
  state.partPanners = new Map();
  state.sources = new Set();
}

/**
 * 在某个离线上下文里，把计划中「落在 [windowFrom, windowTo) 且会响到这段」的音符接上。
 *
 * @param {OfflineAudioContext} offline
 * @param {object} plan buildAudioPlan 的结果
 * @param {number} windowFrom 窗口起点（秒，计划时间轴）
 * @param {number} windowTo 窗口终点（秒）
 * @param {{sharedImpulse: AudioBuffer, shiftSeconds: number}} options
 *        sharedImpulse：所有块共用的混响脉冲；shiftSeconds：窗口起点在上下文里的时间偏移
 */
function schedulePlanWindow(offline, plan, windowFrom, windowTo, options) {
  prepareWindowAudioState(offline, options);
  const shift = Number(options.shiftSeconds) || 0;
  const tail = REVERB.seconds + 0.05;
  let scheduled = 0;
  for (const note of plan.notes) {
    const start = note.startSeconds;
    if (start >= windowTo) break;                       // 计划按时间升序，后面都不用排
    if (start + note.durationSeconds + tail <= windowFrom) continue;   // 含混响尾也早结束
    const at = start + shift + 0.02;
    if (at < 0) continue;                               // 理论上不会发生（见 lookback）
    const destination = partBus(note.partKey);
    humanOverride = note.human || null;
    try {
      playTone(note.midi, at, note.durationSeconds * 0.99, note.peak, destination, note.partKey, note.timbre || null);
    } finally {
      humanOverride = null;
    }
    scheduled += 1;
  }
  return scheduled;
}

/**
 * schedulePlanWindow 的「分片」版本：每拼 budgetMs 毫秒就让出主线程一次。
 *
 * 为什么需要：极端大谱（40 声部 × 21 分钟 / 7 万音符）导出时，12 块音频图加起来
 * 要同步建 3.7 秒，点一下按钮整页就冻住（用户的原话是「按钮点都点不动」）。
 * 分片之后一次最多冻几毫秒，进度条也能动起来。
 */
async function schedulePlanWindowSliced(offline, plan, windowFrom, windowTo, options, { budgetMs = 8 } = {}) {
  prepareWindowAudioState(offline, options);
  const shift = Number(options.shiftSeconds) || 0;
  const tail = REVERB.seconds + 0.05;
  let scheduled = 0;
  let sliceStart = performance.now();
  for (const note of plan.notes) {
    const start = note.startSeconds;
    if (start >= windowTo) break;                                       // 计划按时间升序
    if (start + note.durationSeconds + tail <= windowFrom) continue;    // 含混响尾也早结束
    const at = start + shift + 0.02;
    if (at < 0) continue;
    const destination = partBus(note.partKey);
    humanOverride = note.human || null;
    try {
      playTone(note.midi, at, note.durationSeconds * 0.99, note.peak, destination, note.partKey, note.timbre || null);
    } finally {
      humanOverride = null;
    }
    scheduled += 1;
    if (performance.now() - sliceStart >= budgetMs) {
      await yieldToMain();
      sliceStart = performance.now();
    }
  }
  return scheduled;
}

/**
 * 离线渲染整曲（或选中片段）为 AudioBuffer。
 *
 * 复用实时播放用的同一套发声函数（playTone / partBus / masterChain），
 * 所以导出听到的声音 = 试听到的声音（含分段变速、逐声部音色与音量、混响压限）。
 * 渲染分块并行，见 EXPORT_RENDER 的说明。
 */
async function renderPlanToBuffer(plan, { onProgress, rate = AUDIO_EXPORT_RATE } = {}) {
  const perfStart = performance.now();
  const renderStats = { chunkCount: 0, waves: 0, rate, prepMs: 0, buildMs: 0, renderMs: 0, mergeMs: 0, totalFrames: 0 };
  state.lastRenderStats = renderStats;
  const OfflineContext = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OfflineContext) throw new Error("当前浏览器不支持离线音频渲染。");
  const totalFrames = Math.max(1, Math.ceil(plan.totalSeconds * rate));
  const chunkCount = decideExportChunks(plan);
  const saved = snapshotAudioState();
  const previousSeed = state.exportReverbSeed;
  // 导出用固定种子生成混响脉冲：同一份谱每次导出结果一致，分块之间也完全一致。
  state.exportReverbSeed = 0x9e3779b9;
  try {
    // 共用混响脉冲：在一个 1 帧的上下文里生成即可（AudioBuffer 可跨上下文使用）
    const ruler = new OfflineContext(1, 1, rate);
    const sharedImpulse = makeReverbImpulse(ruler, REVERB.seconds, REVERB.decay, state.exportReverbSeed, false);
    const longest = longestNoteSeconds(plan);
    renderStats.chunkCount = chunkCount;
    renderStats.totalFrames = totalFrames;
    renderStats.prepMs = Math.round(performance.now() - perfStart);
    let phaseMark = performance.now();

    if (chunkCount <= 1) {
      const offline = new OfflineContext(2, totalFrames, rate);
      await schedulePlanWindowSliced(offline, plan, 0, plan.totalSeconds, { sharedImpulse, shiftSeconds: 0 });
      // 建图期间全局音频状态被临时改成离线上下文：开始渲染前先还给实时上下文。
      restoreAudioState(saved);
      renderStats.buildMs = Math.round(performance.now() - phaseMark);
      phaseMark = performance.now();
      if (onProgress) onProgress(0.35, "正在渲染音频…");
      const buffer = await offline.startRendering();
      renderStats.renderMs = Math.round(performance.now() - phaseMark);
      renderStats.totalMs = Math.round(performance.now() - perfStart);
      return buffer;
    }

    // 每块的帧范围按比例切，保证各块帧数之和精确等于 totalFrames
    const ranges = [];
    for (let index = 0; index < chunkCount; index += 1) {
      const fromFrame = Math.round((totalFrames * index) / chunkCount);
      const toFrame = Math.round((totalFrames * (index + 1)) / chunkCount);
      ranges.push({
        fromFrame,
        fromSeconds: fromFrame / rate,
        toSeconds: toFrame / rate,
        frames: toFrame - fromFrame,
      });
    }
    const lookback = longest + REVERB.seconds + 0.5;
    const overlap = EXPORT_RENDER.overlapSeconds;
    const cores = Math.max(1, Number(navigator.hardwareConcurrency) || 4);
    const waveSize = Math.max(1, Math.min(EXPORT_RENDER.maxParallel, cores - 1, chunkCount));
    // 实测：15 块 20 秒的音频同时渲染 13.9 秒，分两波反而要 21 秒——尽量一波并行完。
    renderStats.waves = Math.ceil(chunkCount / waveSize);

    // 输出缓冲一次分配好（21 分钟约 420 MB，就是最终音频本身）。
    // 分「波」渲染 + 每波渲完立刻拼进输出并释放：峰值内存 ≈ 输出 + 一波的块，
    // 而不是旧写法的「输出 + 全部块缓冲区」。
    const output = ruler.createBuffer(2, totalFrames, rate);
    const left = output.getChannelData(0);
    const right = output.getChannelData(1);
    let scheduledTotal = 0;
    let buildSpent = 0;
    let renderSpent = 0;

    for (let waveStart = 0; waveStart < ranges.length; waveStart += waveSize) {
      const wave = ranges.slice(waveStart, waveStart + waveSize);
      const waveIndex = Math.floor(waveStart / waveSize) + 1;
      // 1) 分片建这一波的音频图：每 8 毫秒让出主线程，点导出后界面不会冻住。
      const jobs = [];
      const buildT0 = performance.now();
      for (const range of wave) {
        const windowFrom = Math.max(0, range.fromSeconds - Math.max(lookback, overlap));
        const windowTo = Math.min(plan.totalSeconds, range.toSeconds + overlap);
        const windowFrames = Math.max(range.frames + 2, Math.ceil((windowTo - windowFrom) * rate) + 2);
        const offline = new OfflineContext(2, windowFrames, rate);
        const scheduled = await schedulePlanWindowSliced(offline, plan, windowFrom, windowTo, {
          sharedImpulse,
          shiftSeconds: -windowFrom,
        }, { budgetMs: 8 });
        scheduledTotal += scheduled;
        jobs.push({
          offline,
          takeStart: Math.max(0, Math.round((range.fromSeconds - windowFrom) * rate)),
          frames: range.frames,
          writeAt: range.fromFrame,
        });
        await yieldToMain();
      }
      restoreAudioState(saved);
      buildSpent += performance.now() - buildT0;
      if (onProgress) {
        onProgress(0.05 + 0.75 * (waveStart / ranges.length),
          `渲染第 ${waveIndex}/${renderStats.waves} 组（共 ${ranges.length} 段）…`);
      }
      // 2) 这一波并行渲染（每个 startRendering 在不同线程上跑）
      // 长曲一段就要渲染几十秒，进度条如果只在段完成时才动，用户会以为「点下去卡死」；
      // 这里每秒刷新一次「已用 N 秒」，让人看得见它还在干活。
      const renderT0 = performance.now();
      let finishedChunks = 0;
      const ticker = onProgress ? setInterval(() => {
        const elapsed = Math.round((performance.now() - renderT0) / 1000);
        onProgress(0.05 + 0.75 * ((waveStart + finishedChunks) / ranges.length),
          `${waveIndex}/${renderStats.waves} 组渲染中 · 已用 ${elapsed} 秒（每完成一段会更新）…`);
      }, 1000) : null;
      let buffers;
      try {
        buffers = await Promise.all(jobs.map((job) => job.offline.startRendering().then((buffer) => {
          job.offline = null;             // 结果一到手就释放离线上下文，压低峰值内存
          finishedChunks += 1;
          if (onProgress) {
            onProgress(0.05 + 0.75 * ((waveStart + finishedChunks) / ranges.length),
              `已渲染 ${waveStart + finishedChunks}/${ranges.length} 段音频…`);
          }
          return buffer;
        })));
      } finally {
        if (ticker) clearInterval(ticker);
      }
      renderSpent += performance.now() - renderT0;
      // 3) 立刻拼进输出缓冲，然后释放这一波
      for (let index = 0; index < jobs.length; index += 1) {
        const job = jobs[index];
        const buffer = buffers[index];
        const available = Math.max(0, Math.min(job.frames, buffer.length - job.takeStart));
        if (available > 0) {
          left.set(buffer.getChannelData(0).subarray(job.takeStart, job.takeStart + available), job.writeAt);
          right.set(buffer.getChannelData(1).subarray(job.takeStart, job.takeStart + available), job.writeAt);
        }
        buffers[index] = null;
      }
      if (onProgress) {
        onProgress(0.05 + 0.75 * ((waveStart + wave.length) / ranges.length),
          `已渲染 ${waveStart + wave.length}/${ranges.length} 段音频…`);
      }
      await yieldToMain();
    }
    renderStats.scheduled = scheduledTotal;
    renderStats.buildMs = Math.round(buildSpent);
    renderStats.renderMs = Math.round(renderSpent);
    renderStats.mergeMs = 0;           // 边渲边拼，没有单独的拼接阶段
    renderStats.totalMs = Math.round(performance.now() - perfStart);
    return output;
  } finally {
    restoreAudioState(saved);
    state.exportReverbSeed = previousSeed;
  }
}


/** 懒加载本地 MP3 编码器（vendor/lamejs，不联网）。 */
let lameLoading = null;
function loadLame() {
  if (window.lamejs || window.Mp3Encoder) return Promise.resolve(true);
  if (lameLoading) return lameLoading;
  lameLoading = new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = "vendor/lamejs/lame.min.js";
    script.onload = () => {
      // lamejs 单文件是「函数」形式，调用后才挂到全局
      if (typeof window.lamejs === "function" && !window.Mp3Encoder) {
        try { window.lamejs(); } catch (error) { console.info("lamejs 初始化失败", error); }
      }
      resolve(Boolean(window.lamejs && window.lamejs.Mp3Encoder));
    };
    script.onerror = () => resolve(false);
    document.head.append(script);
  });
  return lameLoading;
}

/** PCM（左右声道 Float32）→ MP3 Blob。 */
function encodeMp3(left, right, sampleRate = AUDIO_EXPORT_RATE, kbps = AUDIO_EXPORT_KBPS) {
  const Encoder = window.lamejs && window.lamejs.Mp3Encoder;
  if (!Encoder) throw new Error("MP3 编码器不可用");
  const encoder = new Encoder(2, sampleRate, kbps);
  const leftPcm = new Int16Array(left.length);
  const rightPcm = new Int16Array(right.length);
  for (let index = 0; index < left.length; index += 1) {
    leftPcm[index] = Math.max(-32768, Math.min(32767, Math.round(left[index] * 32767)));
    rightPcm[index] = Math.max(-32768, Math.min(32767, Math.round(right[index] * 32767)));
  }
  const chunks = [];
  const blockSize = 1152;
  for (let offset = 0; offset < leftPcm.length; offset += blockSize) {
    const leftChunk = leftPcm.subarray(offset, offset + blockSize);
    const rightChunk = rightPcm.subarray(offset, offset + blockSize);
    const encoded = encoder.encodeBuffer(leftChunk, rightChunk);
    if (encoded.length > 0) chunks.push(new Int8Array(encoded));
  }
  const tail = encoder.flush();
  if (tail.length > 0) chunks.push(new Int8Array(tail));
  return new Blob(chunks, { type: "audio/mpeg" });
}

/**
 * 把一段 AudioBuffer 里的声道「原地」归一化到目标峰值。
 *
 * 为什么不再复制两份新数组：一段 11 分钟的立体声音频是 2 × 121 MB，
 * 旧写法 normalizePeak 会再复制两份（峰值扫描后再 scale），内存一下子翻三倍，
 * 浏览器光 GC 就要卡很久。这里直接改原数组，只多算一遍峰值。
 *
 * @returns {{gain: number, left: Float32Array, right: Float32Array}}
 */
function normalizeBufferInPlace(buffer, target = 0.89) {
  const channels = [];
  for (let index = 0; index < buffer.numberOfChannels; index += 1) channels.push(buffer.getChannelData(index));
  let peak = 0;
  for (const channel of channels) {
    for (let index = 0; index < channel.length; index += 1) {
      const value = Math.abs(channel[index]);
      if (value > peak) peak = value;
    }
  }
  const gain = peak <= 1e-6 ? 1 : Math.min(8, target / peak);
  if (gain !== 1) {
    for (const channel of channels) {
      for (let index = 0; index < channel.length; index += 1) channel[index] *= gain;
    }
  }
  const left = channels[0] || new Float32Array(0);
  const right = channels[1] || left;
  return { gain, left, right };
}

/**
 * 用 Web Worker + WebAssembly 版 LAME 编码 MP3。
 *
 * 两个好处：
 *  · 速度：wasm 版 LAME 比纯 JS 的 lamejs 快约 3–5 倍（实测 120 秒音频 3.48 s → 1.06 s）；
 *  · 不卡界面：编码在 Worker 里跑，主线程能继续响应点击/滚动（旧写法编码 11 分钟音频要卡 30 多秒）。
 *
 * 输入是主线程的 Float32Array，用 transferable 直接转移（零拷贝、主线程立刻释放内存）。
 * 编码完成后 Worker 把 MP3 字节转移回来，这里拼成 Blob。
 *
 * @param {Float32Array} left
 * @param {Float32Array} right
 * @param {{kbps?: number, onProgress?: (fraction: number) => void}} options
 * @returns {Promise<Blob>}
 */
function encodeMp3WithWorker(left, right, { kbps = AUDIO_EXPORT_KBPS, sampleRate = AUDIO_EXPORT_RATE, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker("./vendor/mp3-encode-worker.js", { type: "module" });
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    const finish = (action, payload) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      worker = null;
      action(payload);
    };
    worker.addEventListener("message", (event) => {
      const message = event.data || {};
      if (message.type === "progress") {
        if (typeof onProgress === "function") onProgress(Math.min(1, Math.max(0, Number(message.done) || 0)));
        return;
      }
      if (message.type === "done") {
        finish(resolve, new Blob([message.mp3], { type: "audio/mpeg" }));
        return;
      }
      if (message.type === "error") finish(reject, new Error(message.message || "MP3 编码失败"));
    });
    worker.addEventListener("error", (event) => finish(reject, new Error((event && event.message) || "MP3 编码 Worker 出错")));
    // 声道数据用 transferable 转移：不复制，主线程这边立刻可回收（之后不能再读这两个数组）
    const transfer = [];
    if (left.buffer && left.byteLength) transfer.push(left.buffer);
    if (right !== left && right.buffer && right.byteLength) transfer.push(right.buffer);
    const payload = {
      type: "encode",
      left,
      right,
      sampleRate,
      kbps,
    };
    try {
      worker.postMessage(payload, transfer);
    } catch (error) {
      // 某些老浏览器不允许 transfer（或 buffer 已被 detach）：退回普通结构化克隆
      try {
        worker.postMessage(payload);
      } catch (secondError) {
        finish(reject, secondError);
      }
    }
  });
}

/** WAV 兜底（16 位 PCM 立体声）。 */
function encodeWav(left, right, sampleRate = AUDIO_EXPORT_RATE) {
  const frames = left.length;
  const bytesPerSample = 2;
  const dataSize = frames * 2 * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeText = (offset, value) => {
    for (let index = 0; index < value.length; index += 1) view.setUint8(offset + index, value.charCodeAt(index));
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);          // PCM
  view.setUint16(22, 2, true);          // 立体声
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2 * bytesPerSample, true);
  view.setUint16(32, 2 * bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let index = 0; index < frames; index += 1) {
    view.setInt16(offset, Math.max(-32768, Math.min(32767, Math.round(left[index] * 32767))), true);
    view.setInt16(offset + 2, Math.max(-32768, Math.min(32767, Math.round(right[index] * 32767))), true);
    offset += 4;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/**
 * 导出音频主流程（按钮入口）。
 *
 * 「任意音高 / 任意响度 / 任意乐器 / 任意声部 / 任意片段」分别对应：
 *   音高 → 右下「整体移调」+ 声部八度下拉（都进 buildAudioPlan）
 *   响度 → 声部音量滑条
 *   乐器 → 全局音色 + 逐声部音色
 *   声部 → 声部勾选
 *   片段 → 音符选区（点序号 / Shift+点）
 */
async function exportAudio() {
  if (state.isExporting) {
    showToast("正在导出音频，请稍候…");
    return;
  }
  const exportStartedAt = performance.now();
  const playbackNotes = getPlaybackNotes();
  if (!playbackNotes.length) {
    showToast("还没有音符，先识别或导入一份乐谱。");
    return;
  }
  if (state.isPlaying) stopPlayback();
  const selection = selectionRange();
  const { notes: timelineNotes } = playbackTimeline();
  // 注意：不能写 Math.min(...timelineNotes.map(...))——几十万音符时参数展开会让调用栈溢出
  // （实测 20 万音符导出直接报 RangeError: Maximum call stack size exceeded）。
  let offset = 0;
  if (timelineNotes.length) {
    offset = Infinity;
    for (const note of timelineNotes) offset = Math.min(offset, Number(note.startBeat) || 0);
    if (!Number.isFinite(offset)) offset = 0;
  }
  const scoreInfo = state.scoreInfo || {};
  const tempoPlan = playbackTempoSegments(scoreInfo.tempoMarks || [], {
    offset: 0,
    userBpm: clampTempo(Number(els.tempoInput.value) || 84),
    detectedBpm: scoreInfo.tempo,
  });
  const beatRange = selection
    ? (() => {
        const starts = selection.ids
          .map((id) => state.notes.find((note) => note.id === id))
          .filter(Boolean)
          .map((note) => Number(note.startBeat) || 0);
        const ends = selection.ids
          .map((id) => state.notes.find((note) => note.id === id))
          .filter(Boolean)
          .map((note) => (Number(note.startBeat) || 0) + beatsForNote(note));
        if (!starts.length) return null;
        let fromBeat = Infinity;
        let toBeat = -Infinity;
        for (const value of starts) fromBeat = Math.min(fromBeat, value);
        for (const value of ends) toBeat = Math.max(toBeat, value);
        return { fromBeat: Number.isFinite(fromBeat) ? fromBeat : 0, toBeat: Number.isFinite(toBeat) ? toBeat : 0 };
      })()
    : null;
  const plan = buildAudioPlan({
    notes: playbackNotes,
    tempoSegments: [{ beat: 0, bpm: tempoPlan.startBpm }, ...tempoPlan.segments],
    startBpm: tempoPlan.startBpm,
    enabledParts: null,
    partTimbres: state.partTimbres,
    globalTimbre: state.timbre,
    partVolumes: state.partVolumes,
    // 声部八度修正已经写进了 note.midi（setPartOctave 直接改音符），这里不再重复加；
    // 「整体移调」输入框还没写进音符，所以要在计划里加。
    partTranspose: new Map(),
    transpose: Number(els.transposeInput && els.transposeInput.value) || 0,
    selection: beatRange,
    tailSeconds: 2.5,
  });
  if (!plan.notes.length) {
    showToast("选中范围内没有音符。");
    return;
  }
  const exportRate = exportRateForPlan(plan);
  const totalText = formatDuration(plan.totalSeconds);
  const message = selection
    ? `准备导出选中片段（${plan.notes.length} 个音，约 ${totalText}）`
    : `准备导出整曲（${plan.notes.length} 个音，约 ${totalText}）`;
  els.audioExportLabel.textContent = "正在渲染…";
  els.audioButton.disabled = true;
  const rateText = exportRate !== AUDIO_EXPORT_RATE ? `（本次用 ${Math.round(exportRate / 1000)} kHz 渲染，更快）` : "";
  showToast(message + rateText + (plan.totalSeconds > 240 || (plan.partKeys && plan.partKeys.length > 16)
    ? "，长曲/多声部需要等一会儿（进度见上方进度条，界面可以继续滚动）。" : "，请稍候…"));
  // 导出期间禁用「试听 / MIDI」：建图和渲染会把全局音频状态切到离线上下文，
  // 这期间点播放会没声/串音（极端大谱导出要几十秒，用户很可能等不及去点）。
  state.isExporting = true;
  updatePlaybackReady();
  try {
    // 采样音源没准备好就渲染，那些声部会退回合成音色（和试听不一致）。
    // 这里把用到的采样音源先都加载完：用「计划里算好的音色」（而不是当前界面设置），
    // 最多加载 EXPORT_MAX_TIMBRES 种、并行 3 路；超出的音色在渲染时自动退回同类合成音色，
    // 避免「几十个声部各一种乐器」时把几 GB 解码音频同时压进内存。
    let bankMark = performance.now();
    const neededTimbres = new Map();   // timbre -> { midis:Set<number>, count:number }
    for (const note of plan.notes) {
      const timbre = note.timbre;
      if (!isSampledTimbre(timbre)) continue;
      if (!neededTimbres.has(timbre)) neededTimbres.set(timbre, { midis: new Set(), count: 0 });
      const entry = neededTimbres.get(timbre);
      entry.count += 1;
      if (Number.isFinite(note.midi)) entry.midis.add(Math.round(note.midi));
    }
    const rankedTimbres = [...neededTimbres.entries()].sort((left, right) => right[1].count - left[1].count);
    const keepTimbres = rankedTimbres.slice(0, EXPORT_MAX_TIMBRES);
    if (rankedTimbres.length > EXPORT_MAX_TIMBRES) {
      showToast(`这次导出用到 ${rankedTimbres.length} 种不同的真实音色，`
        + `为保证内存和速度只加载最重要的 ${EXPORT_MAX_TIMBRES} 种；其余声部用合成音色替代（不会没声）。`);
    }
    let bankNext = 0;
    const bankTotal = keepTimbres.length;
    const loadBankWorker = async () => {
      while (bankNext < keepTimbres.length) {
        const slot = bankNext;
        bankNext += 1;
        const [timbre, entry] = keepTimbres[slot];
        els.audioExportLabel.textContent = `载入音源 ${slot + 1}/${bankTotal}…`;
        try {
          await ensureSampleBank(timbre, { midis: entry.midis, reason: "export" });
        } catch (error) {
          console.info("音源加载失败，这段会用合成音色", timbre, error);
        }
      }
    };
    const bankParallel = BIG_MEMORY ? 8 : 3;
    await Promise.all(Array.from({ length: Math.min(bankParallel, bankTotal) }, () => loadBankWorker()));
    const bankMs = Math.round(performance.now() - bankMark);
    els.audioExportLabel.textContent = "正在渲染…";
    els.audioExportLabel.textContent = "渲染中…";
    const exportStats = { seconds: Math.round(plan.totalSeconds), notes: plan.notes.length };
    exportStats.prepareMs = Math.round(performance.now() - exportStartedAt);
    exportStats.bankMs = bankMs;
    exportStats.rate = exportRate;
let exportMark = performance.now();
    const buffer = await renderPlanToBuffer(plan, {
      rate: exportRate,
      onProgress: (fraction, label) => {
        // 复用识别进度条的位置，但文案必须说清是「导出」，否则用户以为是又在识别
        setRecognizeProgress(fraction, 1, `导出音频 · ${label}`);
        els.recognizeProgress.hidden = false;
      },
    });
    exportStats.renderMs = Math.round(performance.now() - exportMark);
    exportStats.chunks = state.lastRenderStats ? state.lastRenderStats.chunkCount : null;
    exportStats.waves = state.lastRenderStats ? state.lastRenderStats.waves : null;
    exportMark = performance.now();
    // 峰值归一化改成原地做：不再整段复制两份数组（长曲能省几百 MB 内存、少一次大 GC）。
    const normalized = normalizeBufferInPlace(buffer, 0.89);
    exportStats.normalizeMs = Math.round(performance.now() - exportMark);
    exportMark = performance.now();
    const left = normalized.left;
    const right = normalized.right;
    els.audioExportLabel.textContent = "编码中…";
    setRecognizeProgress(0.95, 1, "导出音频 · 正在压缩成 MP3…");
    let blob = null;
    let extension = "wav";
    // 首选：Worker + wasm LAME（快、不卡界面）；不可用时退回原来的纯 JS 编码器。
    if (typeof Worker === "function") {
      try {
        blob = await encodeMp3WithWorker(left, right, {
          sampleRate: exportRate,
          onProgress: (fraction) => setRecognizeProgress(0.95 + 0.04 * fraction, 1,
            `导出音频 · 正在压缩成 MP3…（${Math.round(fraction * 100)}%）`),
        });
        extension = "mp3";
      } catch (error) {
        console.info("wasm MP3 编码不可用，退回内置编码器", error);
        blob = null;
      }
    }
    if (!blob && await loadLame()) {
      try {
        blob = encodeMp3(left, right, exportRate);
        extension = "mp3";
      } catch (error) {
        console.info("MP3 编码失败，改用 WAV", error);
      }
    }
    if (!blob) {
      blob = encodeWav(left, right, exportRate);
      extension = "wav";
      showToast("MP3 编码器不可用，已导出 WAV（音质更好，体积更大）。");
    }
    exportStats.encodeMs = Math.round(performance.now() - exportMark);
    exportStats.extension = extension;
    exportStats.totalMs = exportStats.prepareMs + exportStats.renderMs
      + exportStats.normalizeMs + exportStats.encodeMs;
    state.lastExportStats = exportStats;
    console.info("[导出计时]", exportStats);
    reportUiPerf("export", exportStats);
    const name = audioFileName(els.scoreTitle.textContent || (state.file && state.file.name) || "谱见",
      beatRange, extension);
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    if (extension === "mp3") {
      const sizeMb = (blob.size / 1024 / 1024).toFixed(1);
      showToast(`已导出 ${name}（${totalText}，${sizeMb} MB）。`);
    }
  } catch (error) {
    console.error(error);
    showToast("导出音频失败：" + ((error && error.message) || "未知错误"));
  } finally {
    state.isExporting = false;
    els.audioExportLabel.textContent = "↓ MP3";
    els.audioButton.disabled = false;
    els.recognizeProgress.hidden = true;
    updatePlaybackReady();
  }
}

function downloadMidi() {
  const { notes, offset } = playbackTimeline();
  if (!notes.length) return;
  const url = URL.createObjectURL(buildMidiFile(notes, offset));
  const anchor = document.createElement("a");
  const baseName = state.file ? state.file.name.replace(/\.[^.]+$/, "") : "谱见旋律";
  anchor.href = url;
  anchor.download = baseName.replace(/[\\/:*?"<>|]/g, "_") + ".mid";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(selectionRange() ? "所选片段的 MIDI 已下载。" : "MIDI 文件已下载。");
}
function midiFrequency(midi) { return 440 * (2 ** ((midi - 69) / 12)); }
// 界面偏好（音色等）存本地：关掉网页再打开还是上次选的音色。
// localStorage 在隐私模式/file:// 下可能不可用，所以读写都要能容忍失败。
const SETTINGS_KEY = "pujian.settings.v1";
function loadSettings() {
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}
function saveSettings(patch) {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...loadSettings(), ...patch }));
  } catch {
    // 浏览器不让用本地存储时忽略即可，不影响播放。
  }
}
/** 某个声部当前的音量（0–1）；默认 1（不衰减）。 */
function partVolume(key) {
  const value = state.partVolumes.get(key);
  return Number.isFinite(value) ? value : 1;
}
/** 设置声部音量：正在播放时立刻改总线增益，声音会实时变化且不停播。 */
function setPartVolume(key, value) {
  const volume = Math.min(1, Math.max(0, Number(value)));
  state.partVolumes.set(key, volume);
  const bus = state.partBuses.get(key);
  if (bus) {
    try {
      bus.gain.setTargetAtTime(volume, state.audio.currentTime, 0.02);
    } catch {
      bus.gain.value = volume;
    }
  }
}
/** 某个声部单独选的音色；空字符串表示「跟随全局音色」。 */
function partTimbre(key) {
  const chosen = state.partTimbres.get(String(key));
  return chosen && TIMBRE_LABELS[chosen] ? chosen : "";
}
/**
 * 给某个声部单独指定音色（下次播放生效）；value 为空表示跟随全局。
 * 返回 false 表示这次选择没被接受（例如选了「真实钢琴」但采样音源还没安装）。
 */
/** 这个声部当前的八度修正量（±几）。 */
function partOctave(key) {
  return state.partOctaves.get(String(key)) || 0;
}

/** 把某个声部的所有音符整体升降八度（识别结果整声部高/低八度时用；不影响其它声部）。 */
function setPartOctave(key, octaves) {
  const perfT0 = performance.now();
  const id = String(key);
  const target = Math.max(-2, Math.min(2, Math.round(Number(octaves) || 0)));
  const delta = target - partOctave(id);
  if (!delta) {
    state.partOctaves.set(id, target);
    return;
  }
  stopPlayback();
  for (const note of state.notes) {
    if (voiceIdentity(note) !== id) continue;
    note.midi = Math.max(0, Math.min(127, note.midi + delta * 12));
    note.pitch = midiToPitchName(note.midi);
  }
  state.partOctaves.set(id, target);
  updatePartPitchRows(id);
  refreshScoreOverlay();
  const name = partDisplayName(id, id);
  showToast(target === 0
    ? `「${name}」已还原到原八度。`
    : `「${name}」已${target > 0 ? "升" : "降"} ${Math.abs(target)} 个八度（只改这个声部，可再选「原八度」还原）。`);
  reportUiPerf("octave", {
    totalMs: Math.round(performance.now() - perfT0),
    notes: state.notes.length,
    partNotes: state.notes.filter((note) => voiceIdentity(note) === id).length,
  });
}

function setPartTimbre(key, value) {
  if (value && isSampledTimbre(value) && state.sampleManifest && !state.sampleManifest.banks[value]) {
    showToast("还没安装真实音源：双击项目里的「安装真实音源.bat」，装好后刷新页面再选。");
    return false;
  }
  clearTimbreCache();
  if (value && TIMBRE_LABELS[value]) {
    state.partTimbres.set(String(key), value);
    if (isSampledTimbre(value)) {
      // 换完立刻在后台加载（不用等点播放）。音高按「全谱用这个音色的所有声部」的并集算：
      // 有重复出现的声部（复制成新声部得到的）时也只会解码一份音源；已加载过就是 0 毫秒。
      preloadTimbreBank(value, { reason: "switch-part" });
    }
  } else {
    state.partTimbres.delete(String(key));
  }
  savePartTimbres();
  if (state.isPlaying) showToast("音色会在下次播放时生效（不打断当前演奏）。");
  return true;
}
/** 把逐声部音色记到本地，下次打开同一份乐谱还是这套设置。 */
function savePartTimbres() {
  const table = {};
  for (const [key, value] of state.partTimbres) table[key] = value;
  saveSettings({ partTimbres: table });
}
/** 从本地设置恢复逐声部音色（只恢复当前乐谱里真实存在的声部，避免越积越多）。 */
function restorePartTimbres(aliveKeys) {
  const saved = loadSettings().partTimbres;
  if (!saved || typeof saved !== "object") return;
  const alive = new Set(aliveKeys.map(String));
  for (const key of [...state.partTimbres.keys()]) if (!alive.has(key)) state.partTimbres.delete(key);
  for (const [key, value] of Object.entries(saved)) {
    if (alive.has(key) && TIMBRE_LABELS[value]) state.partTimbres.set(key, value);
  }
}

/**
 * 声部的立体声位置（-1 左 … 0 中 … +1 右）。
 *
 * 为什么值得做：合唱团在舞台上本来就是左右铺开的，各声部全堆在正中间会显得像"一个合成器
 * 叠了几层"。把女高/女低/男高/男低按顺序左右铺开（钢琴伴奏居中），听感立刻更像一群人。
 */
function panForPart(key) {
  const parts = collectParts();
  const self = parts.find((part) => part.key === key);
  if (!self || self.piano) return 0;
  const vocal = parts.filter((part) => !part.piano);
  const position = vocal.findIndex((part) => part.key === key);
  if (vocal.length < 2 || position < 0) return 0;
  // 最左 -0.55、最右 +0.55，中间均匀分布；不要贴到 ±1，否则单侧耳朵会明显变闷。
  return ((position / (vocal.length - 1)) * 1.1 - 0.55);
}

/** 取（或建）某个声部的音量总线：每个声部一条 GainNode → 立体声定位 → 主链。 */
function partBus(key) {
  if (!state.audio) return null;
  let bus = state.partBuses.get(key);
  if (!bus) {
    bus = state.audio.createGain();
    bus.gain.value = partVolume(key);
    try {
      const panner = state.audio.createStereoPanner();
      panner.pan.value = panForPart(key);
      bus.connect(panner).connect(masterChain());
      state.partPanners.set(key, panner);
    } catch {
      // 浏览器不支持立体声定位时退回单声道总线，不影响播放。
      bus.connect(masterChain());
    }
    state.partBuses.set(key, bus);
  }
  return bus;
}
/** 释放声部音量总线（换文件时调用）；音量设置本身保留，下次播放按新总线重建。 */
function disposePartBuses() {
  for (const bus of state.partBuses.values()) {
    try { bus.disconnect(); } catch { /* 已释放 */ }
  }
  for (const panner of state.partPanners.values()) {
    try { panner.disconnect(); } catch { /* 已释放 */ }
  }
  state.partBuses.clear();
  state.partPanners.clear();
}
/** 力度数值（约等于 MIDI velocity）→ 音量峰值；h 约 0.10、mf（89）约 0.18。 */
function gainForDynamics(value) {
  if (!Number.isFinite(value)) return 0.16;
  return Math.min(0.3, Math.max(0.05, 0.16 * (value / 80)));
}
// ===== 播放音色引擎 =====
// 2026-10 重写：以前每个音符只是一枚三角波，听起来像电子琴。现在按乐器分别合成：
//   钢琴：泛音加法（PeriodicWave）+ 低通「亮度包络」（起音亮、余音暖）+ 击弦噪声 + 两段衰减；
//   合唱：声带锯齿波 + 三段共振峰滤波（元音）+ 颤音 + 气口噪声，按声部微调元音，合起来像一群人；
//   管风琴：脚键基音 + 八度/五度定音管，慢起音、长释放；
//   电子琴：柔和三角波（原来的音色，适合只听音高）。
// 另外所有声部共用一条「干声 + 混响 + 压限」主链，整体更像在音乐厅里听到的效果。
// 所有音色的音量峰值都在 0–0.3 之间，压限器负责多声部叠加时不削波。
// 泛音表、共振峰、包络时间这些「乐理/声学参数」都在 timbre.js 里，可以被单元测试直接验证。

/** 设置播放音色（只在下次播放生效；正在放的音符不重建，避免播到一半音色突变）。 */
function setTimbre(value) {
  if (!TIMBRE_LABELS[value]) return;
  // 必须先更新状态、再算「需要哪些音高」：音色解析（timbreForPart）依赖 state.timbre，
  // 顺序反了会算出空集合，退化成整库加载——实测真实钢琴从 0.6 秒变成 1.3 秒，白等一倍。
  clearTimbreCache();
  state.timbre = value;
  saveSettings({ timbre: value });
  if (els.timbreSelect) els.timbreSelect.value = value;
  if (els.timbreHint) els.timbreHint.textContent = "各声部可单独选";
  const sampled = isSampledTimbre(value);
  const cached = Boolean(state.sampleBanks.get(value) && state.sampleBanks.get(value).ready);
  showToast("全局音色已切换为「" + TIMBRE_LABELS[value] + "」，"
    + (sampled ? (cached ? "音源已就绪，" : "正在后台准备音源，") : "") + "下次播放生效。");
  if (!sampled) { updateSampleStatus(); return; }
  // 换完立刻在后台加载（不等用户点播放）；按全谱该音色的音高并集加载，重复声部只解码一遍。
  preloadTimbreBank(value, { reason: "switch" }).then(({ bank, skipped }) => {
    if (bank || skipped) return;
    // 清单是异步读的：真读不到（没安装/加载失败）再回滚并提示，保证"总有声音"。
    showToast("还没安装真实音源：双击项目里的「安装真实音源.bat」，装好后刷新页面再选。");
    if (state.timbre !== value) return;
    clearTimbreCache();
    state.timbre = SAMPLED_TIMBRES[value].fallback;
    if (els.timbreSelect) els.timbreSelect.value = state.timbre;
    updateSampleStatus();
  });
}

/**
 * 音频主链（懒创建）：所有声部总线 → 干声 + 混响两个支路 → 压限器 → 输出。
 * 压限器不是为了"响"，而是多声部同时进音时防止削波爆音；
 * 混响用一个程序生成的脉冲响应（指数衰减噪声），模拟音乐厅的余音。
 */
function masterChain() {
  const audio = state.audio;
  if (state.master) return state.master;
  const master = audio.createGain();
  master.gain.value = 0.92;
  const dry = audio.createGain();
  dry.gain.value = 0.82;
  const reverb = audio.createConvolver();
  reverb.buffer = reverbBufferForPlayback(audio);
  const reverbTone = audio.createBiquadFilter();
  reverbTone.type = "lowpass";
  reverbTone.frequency.value = REVERB.tone;
  const wet = audio.createGain();
  wet.gain.value = REVERB.wet;
  const compressor = audio.createDynamicsCompressor();
  compressor.threshold.value = COMPRESSOR.threshold;
  compressor.knee.value = COMPRESSOR.knee;
  compressor.ratio.value = COMPRESSOR.ratio;
  compressor.attack.value = COMPRESSOR.attack;
  compressor.release.value = COMPRESSOR.release;
  // 软限幅（tanh）：压限器来不及压住的瞬态也不会顶到 0 dBFS 变成「啪」的爆音。
  // 比硬截断温和得多，密集和弦叠加时听到的是"饱满"而不是"噼噼啪啪"。
  const limiter = audio.createWaveShaper();
  limiter.curve = softClipCurve();
  limiter.oversample = "2x";
  master.connect(dry).connect(compressor);
  master.connect(reverb).connect(reverbTone).connect(wet).connect(compressor);
  compressor.connect(limiter).connect(audio.destination);
  state.master = master;
  return master;
}

/**
 * tanh 软限幅曲线：|x| 很小时就是 x（不改音色、不改响度），接近 ±1 时平滑压住。
 * 注意不能写成 tanh(k·x)/tanh(k)——那在 0 附近会放大 k/tanh(k) 倍（实测 +58%），
 * 密集织体反而更容易糊掉。
 */
function softClipCurve() {
  if (state.softClipCurve) return state.softClipCurve;
  const samples = 4096;
  const curve = new Float32Array(samples);
  for (let index = 0; index < samples; index += 1) {
    const x = (index / (samples - 1)) * 2 - 1;
    curve[index] = Math.tanh(x);
  }
  state.softClipCurve = curve;
  return curve;
}

/**
 * 提前把 AudioContext 建好。
 *
 * 为什么要提前：实测在这台机器上 `new AudioContext()` 要 **625 毫秒**（声卡/驱动初始化），
 * 如果拖到用户点「试听」那一刻才建，按钮会明显卡住——用户感受到的就是「一卡」。
 * 浏览器只要求**出声**要等用户手势，创建对象随时都可以：先在载入文件时建好（那会儿界面本来就忙），
 * 播放时只需要 `resume()`（几毫秒）。
 */
function prepareAudio() {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass || state.audio) return;
  try {
    state.audio = new AudioContextClass();
  } catch (error) {
    console.info("音频初始化失败，播放时会再试一次。", error);
    state.audio = null;
    return;
  }
  // 采样音源不在这里加载：换文件时 state.notes 还是上一份乐谱的，按它预加载可能白读；
  // 等 commitScore / MusicXML 导入完成后由 scheduleTimbrePreload 按新乐谱的音高加载。
  // 空闲时提前生成混响脉冲：否则第一次播放要同步算 1.9 秒的噪声，卡约 2 秒。
  prewarmReverb();
}
/** 程序生成混响脉冲响应：指数衰减的低通噪声 + 20 ms 预延迟，听起来像小音乐厅。 */
/**
 * 确定性伪随机（mulberry32 的变体）。
 *
 * 为什么需要：混响 IR 用 Math.random 生成，会让同一份谱每次导出的混响略有不同，
 * 也让「分块渲染」与「整块渲染」无法逐样本比对。导出时改用固定种子，结果可复现。
 */
function seededRandom(seed) {
  let state32 = seed >>> 0;
  return function next() {
    state32 = (state32 + 0x6d2b79f5) >>> 0;
    let t = state32;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 生成混响脉冲。seed 非空时用确定性随机（导出用），否则用 Math.random（试听用）。
 *
 * @param {BaseAudioContext} audio 任意上下文（AudioBuffer 可跨上下文使用）
 * @param {number} seconds 混响长度
 * @param {number} decay 衰减指数
 * @param {number|null} seed 固定种子；null 表示随机
 * @param {boolean} cache 是否写回 state.reverbBuffer（导出时应传 false，因为要跨块共享同一份）
 */
function makeReverbImpulse(audio, seconds, decay, seed, cache) {
  const rate = audio.sampleRate;
  const length = Math.max(1, Math.floor(rate * seconds));
  const impulse = audio.createBuffer(2, length, rate);
  const preDelay = Math.floor(rate * REVERB.preDelay);
  const random = seed === null || seed === undefined ? Math.random : seededRandom(seed);
  for (let channel = 0; channel < 2; channel += 1) {
    const data = impulse.getChannelData(channel);
    let smoothed = 0;
    for (let index = 0; index < length; index += 1) {
      const noise = random() * 2 - 1;
      // 一阶低通：高频先被空气吸收，余音因此偏暖而不是"嘶嘶"声。
      smoothed = smoothed * 0.55 + noise * 0.45;
      const progress = index / length;
      data[index] = index < preDelay ? 0 : smoothed * ((1 - progress) ** decay);
    }
  }
  if (cache !== false) state.reverbBuffer = impulse;
  return impulse;
}

function reverbImpulse(audio, seconds = REVERB.seconds, decay = REVERB.decay) {
  if (state.reverbBuffer) return state.reverbBuffer;
  return makeReverbImpulse(audio, seconds, decay, state.exportReverbSeed ?? null, true);
}

/**
 * 预热混响缓冲。
 *
 * 为什么需要：脉冲响应是**程序生成**的（1.9 秒 × 2 声道 × 44100 ≈ 16.8 万个采样点，
 * 每个点要 Math.random + 一阶低通），实测首次播放会阻塞主线程约 2.1 秒——
 * 用户感受就是「点播放后要等一下、开头卡一下」。
 * 这里在页面空闲时提前算好，第一次点播放就只剩建节点的时间。
 */
function prewarmReverb() {
  if (state.reverbBuffer || !state.audio) return;
  if (state.reverbWarming) return;
  state.reverbWarming = true;
  const build = () => {
    try {
      if (state.audio && !state.reverbBuffer) reverbImpulse(state.audio);
    } catch (error) {
      console.info("混响预热失败，播放时会用短混响顶替。", error);
    } finally {
      state.reverbWarming = false;
    }
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(build, { timeout: 2000 });
  } else {
    setTimeout(build, 300);
  }
}

/**
 * 拿到可用的混响缓冲：已预热就直接用；还没好就用一份短的临时脉冲，
 * 避免在「第一次点播放」这一刻同步建 1.9 秒的缓冲把主线程堵住。
 */
function reverbBufferForPlayback(audio) {
  // 预热成功：直接用（正常情况，点播放不再卡）
  if (state.reverbBuffer) return state.reverbBuffer;
  // 预热还没跑完（刚打开页面就点了播放）：同步建完整混响。
  // 这里**不降级成短混响**——混响长度直接决定「余音」，降级会让所有音色听起来变干，
  // 也会让 e2e 的频谱/余音断言失真。宁可这一次卡一下，也要保证音质一致。
  prewarmReverb();
  return reverbImpulse(audio);
}

/** 一段白噪声样本，用来做击弦声和气口声；整条音轨共用一条 buffer，不重复生成。 */
function noiseSampleBuffer(audio) {
  if (state.noiseBuffer) return state.noiseBuffer;
  const length = Math.max(1, Math.floor(audio.sampleRate * 0.35));
  const buffer = audio.createBuffer(1, length, audio.sampleRate);
  const data = buffer.getChannelData(0);
  // 导出时用固定种子：分块并行渲染时每块各自建噪声 buffer，
  // 若用 Math.random 各块噪声不同，拼起来会有细微不一致，也无法复现。
  const random = state.exportReverbSeed == null
    ? Math.random
    : seededRandom(state.exportReverbSeed ^ 0x1f2e3d4c);
  for (let index = 0; index < length; index += 1) data[index] = random() * 2 - 1;
  state.noiseBuffer = buffer;
  return buffer;
}
/** 取（或建）某个音色用的周期波表；同一个音色只算一次。 */
function waveTable(name, harmonics) {
  const cached = state.waves.get(name);
  if (cached) return cached;
  const audio = state.audio;
  const real = new Float32Array(harmonics.length + 1);
  const imag = new Float32Array(harmonics.length + 1);
  harmonics.forEach((amplitude, index) => { imag[index + 1] = amplitude; });
  const wave = audio.createPeriodicWave(real, imag, { disableNormalization: false });
  state.waves.set(name, wave);
  return wave;
}
/**
 * 全局颤音：一枚 5.1 Hz 的 LFO 接到各个人声振荡器的 detune（单位音分）。
 * 只建一次、所有音符共用——比每个音符配一个 LFO 便宜得多。
 */
function vibratoDepth() {
  if (state.vibrato) return state.vibrato;
  const audio = state.audio;
  const lfo = audio.createOscillator();
  lfo.type = "sine";
  lfo.frequency.value = VIBRATO.rate;
  const depth = audio.createGain();
  depth.gain.value = VIBRATO.cents;
  lfo.connect(depth);
  lfo.start();
  state.vibrato = depth;
  return depth;
}
/**
 * 演奏人性化：真实演奏者不会每个音都严丝合缝，加一点点时点/力度/音高偏差。
 *
 * humanOverride：导出时由 plan 预先算好每个音的人性化值（见 audio-export.js）。
 * 为什么需要：导出要「同一份谱导出结果完全一致」，而且分块并行渲染时
 * 每个音的人性化值不能依赖「第几个被调度」——否则分块与整块渲染对不上。
 * playTone 一次只调一次 humanize，所以这个模块级变量只在同步的那一次调用里有效。
 */
let humanOverride = null;

function humanize(peak) {

  if (humanOverride) {

    return {

      offset: humanOverride.offset,

      peak: Math.max(0.02, peak * humanOverride.peakFactor),

      detune: humanOverride.detune,

    };

  }
  return {
    offset: (Math.random() - 0.5) * HUMANIZE.offset,
    peak: Math.max(0.02, peak * (1 - HUMANIZE.peak / 2 + Math.random() * HUMANIZE.peak)),
    detune: (Math.random() - 0.5) * HUMANIZE.detune,
  };
}
/**
 * 登记一个音的所有节点：
 * - 所有 source 进 state.sources，停止播放时由 stopPlayback 统一 stop；
 * - 最后一个 source 结束时把整组节点断开——连到 destination 的节点不会被自动回收，
 *   不断开的话反复试听会让音频图持续膨胀。
 */
function registerVoice(sources, nodes) {
  let remaining = sources.length;
  for (const source of sources) {
    state.sources.add(source);
    source.onended = () => {
      remaining -= 1;
      if (remaining > 0) return;
      for (const node of nodes) {
        try { node.disconnect(); } catch { /* 已断开 */ }
      }
      for (const item of sources) state.sources.delete(item);
    };
  }
}
/** 衰减到接近静音用的极小值；exponentialRamp 的目标不能是 0。 */
const SILENCE = 0.0001;

/** 建一条并联支路：把信号按 level 混到 destination，方便多条微失谐的弦/声部叠在一起。 */
function mixInto(destination, level) {
  const gain = state.audio.createGain();
  gain.gain.value = level;
  gain.connect(destination);
  return gain;
}

/** 钢琴：两条微失谐的「弦」+ 亮度包络 + 击弦噪声 + 两段衰减。 */
function playPianoTone(midi, startAt, duration, peak, destination) {
  const audio = state.audio;
  const human = humanize(peak);
  const at = Math.max(audio.currentTime + 0.001, startAt + human.offset);
  const frequency = midiFrequency(midi);
  const held = Math.max(0.05, duration);
  const damper = pianoDamperSeconds(midi);
  const shape = pianoDecayShape(human.peak);
  const target = destination || masterChain();
  // 三个时间点严格递增：短音符（十六分/三十二分）也不会出现「斜坡时间倒挂」——
  // 那会让 gain 瞬间跳变，听起来就是「啪」的一声杂音（这次用户报的噼啪声之一）。
  const tAttack = at + 0.006;
  const tDecay = at + Math.min(0.09, Math.max(0.012, held * 0.6));
  const tRelease = at + held;
  const tEnd = tRelease + damper;

  const filter = audio.createBiquadFilter();
  filter.type = "lowpass";
  filter.Q.value = 0.6;
  const { start: bright, end: mellow } = pianoBrightness(frequency, human.peak);
  filter.frequency.setValueAtTime(Math.min(audio.sampleRate * 0.45, bright), at);
  filter.frequency.exponentialRampToValueAtTime(
    Math.max(220, mellow),
    at + Math.max(0.18, Math.min(0.9, held * 0.9)),
  );
  filter.connect(target);

  const envelope = audio.createGain();
  envelope.gain.setValueAtTime(SILENCE, at);
  envelope.gain.exponentialRampToValueAtTime(human.peak, tAttack);
  envelope.gain.exponentialRampToValueAtTime(shape[1].level, tDecay);
  envelope.gain.exponentialRampToValueAtTime(shape[2].level, tRelease);
  envelope.gain.exponentialRampToValueAtTime(SILENCE, tEnd);
  envelope.connect(filter);

  const wave = waveTable("piano", PIANO_HARMONICS);
  const sources = [];
  const nodes = [filter, envelope];
  // 真实钢琴同一个音有 2–3 根弦，调律后仍有 1–3 音分偏差：两条微失谐的弦叠加，
  // 会产生缓慢起伏的「拍音」，这是钢琴听起来厚实、不像电子琴的关键。
  for (const [level, cents] of PIANO_STRINGS) {
    const oscillator = audio.createOscillator();
    oscillator.setPeriodicWave(wave);
    oscillator.frequency.setValueAtTime(frequency, at);
    oscillator.detune.setValueAtTime(human.detune + cents, at);
    if (level >= 0.99) {
      oscillator.connect(envelope);
    } else {
      const branch = mixInto(envelope, level);
      oscillator.connect(branch);
      nodes.push(branch);
    }
    oscillator.start(at);
    oscillator.stop(tEnd + 0.02);
    sources.push(oscillator);
    nodes.push(oscillator);
  }

  // 击弦声：极短的一段带通噪声，补上「木头+毡槌」的触感。
  // 只给不是特别短的音加——十六分音符以下加了这个反而像噪声。
  if (held >= 0.1) {
    const hammer = audio.createBufferSource();
    hammer.buffer = noiseSampleBuffer(audio);
    const hammerBand = audio.createBiquadFilter();
    hammerBand.type = "bandpass";
    hammerBand.frequency.value = Math.min(4200, Math.max(600, frequency * 5));
    hammerBand.Q.value = 1.1;
    const hammerGain = audio.createGain();
    hammerGain.gain.setValueAtTime(SILENCE, at);
    hammerGain.gain.exponentialRampToValueAtTime(Math.max(SILENCE * 2, human.peak * 0.05), at + 0.002);
    hammerGain.gain.exponentialRampToValueAtTime(SILENCE, at + 0.035);
    hammer.connect(hammerBand).connect(hammerGain).connect(target);
    hammer.start(at);
    hammer.stop(at + 0.05);
    sources.push(hammer);
    nodes.push(hammer, hammerBand, hammerGain);
  }
  registerVoice(sources, nodes);
}

/**
 * 合唱人声：两条微失谐的声带波 + 三段共振峰（元音）+ 全局颤音 + 气口噪声。
 * `female=true` 时用女声共振峰表、再提一点高频——性别听感主要由共振峰决定。
 */
function playChoirTone(midi, startAt, duration, peak, destination, vowel, { female = false } = {}) {
  const audio = state.audio;
  const human = humanize(peak);
  const at = Math.max(audio.currentTime + 0.001, startAt + human.offset);
  const frequency = midiFrequency(midi);
  const held = Math.max(0.05, duration);
  const target = destination || masterChain();
  const sources = [];
  const nodes = [];

  // 三段共振峰串起来（峰值滤波）：F1/F2 决定唱的是哪个元音，F3 提供人声的「亮」。
  const formantTable = female ? FEMALE_VOWELS : VOWELS;
  let head = null;
  let previous = null;
  for (const [hz, strength, bandwidth] of formantTable[vowel] || formantTable.a) {
    const formant = audio.createBiquadFilter();
    formant.type = "peaking";
    formant.frequency.value = Math.min(audio.sampleRate * 0.45, hz);
    formant.Q.value = Math.max(0.6, hz / bandwidth);
    formant.gain.value = 10 * strength;
    if (previous) previous.connect(formant);
    previous = formant;
    if (!head) head = formant;
    nodes.push(formant);
  }

  // 女声再补一点高频「空气感」，和混声/男声区分得更明显。
  let outputTail = previous;
  if (female) {
    const air = audio.createBiquadFilter();
    air.type = "highshelf";
    air.frequency.value = 2600;
    air.gain.value = 3.5;
    previous.connect(air);
    outputTail = air;
    nodes.push(air);
  }
  const envelope = audio.createGain();
  // 人声起音比钢琴慢，但开头 12 ms 内要有一个"轻但立刻听得见"的起声，
  // 否则短音符会显得含糊（原来从 -80 dB 指数上升，前 50 ms 几乎没声音）。
  envelope.gain.setValueAtTime(SILENCE, at);
  envelope.gain.exponentialRampToValueAtTime(
    Math.max(SILENCE * 2, human.peak * CHOIR_ENVELOPE.onset), at + CHOIR_ENVELOPE.onsetTime);
  envelope.gain.exponentialRampToValueAtTime(human.peak, at + CHOIR_ENVELOPE.attack);
  envelope.gain.exponentialRampToValueAtTime(
    Math.max(SILENCE * 2, human.peak * CHOIR_ENVELOPE.sustain),
    at + Math.min(CHOIR_ENVELOPE.decay, held * 0.8),
  );
  envelope.gain.setValueAtTime(Math.max(SILENCE * 2, human.peak * CHOIR_ENVELOPE.hold), at + held);
  envelope.gain.exponentialRampToValueAtTime(SILENCE, at + held + CHOIR_ENVELOPE.release);
  outputTail.connect(envelope);
  envelope.connect(target);
  nodes.push(envelope);

  const vibrato = vibratoDepth();
  // 两条微失谐的声带波叠出「一群人」而不是「一个人」。
  for (const [level, cents] of [[1, -6], [0.7, 7]]) {
    const oscillator = audio.createOscillator();
    oscillator.type = "sawtooth";
    oscillator.frequency.setValueAtTime(frequency, at);
    oscillator.detune.setValueAtTime(human.detune + cents, at);
    vibrato.connect(oscillator.detune);
    if (level >= 0.99) {
      oscillator.connect(head);
    } else {
      const branch = mixInto(head, level);
      oscillator.connect(branch);
      nodes.push(branch);
    }
    oscillator.start(at);
    oscillator.stop(at + held + CHOIR_ENVELOPE.release + 0.05);
    sources.push(oscillator);
    nodes.push(oscillator);
  }

  // 气口噪声：换气声，几乎听不见但让声音「有人味」。短音符不加。
  if (held >= 0.12) {
    const breath = audio.createBufferSource();
    breath.buffer = noiseSampleBuffer(audio);
    const breathFilter = audio.createBiquadFilter();
    breathFilter.type = "bandpass";
    breathFilter.frequency.value = Math.min(6000, Math.max(1200, frequency * 3));
    breathFilter.Q.value = 0.9;
    const breathGain = audio.createGain();
    breathGain.gain.setValueAtTime(SILENCE, at);
    breathGain.gain.exponentialRampToValueAtTime(Math.max(SILENCE * 2, human.peak * 0.03), at + 0.03);
    breathGain.gain.exponentialRampToValueAtTime(SILENCE, at + 0.16);
    breath.connect(breathFilter).connect(breathGain).connect(target);
    breath.start(at);
    breath.stop(at + 0.2);
    sources.push(breath);
    nodes.push(breath, breathFilter, breathGain);
  }
  registerVoice(sources, nodes);
}

/** 弦乐（小提琴/中提琴合奏）：三条微失谐的锯齿波 + 低通 + 慢起弓。 */
function playStringsTone(midi, startAt, duration, peak, destination) {
  const audio = state.audio;
  const human = humanize(peak);
  const at = Math.max(audio.currentTime + 0.001, startAt + human.offset);
  const frequency = midiFrequency(midi);
  const held = Math.max(0.06, duration);
  const target = destination || masterChain();
  const sources = [];
  const nodes = [];

  const filter = audio.createBiquadFilter();
  filter.type = "lowpass";
  filter.Q.value = 0.4;
  filter.frequency.setValueAtTime(Math.min(9000, frequency * 9 + 1000), at);
  filter.frequency.exponentialRampToValueAtTime(
    Math.max(700, frequency * 4.5 + 300),
    at + Math.max(0.25, Math.min(1.2, held * 0.6)),
  );

  const envelope = audio.createGain();
  // 弓弦的起音：先快速到 35%（弓毛刚抓住弦），再慢慢推到峰值，长音保持 72% 后松弓。
  const tOnset = at + 0.012;
  const tAttack = at + Math.min(STRINGS_ENVELOPE.attack, held * 0.5);
  const tSwell = at + Math.min(STRINGS_ENVELOPE.attack + STRINGS_ENVELOPE.swell, held * 0.8);
  const tRelease = at + held;
  envelope.gain.setValueAtTime(SILENCE, at);
  envelope.gain.exponentialRampToValueAtTime(Math.max(SILENCE * 2, human.peak * 0.35), tOnset);
  envelope.gain.exponentialRampToValueAtTime(human.peak, tAttack);
  envelope.gain.exponentialRampToValueAtTime(Math.max(SILENCE * 2, human.peak * STRINGS_ENVELOPE.sustain), tSwell);
  envelope.gain.setValueAtTime(Math.max(SILENCE * 2, human.peak * STRINGS_ENVELOPE.hold), tRelease);
  envelope.gain.exponentialRampToValueAtTime(SILENCE, tRelease + STRINGS_ENVELOPE.release);
  filter.connect(envelope);
  envelope.connect(target);
  nodes.push(filter, envelope);

  const vibrato = vibratoDepth();
  for (const [level, cents] of STRINGS_DETUNE) {
    const oscillator = audio.createOscillator();
    oscillator.type = "sawtooth";
    oscillator.frequency.setValueAtTime(frequency, at);
    oscillator.detune.setValueAtTime(human.detune + cents, at);
    vibrato.connect(oscillator.detune);
    if (level >= 0.99) {
      oscillator.connect(filter);
    } else {
      const branch = mixInto(filter, level);
      oscillator.connect(branch);
      nodes.push(branch);
    }
    oscillator.start(at);
    oscillator.stop(tRelease + STRINGS_ENVELOPE.release + 0.05);
    sources.push(oscillator);
    nodes.push(oscillator);
  }
  registerVoice(sources, nodes);
}

/** 管风琴：基音 + 八度 + 五度定音管，慢起音、柔和释放。 */
function playOrganTone(midi, startAt, duration, peak, destination) {
  const audio = state.audio;
  const human = humanize(peak);
  const at = Math.max(audio.currentTime + 0.001, startAt + human.offset);
  const held = Math.max(0.1, duration);
  const target = destination || masterChain();
  const oscillator = audio.createOscillator();
  oscillator.setPeriodicWave(waveTable("organ", ORGAN_HARMONICS));
  oscillator.frequency.setValueAtTime(midiFrequency(midi), at);
  oscillator.detune.setValueAtTime(human.detune * 0.6, at);
  const filter = audio.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.value = 5200;
  const gain = audio.createGain();
  gain.gain.setValueAtTime(SILENCE, at);
  gain.gain.exponentialRampToValueAtTime(
    Math.max(SILENCE * 2, human.peak * ORGAN_ENVELOPE.onset), at + ORGAN_ENVELOPE.onsetTime);
  gain.gain.exponentialRampToValueAtTime(human.peak * 0.8, at + Math.min(ORGAN_ENVELOPE.attack, held * 0.5));
  gain.gain.exponentialRampToValueAtTime(human.peak, at + Math.min(ORGAN_ENVELOPE.swell, held * 0.8));
  gain.gain.setValueAtTime(human.peak, at + held);
  gain.gain.exponentialRampToValueAtTime(SILENCE, at + held + ORGAN_ENVELOPE.release);
  oscillator.connect(filter).connect(gain).connect(target);
  oscillator.start(at);
  oscillator.stop(at + held + ORGAN_ENVELOPE.release + 0.04);
  registerVoice([oscillator], [oscillator, filter, gain]);
}

/** 电子琴（原音色）：柔和三角波，最省资源，适合只听音高。 */
function playSoftTone(midi, startAt, duration, peak, destination) {
  const audio = state.audio;
  const at = Math.max(audio.currentTime + 0.001, startAt);
  const held = Math.max(0.06, duration);
  const target = destination || masterChain();
  const oscillator = audio.createOscillator();
  oscillator.type = "triangle";
  oscillator.frequency.setValueAtTime(midiFrequency(midi), at);
  const gain = audio.createGain();
  gain.gain.setValueAtTime(SILENCE, at);
  gain.gain.exponentialRampToValueAtTime(peak, at + 0.016);
  gain.gain.exponentialRampToValueAtTime(Math.max(SILENCE * 2, peak * 0.34), at + Math.min(0.18, held * 0.42) + 0.016);
  gain.gain.setValueAtTime(Math.max(SILENCE * 2, peak * 0.3), at + held);
  gain.gain.exponentialRampToValueAtTime(SILENCE, at + held + 0.06);
  oscillator.connect(gain).connect(target);
  oscillator.start(at);
  oscillator.stop(at + held + 0.09);
  registerVoice([oscillator], [oscillator, gain]);
}

/**
 * 把音色选项填进一个 <select>：按 TIMBRE_GROUPS 分 <optgroup>。
 * 共用一个函数，保证「全局音色」和「逐声部音色」两个下拉的内容永远一致。
 */
function fillTimbreOptions(select, { followGlobal = false } = {}) {
  if (!select) return;
  select.replaceChildren();
  if (followGlobal) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "跟随全局";
    select.append(option);
  }
  for (const group of TIMBRE_GROUPS) {
    const optgroup = document.createElement("optgroup");
    optgroup.label = group.label;
    for (const name of group.ids) {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = TIMBRE_LABELS[name] || name;
      optgroup.append(option);
    }
    select.append(optgroup);
  }
}

/**
 * 最多同时保留几个采样音源在内存里。
 *
 * 上限按本机内存自适应（用户 32GB 机器：内存不是限制，那就全部常驻，换 0 等待切换/播放）：
 *   · 大内存（≥16GB）：最多 96 个音源 / 6 GB，足够把 83 个音源全部留在内存里；
 *   · 小内存：16 个 / 700 MB，超标时连在用的也按最久没用淘汰，避免卡顿/没声。
 * 另外播放/导出各有自己的音色预算（PLAYBACK_MAX_TIMBRES / EXPORT_MAX_TIMBRES），
 * 大内存下同样放开，不再把声部降级成合成音色。
 */
const MAX_LOADED_SAMPLE_BANKS = BIG_MEMORY ? 96 : 16;

/** 更新界面上的「真实音源」状态提示（装没装、加载到百分之几、哪些已就绪）。 */
function updateSampleStatus(message) {
  const element = els.sampleStatus;
  if (!element) return;
  if (message) {
    element.hidden = false;
    element.textContent = message;
    return;
  }
  // 大内存机器正在后台全量预加载：显示进度，让用户知道「切音色 0 等待」正在准备
  if (state.fullBankPreload.running) {
    element.hidden = false;
    element.textContent = `后台预加载真实音源 ${state.fullBankPreload.done}/${state.fullBankPreload.total}…`
      + `（内存充足：加载完后切音色/点播放都不用等）`;
    return;
  }
  // 换音色后后台正在加载：明确告诉用户「正在准备」，不用傻等或反复点播放。
  if (state.sampleLoading.size) {
    const names = [...state.sampleLoading.keys()].map((name) => TIMBRE_LABELS[name] || name);
    element.hidden = false;
    element.textContent = `正在后台加载音源：${names.join("、")}…（加载完点播放直接是真实音色）`;
    return;
  }
  if (!state.sampleManifest) {
    element.hidden = true;
    return;
  }
  const ready = [...state.sampleBanks.entries()].map(([name]) => TIMBRE_LABELS[name] || name);
  element.hidden = false;
  if (!ready.length) {
    element.textContent = "真实音源已安装（选中后自动加载）";
    return;
  }
  // 大内存机器会把 83 个音源全预加载好：状态栏只显示「已就绪 N 种」，不刷屏
  const shown = ready.length > 6 ? [...ready.slice(0, 6), `…等 ${ready.length} 种`] : ready;
  element.textContent = `真实音源已就绪：${shown.join("、")}`;
}

/**
 * 确保某个采样音源已加载（同一个音源只会加载一次）。
 * 没安装、加载失败都只返回 null，不抛错：调用方会自动退回合成音色，保证"总有声音"。
 */
/** 某个音色在当前乐谱里要用到的音高（给「按需加载音源」用）。 */
let fullBankPreloadTimer = null;
/**
 * 大内存机器：后台把清单里的全部音源逐个解码进内存。
 *
 * 用户有 32GB 内存、明确要求「内存不是限制，只要够快够流畅」。
 * 83 个音源全部常驻约 2.5–4 GB，换来的是：
 *   · 切换音色 0 等待（不用再等 0.3–2 秒解码）；
 *   · 点播放 0 等待（音源早就在内存里）；
 *   · 导出前也不用现加载音源。
 * 播放/导出/识别进行中会自动暂停，避免抢 CPU；每次加载之间也留一点间隔，不阻塞界面。
 */
function scheduleFullBankPreload() {
  if (!BIG_MEMORY || !fullBankPreloadEnabled()) return;
  if (fullBankPreloadTimer) clearTimeout(fullBankPreloadTimer);
  fullBankPreloadTimer = setTimeout(() => {
    fullBankPreloadTimer = null;
    runFullBankPreload().catch((error) => console.info("后台预加载音源失败（不影响使用）", error));
  }, 6000);
}

async function runFullBankPreload() {
  if (!state.sampleManifest || state.fullBankPreload.running) return;
  const names = Object.keys(state.sampleManifest.banks || {});
  if (!names.length) return;
  state.fullBankPreload = { done: 0, total: names.length, running: true };
  for (const name of names) {
    // 播放/导出/识别时先不抢资源（它们结束后自动继续）
    while (state.isPlaying || state.isExporting || state.isRecognizing) {
      if (!state.fullBankPreload.running) return;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    if (state.sampleBanks.has(name)) {
      state.fullBankPreload.done += 1;
      updateSampleStatus();
      continue;
    }
    try {
      await ensureSampleBank(name, { reason: "preload-all" });
    } catch {
      // 单个音源失败不影响其它音源
    }
    state.fullBankPreload.done += 1;
    updateSampleStatus();
    // 每个音源之间让一下：解码是异步的，这里只避免连续网络/解码把首屏拖慢
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  state.fullBankPreload.running = false;
  updateSampleStatus();
  console.info(`[音源] 后台预加载完成：${names.length} 个音源已全部在内存里（内存充足模式）`);
}

function midisForTimbre(timbre, notes = null) {
  const wanted = new Set();
  const source = notes || state.notes;
  for (const note of source) {
    if (!Number.isFinite(note.midi)) continue;
    if (timbreForPart(voiceIdentity(note)) !== timbre) continue;
    wanted.add(Math.round(note.midi));
  }
  return wanted;
}

/** 一个已加载音源占多少 MB（用于内存预算淘汰）。 */
function sampleBankMb(bank) {
  let bytes = 0;
  for (const layer of bank.layers || []) {
    for (const sample of layer.samples || []) {
      if (sample.buffer) bytes += sample.buffer.length * 4;
    }
  }
  return bytes / (1024 * 1024);
}

/**
 * 音源内存缓存淘汰（带硬上限）。
 *
 * 规则：正在加载的 + 当前乐谱用到的音色优先保留；但个数和总内存有**硬上限**，
 * 超标时连在用的音源也按「最久没用」淘汰——宁可下次播放某个声部退回合成音色，
 * 也不能让几十种真实音色把浏览器内存撑爆（实测那会直接卡顿/没声）。
 */
const SAMPLE_BANK_MEMORY_BUDGET_MB = BIG_MEMORY ? 6144 : 700;
function pruneSampleBanks(keepName) {
  const inUse = new Set();
  for (const key of new Set(state.notes.map((note) => voiceIdentity(note)))) {
    const timbre = timbreForPart(key);
    if (isSampledTimbre(timbre)) inUse.add(timbre);
  }
  let totalMb = 0;
  for (const name of state.sampleOrder) {
    const bank = state.sampleBanks.get(name);
    if (bank) totalMb += sampleBankMb(bank);
  }
  const overLimit = () => state.sampleBanks.size > MAX_LOADED_SAMPLE_BANKS
    || totalMb > SAMPLE_BANK_MEMORY_BUDGET_MB;
  if (!overLimit()) return;
  // 第一轮：先淘汰「当前乐谱没用到」的（最久没用优先）
  for (const name of state.sampleOrder.slice()) {
    if (!overLimit()) break;
    if (name === keepName || inUse.has(name)) continue;
    const bank = state.sampleBanks.get(name);
    if (bank) totalMb -= sampleBankMb(bank);
    state.sampleBanks.delete(name);
    state.sampleOrder = state.sampleOrder.filter((item) => item !== name);
  }
  // 第二轮：还超标就淘汰在用的里最久没用的（硬上限，防止内存爆炸）
  for (const name of state.sampleOrder.slice()) {
    if (!overLimit()) break;
    if (name === keepName) continue;
    const bank = state.sampleBanks.get(name);
    if (bank) totalMb -= sampleBankMb(bank);
    state.sampleBanks.delete(name);
    state.sampleOrder = state.sampleOrder.filter((item) => item !== name);
  }
}

/**
 * 一次演奏最多同时用几种不同的真实采样音色。
 *
 * 用户实测给 74 个声部各配一种真实乐器：74 个音源约 2 GB+ 解码音频，
 * 播放时既有内存压力、又要同时调和几十个采样器——这是「卡顿/放到一半没声」的根源之一。
 * 大内存（≥16GB）机器上放开到 83 种（全部真实音色，不降级）；小内存仍只保留 12 种。
 */
const PLAYBACK_MAX_TIMBRES = BIG_MEMORY ? 83 : 12;

/**
 * 规划这次演奏每个声部到底用哪种音色。
 *
 * 返回的 partTimbre 直接给 playTone 当音色覆盖：被「音色预算」挤掉的声部
 * 映射到同类合成音色（例如真实二胡 → 合成弦乐），保证一定有声、也不占音源内存。
 */
function buildPlaybackTimbrePlan(notes = null) {
  const source = notes || getPlaybackNotes();
  const perPart = new Map();
  const counts = new Map();
  for (const note of source) {
    if (!Number.isFinite(note.midi)) continue;
    const key = voiceIdentity(note);
    if (!perPart.has(key)) perPart.set(key, timbreForPart(key));
    const timbre = perPart.get(key);
    counts.set(timbre, (counts.get(timbre) || 0) + 1);
  }
  const sampled = [...counts.entries()]
    .filter(([timbre]) => isSampledTimbre(timbre))
    .sort((left, right) => right[1] - left[1]);
  const keep = new Set(sampled.slice(0, PLAYBACK_MAX_TIMBRES).map(([timbre]) => timbre));
  const partTimbre = new Map();
  const degraded = new Set();
  for (const [key, timbre] of perPart) {
    if (isSampledTimbre(timbre) && !keep.has(timbre)) {
      degraded.add(timbre);
      partTimbre.set(key, SAMPLED_TIMBRES[timbre].fallback);
    } else {
      partTimbre.set(key, timbre);
    }
  }
  return { partTimbre, keep, degraded, sampledCount: sampled.length };
}

/**
 * 点「试听」前，把这次演奏要用到的采样音源都加载好（并行，最多 3 路）。
 *
 * 为什么要等：以前播放开始得太早，音源还没解码完的音会退回合成音色——
 * 用户听感就是「音源加载跟不上演奏」。现在先把要用的加载完（正常情况已在后台预加载好，
 * 命中缓存时是 0 毫秒），再开始调度；加载时间用进度条如实显示。
 */
async function ensurePlaybackTimbres(onStatus, timbrePlan = null) {
  const plan = timbrePlan || buildPlaybackTimbrePlan();
  const needed = new Map();
  for (const note of getPlaybackNotes()) {
    if (!Number.isFinite(note.midi)) continue;
    const timbre = plan.partTimbre.get(voiceIdentity(note));
    if (!timbre || !isSampledTimbre(timbre)) continue;
    if (!needed.has(timbre)) needed.set(timbre, new Set());
    needed.get(timbre).add(Math.round(note.midi));
  }
  const pending = [];
  for (const [timbre, midis] of needed) {
    const bank = state.sampleBanks.get(timbre);
    if (bank && bank.ready) continue;
    pending.push([timbre, midis]);
  }
  if (plan.degraded.size) {
    showToast(`这次演奏用到 ${plan.sampledCount} 种不同的真实音色，为保证流畅只加载最重要的 `
      + `${PLAYBACK_MAX_TIMBRES} 种；其余声部暂时用合成音色（声音还在，避免卡顿/没声；导出仍按原音色）。`);
  }
  if (!pending.length) return;
  // 并行加载 3 路：以前 14 种音色串行要 7 秒以上，用户点播放会以为死机。
  let next = 0;
  const total = pending.length;
  const worker = async () => {
    while (next < pending.length) {
      const slot = next;
      next += 1;
      const [timbre, midis] = pending[slot];
      if (onStatus) onStatus(timbre, slot, total);
      try {
        await ensureSampleBank(timbre, { midis, reason: "play" });
      } catch (error) {
        console.info("音源加载失败，这几个声部会用合成音色", error);
      }
    }
  };
  // 大内存机器上并行度开大：74 种音色冷启动也只要几秒（小机器保守用 3 路，避免网络/解码抢 CPU）
  const loadParallel = BIG_MEMORY ? 8 : 3;
  await Promise.all(Array.from({ length: Math.min(loadParallel, total) }, () => worker()));
}

/**
 * 切换音色后立刻在后台把「这个音色在这份乐谱里要用到的采样」加载好。
 *
 * 为什么值得：采样音源第一次加载要解码几十~一百多个音频文件（0.3–1.5 秒）。
 * 以前要等用户点播放、或播放前才串行等待，听感上就成了「音源加载跟不上演奏」。
 * 现在一换音色（全局或逐声部）就开始加载，用户看一眼谱面再点播放时通常已经就绪（命中缓存 0 毫秒）。
 *
 * 「重复出现的声部只加载一次」：
 *   · 音高按「全谱用这个音色的所有声部」的并集算（不是每个声部各加载一遍）；
 *   · 同一音源的并发调用由 ensureSampleBank 的 sampleLoading 合并成同一个加载 Promise，
 *     几个声部同时切到同一音源、或复制声部后马上播放，都不会解码第二遍。
 *
 * @param {string} timbre 音色名（采样音源）
 * @param {{reason?: string, force?: boolean}} options
 * @returns {Promise<{bank: object|null, skipped: boolean}>}
 *          skipped=true 表示「还没有谱面，先不加载」（等 commitScore 或点播放时再按需加载）。
 */
function preloadTimbreBank(timbre, options = {}) {
  if (!isSampledTimbre(timbre)) return Promise.resolve({ bank: null, skipped: true });
  const loaded = state.sampleBanks.get(timbre);
  if (loaded && loaded.ready) return Promise.resolve({ bank: loaded, skipped: false });
  const midis = midisForTimbre(timbre);
  // 没有谱面时先不加载：整库要 1 秒以上，而且用户这时点了播放也没有音符可弹。
  if (!midis.size && !options.force) return Promise.resolve({ bank: null, skipped: true });
  return ensureSampleBank(timbre, { midis, reason: options.reason || "switch" })
    .then((bank) => ({ bank, skipped: false }));
}

function ensureSampleBank(name, options = {}) {
  if (!isSampledTimbre(name)) return Promise.resolve(null);
  const midis = options.midis instanceof Set ? options.midis : null;
  const reason = options.reason || "play";
  if (state.sampleBanks.has(name)) return Promise.resolve(state.sampleBanks.get(name));
  if (state.sampleLoading.has(name)) return state.sampleLoading.get(name);
  const promise = (async () => {
    if (!state.sampleManifest) state.sampleManifest = await fetchSampleManifest();
    if (!state.sampleManifest || !state.sampleManifest.banks[name]) {
      updateSampleStatus();
      return null;
    }
    updateSampleStatus(`正在加载${TIMBRE_LABELS[name] || name}…`);
    let shownPercent = 0;
    const loadedAt = performance.now();
    const bank = await loadSampleBank(state.sampleManifest, name, {
      neededMidis: midis,
      onProgress: ({ done, total }) => {
        const percent = Math.round((done / Math.max(1, total)) * 100);
        if (percent - shownPercent >= 20) {
          shownPercent = percent;
          updateSampleStatus(`正在加载${TIMBRE_LABELS[name] || name} ${percent}%…`);
        }
      },
    });
    if (bank) {
      bank.ready = true;
      state.sampleBanks.set(name, bank);
      state.sampleOrder = state.sampleOrder.filter((item) => item !== name);
      state.sampleOrder.push(name);
      // 淘汰交给 pruneSampleBanks：当前乐谱用到的音色不淘汰，其余按内存预算淘汰
      pruneSampleBanks(name);
      const loadMs = Math.round(performance.now() - loadedAt);
      const detail = {
        timbre: name,
        ms: loadMs,
        samples: bank.loadedMidis ? bank.loadedMidis.size : null,
        partial: Boolean(bank.partial),
        neededMidis: midis ? midis.size : 0,
        bankMb: Math.round(sampleBankMb(bank)),
        cachedBanks: state.sampleBanks.size,
        // 为什么要记：用户按「换音色 / 导入后预加载 / 点播放 / 导出」不同路径触发加载，
        // 排查时能看出是哪一步在等音源（本机日志不联网、不收集乐谱内容）。
        reason,
      };
      state.bankLoadLog.push({ ...detail, at: Date.now() });
      if (state.bankLoadLog.length > 60) state.bankLoadLog.splice(0, state.bankLoadLog.length - 60);
      reportUiPerf("bank-load", detail);
      // 只有这个音源还在用（全局选中或某个声部选中）才提示，避免快速连换音色时提示刷屏。
      const stillWanted = state.timbre === name
        || [...state.partTimbres.values()].some((chosen) => chosen === name);
      if (loadMs > 400 && stillWanted) showToast(`${TIMBRE_LABELS[name] || name}已加载完成。`);
    }
    // 先撤掉「加载中」标记，下面的 updateSampleStatus 才会显示「已就绪」而不是还在加载。
    state.sampleLoading.delete(name);
    updateSampleStatus();
    return bank;
  })().catch((error) => {
    console.info("采样音源加载失败，已退回合成音色：", error);
    updateSampleStatus("真实音源加载失败（已自动退回合成音色）");
    return null;
  }).finally(() => state.sampleLoading.delete(name));
  state.sampleLoading.set(name, promise);
  return promise;
}

/**
 * 播放一个「采样音源」音符。
 *
 * 和合成音色的区别：音高靠 playbackRate 变速（样本每 3 个半音一个）、力度靠分层 + 增益；
 * 钢琴样本自带衰减，所以只需要在松键处做制音淡出；人声/弦乐是持续音，
 * 长音用样本里的零交叉循环点撑住（实测循环接缝无爆音）。
 */
/**
 * 采样音源的全局响度配平系数（1 = 保持原样）。
 *
 * 标定方法：在浏览器里用 OfflineAudioContext 渲染同一个 C4 长音，
 * 量测峰值/RMS，按「目标峰值 0.16」反推。实测（2026-10-19，本机 67 种音源）：
 *   真实钢琴 0.25、真实弦乐 0.11、真实合唱 0.13、二胡 0.069、木琴 0.06……
 *
 * 表里没列到的音源用 1（不配平）；用户仍可用「声部音量滑条」再微调。
 */
const BANK_LEVEL = {
  accordion_real: 1.068,    // group-peak
  acoustic_bass_real: 1.271,    // group-peak
  alto_sax_real: 1.343,    // group-peak
  banjo_real: 1.466,    // group-peak
  baritone_sax_real: 1.314,    // group-peak
  bassoon_real: 1.255,    // group-peak
  brass_section_real: 1.29,    // group-peak
  celesta_real: 1.241,    // group-peak
  cello_real: 1.489,    // group-peak
  choir_female: 1.444,    // group-peak
  choir_male: 1.142,    // group-peak
  choir_real: 1.406,    // measured-peak
  church_organ_real: 1.408,    // group-peak
  clarinet_real: 1.364,    // group-peak
  contrabass_real: 1.704,    // group-peak
  dizi_real: 1.445,    // group-peak
  electric_bass_real: 1.129,    // group-peak
  electric_guitar_real: 1.288,    // group-peak
  electric_piano_real: 0.916,    // group-peak
  english_horn_real: 1.378,    // group-peak
  erhu_real: 1.424,    // measured-peak
  zhonghu_real: 1.526,    // browser RMS (近似中提琴)
  gaohu_real: 1.47,    // browser RMS (近似小提琴)
  flute_real: 1.475,    // group-peak
  french_horn_real: 1.221,    // group-peak
  horn_real: 1.11,  // 与 french_horn_real 同用 french_horn 样本（manifest 有登记，SAMPLED_TIMBRES 未注册）
  fretless_bass_real: 1.182,    // group-peak
  glockenspiel_real: 1.457,    // group-peak
  guzheng_real: 1.397,    // group-peak
  zhongruan_real: 2.505,     // 浏览器实测 RMS 0.104 → 统一到 0.24（近似尼龙弦吉他）
  daruan_real: 0.96,    // browser RMS (近似原声贝斯)
  liuqin_real: 2.52,     // 浏览器实测 RMS 0.177 → 统一到 0.24（近似钢弦吉他）
  guanzi_real: 1.618,    // browser RMS (近似唢呐)
  xun_real: 1.468,    // browser RMS (近似陶笛)
  qudi_real: 1.458,    // browser RMS (近似长笛)
  yunluo_real: 0.957,    // browser RMS (近似管钟)
  pengling_real: 3.869,    // 浏览器实测 RMS 0.0276
  muyu_real: 4.5,    // 已换成 VCSL Cajon hit3 三层（原 Woodblock 电平过低）；实测 RMS 0.1248，与其它打击乐齐平
  xiaoluo_real: 1.206,    // 浏览器实测 RMS 0.0183
  daluo_real: 0.89,    // 浏览器实测 RMS 0.0201
  bo_real: 1.553,    // 浏览器实测 RMS 0.0548（原 2.6 偏响 3 倍）
  paigu_real: 3.043,    // 浏览器实测 RMS 0.0196
  harp_real: 1.239,    // group-peak
  harpsichord_real: 1.032,    // group-peak
  kalimba_real: 1.616,    // group-peak
  koto_real: 2.069,    // group-peak
  marimba_real: 1.45,  // group-peak
  nylon_guitar_real: 2.912,     // 浏览器实测 RMS 0.090 → 统一到 0.24（Meta Nylon 录音较轻）  // group-peak
  oboe_real: 1.501,    // group-peak
  ocarina_real: 1.439,    // group-peak
  pad_real: 1.449,    // group-peak
  pan_flute_real: 1.363,    // group-peak
  piano_real: 0.335,     // 浏览器实测 RMS 0.476 → 统一到 0.24（峰值 0.39，不削波）  // measured-peak
  piccolo_real: 1.418,    // group-peak
  pipa_real: 1.702,    // group-peak
  pizzicato_real: 1.716,    // group-peak
  recorder_real: 1.396,    // group-peak
  shakuhachi_real: 1.368,    // group-peak
  shamisen_real: 1.508,    // group-peak
  sheng_real: 1.51,    // group-peak
  sitar_real: 1.348,    // group-peak
  soprano_sax_real: 1.427,    // group-peak
  steel_drums_real: 1.189,    // group-peak
  steel_guitar_real: 2.437,     // 浏览器实测 RMS 0.169 → 统一到 0.24  // group-peak
  strings_real: 1.428,    // measured-peak
  suona_real: 1.605,    // group-peak
  synth_choir_real: 1.362,    // group-peak
  synth_lead_real: 1.335,    // group-peak
  tenor_sax_real: 1.278,    // group-peak
  timpani_real: 1.191,    // group-peak
  tremolo_real: 1.329,    // group-peak
  trombone_real: 1.227,    // group-peak
  trumpet_real: 1.219,    // group-peak
  tuba_real: 1.188,    // group-peak
  tubular_bells_real: 1.304,    // group-peak
  vibraphone_real: 1.039,    // group-peak
  viola_real: 1.403,    // group-peak
  violin_real: 1.395,    // group-peak
  voice_oohs_real: 1.321,    // group-peak
  whistle_real: 1.276,    // group-peak
  xiao_real: 1.338,    // group-peak
  xylophone_real: 1.609,    // group-peak
  yangqin_real: 1.827,    // group-peak
};

/** 某个 bank 的响度配平系数（没标定的用 1）。 */
function bankLevelFor(bank) {
  const name = bank && bank.name;
  return BANK_LEVEL[name] || 1;
}

function playSampledTone(timbre, bank, midi, startAt, duration, peak, destination) {
  const audio = state.audio;
  const human = humanize(peak);
  const at = Math.max(audio.currentTime + 0.001, startAt + human.offset * 0.5);
  const held = Math.max(0.06, duration);
  const target = destination || masterChain();
  // gainForDynamics 给的是 0.05–0.3：归一化成 0–1 当作"力度"。
  const velocity = Math.min(1, Math.max(0, (peak - 0.05) / 0.25));
  const found = lookupSample(bank, midi, velocity);
  if (!found) return false;
  const { sample, layer, playbackRate } = found;
  // 响度标定：FluidR3/Salamander 的 mp3 录得很轻（原始 RMS 只有 0.01 左右），
  // 直接乘 peak 会小 10 倍以上；这里按每层样本的实测 RMS 反推增益，做成和合成音色一样响。
  // 再叠一个表情系数（pp 0.55 → ff 1.25），让强弱记号仍然听得出来。
  const expression = bank.continuous ? 0.62 + 0.62 * velocity : 0.8 + 0.45 * velocity;
  const layerRms = Math.max(0.0008, layer.medianRms || 0.01);
  const sampleTrim = sample.trim || 1;
  // 响度配平分两步，缺一不可：
  // 1) layerRms 归一（原有）：抹平「同一乐器不同音区」的音量差；
  // 2) bank 归一（新增）：抹平「乐器之间」的录音电平差。
  //    实测同力度峰值：真实钢琴 0.25、真实弦乐 0.11、二胡 0.069 —— 相差 3.6 倍，
  //    用户听到的就是「钢琴很响、二胡几乎听不见」。只用固定增益表抹不平
  //    （二胡要 2.3 倍才够，那样噪声也被放大），所以按每个 bank 加载时实测的
  //    响度归一到 SAMPLED_TARGET_RMS，再用 BANK_LEVEL 做 final polish。
  const bankLevel = bankLevelFor(bank);
  const observedRms = Math.max(bank.oneShot ? 0.00001 : 0.0008, bank.observedRms || layerRms);
  const bankNorm = SAMPLED_TARGET_RMS / observedRms;
  const normalizedGain = bank.oneShot
    // 单次敲击按整段采样的观测 RMS 做一次归一；不再重复套用音区层归一，
    // 否则长尾锣声会被额外放大。力度层之间保留原录音的相对强弱。
    ? SAMPLED_TARGET_RMS * peak * expression * sampleTrim * bankLevel / observedRms
    : peak * expression * sampleTrim * Math.min(3, bankNorm) * bankLevel
      * (SAMPLED_TARGET_RMS / layerRms) / SAMPLED_TARGET_RMS * 0.62;
  // 防削波交给 masterChain 的 tanh 软限幅器（见 softClipCurve），这里不再砍增益。
  // 为什么去掉旧写法 Math.min(normalizedGain, 0.85/peak)：
  //   Meta Nylon / 中阮的样本录音电平只有钢琴的 1/3.6，砍到上限后输出 RMS 只有 0.067，
  //   系数从 1.158 调到 3.089 输出几乎不变 —— 响度永远拉不平（实测）。
  //   软限幅允许给足增益，再把峰值压到安全范围，响度和不削波两件事都能满足。
  const gainValue = normalizedGain;
  const source = audio.createBufferSource();
  source.buffer = sample.buffer;
  source.playbackRate.value = bank.oneShot
    ? playbackRate
    : playbackRate * (1 + (human.detune / 1200) * 0.5);
  if (bank.continuous && sample.loopStart && sample.loopEnd) {
    source.loop = true;
    source.loopStart = sample.loopStart;
    source.loopEnd = sample.loopEnd;
  }
  const release = bank.continuous ? 0.24 : pianoDamperSeconds(midi);
  const tEnd = at + held;
  const envelope = audio.createGain();
  envelope.gain.setValueAtTime(0.0001, at);
  envelope.gain.linearRampToValueAtTime(gainValue, at + 0.004);
  source.connect(envelope).connect(target);
  source.start(at);
  if (bank.oneShot) {
    // 敲击类音色按录音自身的衰减自然结束；短音符也不截断铃、锣、钹的尾音。
    registerVoice([source], [source, envelope]);
    return true;
  }
  envelope.gain.setValueAtTime(gainValue, tEnd);
  envelope.gain.exponentialRampToValueAtTime(0.0001, tEnd + release);
  source.stop(tEnd + release + 0.03);
  registerVoice([source], [source, envelope]);
  return true;
}

/** 某个声部该用哪种音色：声部单独选过就用它自己的，否则跟随全局音色。 */
/**
 * 声部 → 音色 的缓存。
 *
 * 为什么需要：8419 个音符的谱，播放时每个音都要问一次"这个声部用什么音色"，
 * 而答案在播放期间是稳定的。缓存后每个音少一次 Map 查找 + 字符串判断。
 * 任何会改变音色的操作（换全局音色、逐声部音色、识别新谱）都要调用 clearTimbreCache()。
 */
const timbreCache = new Map();
function clearTimbreCache() {
  timbreCache.clear();
}

function timbreForPart(partKey) {
  // 缓存 key 必须带上全局音色：结果依赖「逐声部覆盖 ?? 全局音色」，
  // 只用 partKey 做 key 时，改了全局音色仍会命中最开始的旧结果
  // （实测会让 e2e 里连续切换音色全部退化成第一个音色）。
  const cacheKey = String(state.timbre) + "\u0000" + String(partKey);
  const cached = timbreCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const resolved = resolveTimbreForPart(partKey);
  timbreCache.set(cacheKey, resolved);
  return resolved;
}

function resolveTimbreForPart(partKey) {
  if (partKey) {
    const chosen = state.partTimbres.get(String(partKey));
    if (chosen && TIMBRE_LABELS[chosen]) return chosen;
  }
  return TIMBRE_LABELS[state.timbre] ? state.timbre : "piano";
}

/** 把一个音符交给对应「合成器」；合成失败时退回电子琴，保证总有声音。 */
function playSynthTone(chosen, midi, startAt, duration, peak, destination, partKey) {
  // 响度配平：锯齿波人声比钢琴响约 2 倍，不配平的话切换音色会突然变响。
  const balanced = peak * (TIMBRE_GAIN[chosen] || 1);
  try {
    if (chosen === "choir") {
      // 不同声部唱不同元音，合在一起更像「一群人」而不是「一个人叠了几遍」。
      playChoirTone(midi, startAt, duration, balanced, destination, vowelForPart(partKey));
      return;
    }
    if (chosen === "choir_female_synth") {
      playChoirTone(midi, startAt, duration, balanced, destination, vowelForPart(partKey), { female: true });
      return;
    }
    if (chosen === "strings") { playStringsTone(midi, startAt, duration, balanced, destination); return; }
    if (chosen === "organ") { playOrganTone(midi, startAt, duration, balanced, destination); return; }
    if (chosen === "soft") { playSoftTone(midi, startAt, duration, balanced, destination); return; }
    playPianoTone(midi, startAt, duration, balanced, destination);
  } catch (error) {
    console.info("这个音合成失败，已退回电子琴音色。", error);
    playSoftTone(midi, startAt, duration, balanced, destination);
  }
}

/** 按声部音色把一个音符交给对应音源（采样优先、没装/没加载好就用合成音色兜底）。
 *
 * @param {string|null} timbreOverride 指定音色（播放音色预算/导出计划用）；
 *        为空时才按声部当前设置（state.partTimbres → 全局音色）解析。
 */
function playTone(midi, startAt, duration, peak = 0.16, destination = null, partKey = "", timbreOverride = null) {
  if (!state.audio || !Number.isFinite(midi)) return;
  const chosen = timbreOverride || timbreForPart(partKey);
  if (isSampledTimbre(chosen)) {
    const bank = state.sampleBanks.get(chosen);
    if (bank && bank.ready) {
      try {
        if (playSampledTone(chosen, bank, midi, startAt, duration, peak, destination)) return;
      } catch (error) {
        console.info("采样音源播放失败，退回合成音色：", error);
      }
    } else {
      // 第一次用到这个音色：后台开始加载，这一轮先用同类合成音色顶上。
      // 只要求加载「这个音及附近粗网格」，通常几十毫秒就能开始出真实音色（不用等整库）。
      ensureSampleBank(chosen, { midis: new Set([Math.round(midi)]), reason: "tone" });
    }
    playSynthTone(SAMPLED_TIMBRES[chosen].fallback, midi, startAt, duration, peak, destination, partKey);
    return;
  }
  playSynthTone(chosen, midi, startAt, duration, peak, destination, partKey);
}
/**
 * 把 MusicXML 里的速度/力度记号接进播放调度（P1-3）：
 * - 播放起点（offset，选区起点）处生效的速度作为起始速度，之后按 tempoMarks 分段变速；
 * - secondsAtBeat 把"拍位"换算成"秒"；力度记号决定该处起的音量峰值。
 */
function buildPlaybackTimeline(offset) {
  const baseTempo = clampTempo(Number(els.tempoInput.value) || 84);
  const rawTempoMarks = (state.scoreInfo && state.scoreInfo.tempoMarks) || [];
  const rawDynamicsMarks = (state.scoreInfo && state.scoreInfo.dynamicsMarks) || [];
  // 用户手填 BPM 时按「整曲等比缩放」处理：中途变速的比例保留，不会因为改了 BPM 就变匀速。
  const tempoPlan = playbackTempoSegments(rawTempoMarks, {
    offset,
    userBpm: baseTempo,
    detectedBpm: state.scoreInfo ? state.scoreInfo.tempo : null,
  });
  let startTempo = tempoPlan.startBpm;
  const segments = [];
  for (const segment of tempoPlan.segments) {
    if (segments.length && Math.abs(segments[segments.length - 1].bpm - segment.bpm) < 0.01) continue;
    segments.push({ beat: segment.beat, bpm: segment.bpm });
  }
  const dynamics = rawDynamicsMarks
    .map((mark) => ({ beat: Number(mark.beat) || 0, value: Number(mark.dynamics) }))
    .filter((mark) => Number.isFinite(mark.value))
    .sort((a, b) => a.beat - b.beat);
  let startDynamics = null;
  for (const mark of dynamics) if (mark.beat <= offset) startDynamics = mark.value;

  const secondsAtBeat = (beatInTimeline) => {
    let seconds = 0, previous = 0, bpm = startTempo;
    for (const segment of segments) {
      if (segment.beat >= beatInTimeline) break;
      seconds += (segment.beat - previous) * (60 / bpm);
      previous = segment.beat;
      bpm = segment.bpm;
    }
    seconds += Math.max(0, beatInTimeline - previous) * (60 / bpm);
    return seconds;
  };
  const dynamicsAtBeat = (beatInTimeline) => {
    let value = startDynamics;
    for (const mark of dynamics) {
      if (mark.beat <= offset) continue;
      if (mark.beat - offset > beatInTimeline) break;
      value = mark.value;
    }
    return value;
  };
  return { secondsAtBeat, dynamicsAtBeat };
}
/**
 * 结束播放看门狗，并把这次播放的「健康度」上报到本机性能日志。
 *
 * 为什么值得：用户机器上的「放到一半没声」我们复现不了，但日志能告诉我们
 * 到底发生了多少次「调度掉队」(maxTickGap 很大) 或「音频上下文被挂起」(suspended>0)。
 */
function stopPlaybackWatch(reason) {
  if (state.playbackWatchTimer) {
    clearInterval(state.playbackWatchTimer);
    state.playbackWatchTimer = null;
  }
  const watch = state.playbackWatch;
  if (!watch) return;
  state.playbackWatch = null;
  reportUiPerf("playback", {
    reason,
    parts: state.partsCache ? state.partsCache.length : null,
    notes: state.notes.length,
    durationSeconds: Math.round((performance.now() - watch.startedAt) / 1000),
    maxTickGapMs: Math.round(watch.maxTickGap),
    starved: watch.starved,
    rested: watch.rested || 0,
    suspended: watch.suspended,
    audioState: state.audio ? state.audio.state : null,
    sampleRate: state.audio ? state.audio.sampleRate : null,
  });
}

async function playMelody() {
  // 导出音频期间全局音频状态会被临时切到离线上下文（建音频图用），这时点播放会没声/串音。
  if (state.isExporting) {
    showToast("正在导出音频，等这次导出完成再播放。");
    return;
  }
  const { notes: playbackNotes, offset, finishBeat } = playbackTimeline();
  if (!playbackNotes.length || state.isPlaying) return;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return showToast("当前浏览器不支持音频播放，请使用较新的浏览器。");
  if (!state.audio) state.audio = new AudioContextClass();
  await state.audio.resume();

  // 音色预算：几十个声部各一种真实音色时，只保留最重要的 12 种，其余用合成音色，
  // 避免 74 个音源（约 2 GB+）把内存撑爆——那正是「播放卡顿、放到一半没声」的根因之一。
  const timbrePlan = buildPlaybackTimbrePlan(playbackNotes);
  // 音源没准备好就开播，前几个音会退回合成音色。这里先把这次演奏要用到的加载完
  // （并行 3 路，正常已在后台预加载好，命中时 0 毫秒）。
  if (!state.isPlaying) {
    await ensurePlaybackTimbres((timbre, index, total) => {
      const label = TIMBRE_LABELS[timbre] || timbre;
      els.playLabel.textContent = `载入音源 ${index + 1}/${total} · ${label}`;
      els.scoreHint.textContent = `正在载入音源：${label}（${index + 1}/${total}）…`;
    }, timbrePlan);
    els.playLabel.textContent = "播放全曲";
    if (!getPlaybackNotes().length) return;
  }
  // 清掉上一轮遗留的定时器（包括循环定时器），避免反复试听让定时器数组无界增长。
  for (const timer of state.timers) clearTimeout(timer);
  state.timers = [];
  const tempo = Math.min(320, Math.max(20, Number(els.tempoInput.value) || 84));
  els.tempoInput.value = tempo;

  // ===== 预计算：把「每个音什么时候响、响多久、多大声、走哪条声部总线、用什么音色」都提前算好 =====
  // 以前这些要在每个调度窗口里逐音现算（时间换算/力度查找/声部解析/音色缓存），
  // 十几万音符、每秒几百个音时主线程每轮要花几十毫秒——实测会出现 600ms 的调度掉队。
  // 现在只在开播时算一遍（约 0.1–0.2 秒），之后每轮调度只是「取数组 → 建节点」。
  const eventMap = new Map();
  for (const note of playbackNotes) {
    const onset = Math.max(0, (Number(note.startBeat) || 0) - offset);
    const onsetKey = onset.toFixed(6);
    if (!eventMap.has(onsetKey)) eventMap.set(onsetKey, { id: onsetKey, notes: [], startBeat: onset });
    const event = eventMap.get(onsetKey);
    event.notes.push(note);
    event.startBeat = Math.min(event.startBeat, onset);
  }
  const events = [...eventMap.values()].sort((a, b) => a.startBeat - b.startBeat);
  const timeline = buildPlaybackTimeline(offset);
  // 声部总线提前建好（74 个声部时每个声部要建 1 条 gain+panner，第一次建的总线不能落在调度窗口里）。
  const busByPart = new Map();
  for (const partKey of timbrePlan.partTimbre.keys()) busByPart.set(partKey, partBus(partKey));
  for (const event of events) {
    const onset = Math.max(0, event.startBeat);
    const firstBeats = event.notes[0] ? soundingBeats(event.notes[0]) : 1;
    const eventSeconds = Math.max(0.05, timeline.secondsAtBeat(onset + firstBeats) - timeline.secondsAtBeat(onset));
    const dynamics = gainForDynamics(timeline.dynamicsAtBeat(onset));
    const secondsCache = new Map([[firstBeats, eventSeconds]]);
    event.atSeconds = timeline.secondsAtBeat(event.startBeat);
    event.ids = event.notes.map((note) => note.id);
    event.entries = [];
    for (const note of event.notes) {
      const noteBeats = soundingBeats(note);
      let seconds = secondsCache.get(noteBeats);
      if (seconds === undefined) {
        seconds = Math.max(0.05, timeline.secondsAtBeat(onset + noteBeats) - timeline.secondsAtBeat(onset));
        secondsCache.set(noteBeats, seconds);
      }
      const partKey = voiceIdentity(note);
      // 逐音的力度（p/mf/f、渐强渐弱、重音）优先用识别时算好的 velocity；
      // 没有（例如老识别结果）就沿用整段时间线上的力度。
      const velocity = Number(note.velocity);
      event.entries.push({
        midi: note.midi,
        seconds: seconds * 0.99,     // 留 1% 间隙，连奏段落里不会听成「莫名的停顿」
        peak: Number.isFinite(velocity) ? gainForDynamics(velocity) : dynamics,
        bus: busByPart.get(partKey) || null,
        partKey,
        timbre: timbrePlan.partTimbre.get(partKey) || null,
      });
    }
  }

  // 自适应提前量：每秒音符越多，单轮调度越重（也越容易被 GC/界面操作打断），
  // 就提前更久建节点，用更大的缓冲换「不出现空档」。
  const scoreSeconds = Math.max(1, timeline.secondsAtBeat(finishBeat));
  const notesPerSecond = playbackNotes.length / scoreSeconds;
  const aheadSeconds = notesPerSecond > 120 ? 3.4 : notesPerSecond > 60 ? 2.6 : SCHEDULER.aheadSeconds;
  const tickMs = notesPerSecond > 120 ? 150 : SCHEDULER.tickMs;

  // 诊断：滚动调度进度（调试钩子/性能测试读；每窗口两次赋值，开销可忽略）。
  state.playbackStats = {
    events: events.length, notes: playbackNotes.length, cursor: 0, windows: 0,
    lastAhead: 0, startedAt: performance.now(),
    notesPerSecond: Number(notesPerSecond.toFixed(1)), aheadSeconds, tickMs,
    timbres: timbrePlan.partTimbre.size, degradedTimbres: timbrePlan.degraded.size,
  };
  const headStart = state.audio.currentTime + SCHEDULER.headStartSeconds;
  state.isPlaying = true;
  updatePlaybackControls();

  // ===== 滚动窗口调度（性能关键，别改回"一次性全建"）=====
  // 整曲一次把上千个音符的音频节点全建出来，实测（44 小节 / 1408 音符）主线程卡 820 ms，
  // 并且上千个"还没开始响"的振荡器仍会被音频线程逐个处理，弱机器直接爆音（噼里啪啦）。
  // 现在只提前 aheadSeconds 秒建节点、每 tickMs 毫秒补一次，且所有逐音参数已预计算。
  let cursor = 0;
  // 本轮调度出去的「要一起高亮的音符」：攒起来用**一个** setTimeout 批量高亮。
  // 原实现是每个事件一个 setTimeout（8419 音 → 8419 个定时器），定时器队列本身就会拖慢主线程。
  const pendingHighlights = [];
  const flushHighlights = () => {
    if (!pendingHighlights.length) return;
    const batch = pendingHighlights.splice(0, pendingHighlights.length);
    highlightEvent(batch);
  };
  const scheduleWindow = () => {
    if (!state.isPlaying || !state.audio) return;
    if (state.playbackWatch) {
      const nowMs = performance.now();
      state.playbackWatch.maxTickGap = Math.max(state.playbackWatch.maxTickGap,
        nowMs - state.playbackWatch.lastTickAt);
      state.playbackWatch.lastTickAt = nowMs;
    }
    const horizon = state.audio.currentTime + aheadSeconds;
    let lastHighlightDelay = -1;
    while (cursor < events.length) {
      const event = events[cursor];
      const at = headStart + event.atSeconds;
      if (at > horizon) break;
      cursor += 1;
      for (const entry of event.entries) {
        playTone(entry.midi, at, entry.seconds, entry.peak, entry.bus, entry.partKey, entry.timbre);
      }
      for (const id of event.ids) pendingHighlights.push(id);
      lastHighlightDelay = Math.max(0, (at - state.audio.currentTime) * 1000);
    }
    if (state.playbackStats) {
      state.playbackStats.cursor = cursor;
      state.playbackStats.windows += 1;
      state.playbackStats.lastAhead = Math.max(0, horizon - state.audio.currentTime);
    }
    // 本轮调度出的音一起高亮：只建 1 个定时器（而不是每事件 1 个）。
    if (pendingHighlights.length && lastHighlightDelay >= 0) {
      state.timers.push(setTimeout(flushHighlights, lastHighlightDelay));
    }
    if (cursor >= events.length && state.scheduleTimer) {
      clearInterval(state.scheduleTimer);
      state.scheduleTimer = null;
    }
  };
  scheduleWindow();
  if (cursor < events.length) {
    state.scheduleTimer = setInterval(scheduleWindow, tickMs);
  }

  // ===== 播放看门狗（真机自愈，性能关键但不占什么资源）=====
  // 用户反馈「几十个声部时放到一半直接没声」。常见原因有两个，而且都不是「音符没了」：
  //   1) Windows 上系统音频设备变化/休眠后，AudioContext 会变成 suspended/interrupted，
  //      但界面还在播、音符高亮也在走 —— 听感就是突然没声；
  //   2) 主线程被别的重活（比如刚导入的几万行音符列表、导出）卡住超过 2 秒，
  //      滚动调度掉队，之后没有新音符被排进去。
  // 这里每 700 毫秒自检一次：上下文没在跑就 resume；音频图里一个活跃源都没有就补一轮调度。
  // 同时把掉队/挂起的次数记进本机性能日志（event=playback），用户下次反馈就有证据。
  //
  // 重要（2026-11-10 修）：谱面本身可能有很长的休止/空白（例如「只有人声」的 MIDI，间奏的伴奏
  // 不在文件里，那几段本来就是静音）。这种「当前没有活跃源、但下一个音还在调度提前量之外」
  // 是正常静音，不能算掉队、更不能弹「音频短暂中断」的提示——否则用户会以为播放坏了。
  const watch = {
    startedAt: performance.now(), lastTickAt: performance.now(),
    maxTickGap: 0, starved: 0, suspended: 0, rested: 0,
  };
  state.playbackWatch = watch;
  if (state.playbackWatchTimer) clearInterval(state.playbackWatchTimer);
  state.playbackWatchTimer = setInterval(() => {
    if (!state.isPlaying || !state.audio) return;
    if (state.audio.state && state.audio.state !== "running") {
      watch.suspended += 1;
      state.audio.resume().catch(() => {});
    }
    // 还在播、但音频图里一个活跃源都没有：先判断这是「谱面休止」还是「调度掉队」。
    //   · 下一个音已经「该排进来了」（提前量减掉一个调度间隔的余量）却还没有源 → 真掉队，补一轮并记一次；
    //   · 否则只是谱面休止（下一个音还远）→ 正常静音，不打扰用户。
    // 注意不能只比「提前量」：调度器每 200ms 才跑一次，休止快结束时会在边界上来回判断，
    // 必须留出调度间隔的余量，否则正常休止结束前会被误算成掉队（实测 65.9 秒处就这样误报过一次）。
    if (state.sources.size === 0 && cursor < events.length) {
      const nextEventAt = headStart + events[cursor].atSeconds;
      const remaining = nextEventAt - state.audio.currentTime;
      if (remaining <= aheadSeconds - 0.3) {
        watch.starved += 1;
        try { scheduleWindow(); } catch (error) { console.info("播放调度补轮失败", error); }
        if (watch.starved === 2) showToast("检测到音频播放掉队，已自动补齐。");
      } else {
        watch.rested += 1;
      }
    }
  }, 700);

  state.timers.push(setTimeout(() => {
    state.isPlaying = false;
    if (state.scheduleTimer) { clearInterval(state.scheduleTimer); state.scheduleTimer = null; }
    stopPlaybackWatch("end");
    highlightEvent(null);
    updatePlaybackControls();
    if (state.loop && getPlaybackNotes().length) playMelody().catch((error) => console.error(error));
  }, (headStart + timeline.secondsAtBeat(finishBeat) - state.audio.currentTime) * 1000 + 160));
}
/**
 * 高亮「正在播放的音符行」。
 *
 * 性能关键：8419 个音符时，每次 querySelectorAll 遍历全部行约 11 ms，
 * 而播放一秒内会调用几十次 → 主线程被占满，听感就是「卡卡的、不流畅」。
 * 改成用渲染时建好的 id→行索引，只处理「上一批要取消的 + 这一批要加的」，
 * 正常情况每次只碰几个 DOM 节点（微秒级）。
 */
function highlightEvent(noteIds) {
  const previous = state.highlightedIds || new Set();
  const next = noteIds === null ? new Set() : new Set(noteIds);
  // 先清掉上一批里"这一批没有"的
  for (const id of previous) {
    if (next.has(id)) continue;
    const row = state.noteRowById && state.noteRowById.get(id);
    if (row) row.classList.remove("is-playing");
  }
  // 再加这一批里"上一批没有"的
  for (const id of next) {
    if (previous.has(id)) continue;
    const row = state.noteRowById && state.noteRowById.get(id);
    if (row) row.classList.add("is-playing");
  }
  state.highlightedIds = next;
}
function stopPlayback() {
  stopPlaybackWatch("stop");
  highlightEvent(null);
  for (const timer of state.timers) clearTimeout(timer);
  state.timers = [];
  if (state.scheduleTimer) { clearInterval(state.scheduleTimer); state.scheduleTimer = null; }
  for (const source of state.sources) {
    try { source.stop(); } catch { /* The note may have just ended. */ }
  }
  state.sources.clear();
  state.isPlaying = false;
  highlightEvent(null);
  updatePlaybackControls();
}
function updatePlaybackControls() {
  updatePlaybackReady();
}
function handleDrop(event) {
  event.preventDefault();
  els.dropzone.classList.remove("is-dragging");
  const file = event.dataTransfer && event.dataTransfer.files[0];
  if (file) loadFile(file);
}
async function goToPdfPage(number) {
  if (!state.pdf) return;
  // 翻页**不清空识别结果、也不停播放**：结果、校对过的音符、声部选择、选区、正在进行的播放
  // 都与「当前显示哪一页」无关；翻页只改谱面显示，并把谱面坐标点按「这一页是不是识别时的那一页」
  // 收起/展开（见 refreshScoreOverlay）。这样边放边翻页跟着看谱才不会被打断。
  const token = state.loadToken;
  await renderPdfPage(number, token);
  if (token !== state.loadToken) return;
  const samePage = state.scorePage !== null && state.scorePage === state.pageNumber;
  els.scoreHint.textContent = state.notes.length
    ? samePage
      ? `识别结果就是这一页（${state.notes.length} 个音符）· 可继续校对、播放或导出`
      : state.scorePage === null
        ? `识别结果是整本乐谱（${state.notes.length} 个音符），可整曲播放/导出；谱面坐标点只对识别的那一页有意义，这里不画点`
        : `识别结果来自第 ${state.scorePage} 页，仍可播放/导出；本页还没识别过，可点「识别乐谱」`
    : "可以开始识别此页";
}
els.fileInput.addEventListener("change", (event) => loadFile(event.target.files[0]));
els.chooseFileButton.addEventListener("click", () => els.fileInput.click());
els.removeFile.addEventListener("click", removeCurrentFile);
els.recognizeButton.addEventListener("click", recognizeScore);
els.jianpuButton.addEventListener("click", recognizeJianpuScore);
els.jianpuAllButton.addEventListener("click", recognizeAllJianpuPages);
els.recognizeAllButton.addEventListener("click", recognizeAllPages);
els.addNoteButton.addEventListener("click", addNote);
if (els.measureJumpButton) els.measureJumpButton.addEventListener("click", () => {
  jumpToMeasureInList(els.measureJumpInput && els.measureJumpInput.value);
});
if (els.measureJumpInput) els.measureJumpInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    jumpToMeasureInList(els.measureJumpInput.value);
  }
});
// 导出音质/速度：默认「自动」（长曲自动切 32kHz），也可手动选 44.1k / 32k / 24k
if (els.exportRateSelect) {
  const saved = exportRateMode();
  els.exportRateSelect.value = EXPORT_RATES[saved] ? saved : saved === "auto" ? "auto" : "auto";
  els.exportRateSelect.addEventListener("change", () => {
    const value = EXPORT_RATE_LABELS[els.exportRateSelect.value] ? els.exportRateSelect.value : "auto";
    saveSettings({ exportRate: value });
    const hints = {
      auto: "导出音质：自动（普通乐谱 44.1kHz；长曲/多声部自动用 32kHz 加速）",
      standard: "导出音质：标准 44.1kHz（音质最好，适合短曲）",
      fast: "导出音质：快速 32kHz（约快 1.5–2 倍，人声/乐器几乎听不出差别）",
      turbo: "导出音质：极速 24kHz（最快，但声音明显偏闷，适合只听音高）",
    };
    showToast(hints[value] + "；下次导出生效。");
  });
}
if (els.addLayerPart) els.addLayerPart.addEventListener("click", addLayerPart);
// 批量复制：份数输入框（记住上次用的份数），一键复制成 N 个新声部
if (els.layerBatchCount) {
  const savedBatch = Math.max(1, Math.min(48, Math.round(Number(loadSettings().layerBatchCount) || 4)));
  els.layerBatchCount.value = String(savedBatch);
  els.layerBatchCount.addEventListener("change", () => {
    const value = Math.max(1, Math.min(48, Math.round(Number(els.layerBatchCount.value)) || 1));
    els.layerBatchCount.value = String(value);
    saveSettings({ layerBatchCount: value });
  });
  els.layerBatchCount.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); addLayerBatch(); }
  });
}
if (els.addLayerBatch) els.addLayerBatch.addEventListener("click", addLayerBatch);
if (els.addLayerEcho) els.addLayerEcho.addEventListener("click", () => addLayerOctave(12));
if (els.addLayerLower) els.addLayerLower.addEventListener("click", () => addLayerOctave(-12));
els.midiButton.addEventListener("click", downloadMidi);
if (els.audioButton) els.audioButton.addEventListener("click", exportAudio);
if (els.exportMusicXmlButton) els.exportMusicXmlButton.addEventListener("click", exportMidiMusicXml);
if (els.exportStaffPdfButton) els.exportStaffPdfButton.addEventListener("click", exportMidiStaffPdf);
if (els.midiGroupingSelect) {
  els.midiGroupingSelect.addEventListener("change", () => {
    reloadMidiGrouping(els.midiGroupingSelect.value);
  });
}
// 听歌制谱：入口只打开文件选择；真正提交在 audioInput 的 change 里。
if (els.audioScoreButton) {
  els.audioScoreButton.addEventListener("click", () => {
    els.audioOptions.hidden = false;
    const engine = state.audioEngine;
    if (engine && !engine.available) {
      showToast(engine.reason || "本机还没安装听歌制谱引擎，请先运行 tools\\install-audio-engine.ps1。");
      refreshAudioEngineStatus();
      return;
    }
    els.audioInput.click();
  });
}
if (els.audioInput) {
  els.audioInput.addEventListener("change", async () => {
    const file = els.audioInput.files && els.audioInput.files[0];
    els.audioInput.value = "";
    if (file) await startAudioScore(file);
  });
}
if (els.audioCancelButton) els.audioCancelButton.addEventListener("click", cancelAudioScore);
els.playButton.addEventListener("click", playMelody);
els.stopButton.addEventListener("click", stopPlayback);
els.canvasWrap.addEventListener("click", focusNearestScoreNote);
els.partSelectAll.addEventListener("click", () => {
  state.selectedParts = null;
  stopPlayback();
  updatePartControls();
});
els.partSelectNone.addEventListener("click", () => {
  state.selectedParts = new Set();
  stopPlayback();
  updatePartControls();
});
els.pianoToggle.addEventListener("change", () => {
  state.includePiano = els.pianoToggle.checked;
  stopPlayback();
  updatePlaybackReady();
});
els.lowConfidenceButton.addEventListener("click", () => {
  state.onlyLowConfidence = !state.onlyLowConfidence;
  els.lowConfidenceButton.classList.toggle("is-active", state.onlyLowConfidence);
  els.lowConfidenceButton.textContent = state.onlyLowConfidence ? "显示全部" : "只看待校对";
  renderNotes();
});
els.loopToggle.addEventListener("change", () => {
  state.loop = els.loopToggle.checked;
  updateSelectionUi();
});
els.clearSelection.addEventListener("click", () => {
  state.selection = null;
  markSelectedRows();
  updateSelectionUi();
});
els.cancelRecognize.addEventListener("click", () => {
  state.cancelRecognize = true;
  els.cancelRecognize.hidden = true;
  els.scoreHint.textContent = "已取消识别";
});
els.transposeInput.addEventListener("change", () => applyTranspose(els.transposeInput.value));
els.resetTranspose.addEventListener("click", () => applyTranspose(0));
// 标题直接可编辑：识别引擎常把谱面编号当成标题，让用户随手改掉。
els.scoreTitle.addEventListener("blur", () => {
  const text = (els.scoreTitle.textContent || "").trim();
  els.scoreTitle.textContent = text || "未命名乐谱";
  if (state.scoreInfo) state.scoreInfo.title = els.scoreTitle.textContent;
});
els.scoreTitle.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  els.scoreTitle.blur();
});
els.prevPage.addEventListener("click", () => goToPdfPage(state.pageNumber - 1));
els.nextPage.addEventListener("click", () => goToPdfPage(state.pageNumber + 1));
els.clefSelect.addEventListener("change", () => { if (state.file && state.recognized) recognizeScore(); });
els.staffSelect.addEventListener("change", () => { if (state.file && state.recognized) recognizeScore(); });
els.dropzone.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") { event.preventDefault(); els.fileInput.click(); }
});
for (const name of ["dragenter", "dragover"]) els.dropzone.addEventListener(name, (event) => {
  event.preventDefault();
  els.dropzone.classList.add("is-dragging");
});
for (const name of ["dragleave", "drop"]) els.dropzone.addEventListener(name, (event) => {
  event.preventDefault();
  els.dropzone.classList.remove("is-dragging");
});
els.dropzone.addEventListener("drop", handleDrop);
els.tempoInput.addEventListener("change", () => {
  const value = Math.min(320, Math.max(20, Number(els.tempoInput.value) || 84));
  const changed = String(value) !== els.tempoInput.dataset.applied;
  els.tempoInput.value = value;
  els.tempoInput.dataset.applied = String(value);
  // 播放调度每次点播放都会重新读这个输入框，所以改完是「下次播放生效」（不是没用的装饰）。
  if (changed && state.notes.length) showToast(`速度设为 ${value} BPM（每分钟 ${value} 个四分音符）；改完再点播放就按新速度演奏。`);
});
// 音色选择：记本地偏好，切换后下次播放生效（不打断正在播放的乐句）。
if (els.timbreSelect) {
  fillTimbreOptions(els.timbreSelect);
  const savedTimbre = loadSettings().timbre;
  if (TIMBRE_LABELS[savedTimbre]) state.timbre = savedTimbre;
  els.timbreSelect.value = state.timbre;
  // 采样音源清单（异步）：装了就自动出现「真实…」音色；用户没手动选过音色时默认用真实钢琴。
  fetchSampleManifest().then((manifest) => {
    state.sampleManifest = manifest;
    updateSampleStatus();
    scheduleFullBankPreload();
    if (manifest && !TIMBRE_LABELS[savedTimbre]) {
      const preferred = manifest.banks.piano_real ? "piano_real" : state.timbre;
      if (isSampledTimbre(preferred)) {
        state.timbre = preferred;
        els.timbreSelect.value = preferred;
      }
    }
  }).catch(() => {});
  if (els.timbreHint) els.timbreHint.textContent = "各声部可单独选";
  els.timbreSelect.addEventListener("change", () => setTimbre(els.timbreSelect.value));
}
document.addEventListener("keydown", (event) => {
  if (event.code !== "Space" || event.repeat || event.target.matches("input, select, textarea, button")) return;
  event.preventDefault();
  if (state.isPlaying) stopPlayback();
  else if (!els.playButton.disabled) playMelody();
});
// 自动化测试用的调试钩子：只有地址里带 ?debug=1 时才挂到 window 上，正常使用完全不受影响。
// （浏览器里 app.js 是 ES module，模块内的 state 外部拿不到，测试需要它来检查音频引擎。）
if (new URLSearchParams(window.location.search).has("debug")) {
  window.__pujian = { state, playTone, setTimbre, masterChain, midiFrequency, timbreForPart, playMelody,
  stopPlayback, prepareAudio, ensureSampleBank, fetchSampleManifest, omrPageBlob,
  renderNotes, highlightEvent, updatePlaybackReady, commitScore, tempoPageBlob, omrPageBlob,
  // 性能基准用：暴露内部函数，测试才能分别量「复制声部 / 切八度 / 导出渲染」各花多久。
  // EXPORT_RENDER 可改（例如 maxChunks = 1 强制整块渲染），用来做分块/整块的逐样本保真比对。
  duplicatePart, duplicatePartMany, addLayerBatch, setPartOctave, refreshScoreOverlay, updatePartControls,
  buildAudioPlan, renderPlanToBuffer, encodeMp3, getPlaybackNotes, playbackTimeline,
  playbackTempoSegments, beatsForNote, voiceIdentity, loadLame, normalizePeak, stereoChannels,
  EXPORT_RENDER, appendPartNoteRows, updatePartPitchRows, makeId, measureIndexForNote,
  encodeMp3WithWorker, normalizeBufferInPlace, scheduleTimbrePreload,
  whenNoteRowsIdle, reportUiPerf, ensurePlaybackTimbres, midisForTimbre,
  preloadTimbreBank, setPartTimbre, exportAudio, buildPlaybackTimbrePlan,
  NOTE_ROW_RENDER_LIMIT, EXPORT_MAX_TIMBRES, MAX_LOADED_SAMPLE_BANKS,
  HARDWARE, BIG_MEMORY, PLAYBACK_MAX_TIMBRES, SAMPLE_BANK_MEMORY_BUDGET_MB,
  EXPORT_RATES, EXPORT_RATE_LABELS, exportRateForPlan, exportRateMode,
  scheduleFullBankPreload, runFullBankPreload,
  // 音源缓存快照：测试用来确认「换音色后已提前加载好」「重复声部只加载一次」「切回来 0 重载」。
  sampleSnapshot: () => ({
    loaded: [...state.sampleBanks.keys()],
    loading: [...state.sampleLoading.keys()],
    ready: [...state.sampleBanks.entries()].filter(([, bank]) => bank && bank.ready).map(([name]) => name),
    loadedMidis: Object.fromEntries([...state.sampleBanks.entries()]
      .map(([name, bank]) => [name, bank && bank.loadedMidis ? bank.loadedMidis.size : 0])),
    loads: state.bankLoadLog.map((item) => ({
      timbre: item.timbre, reason: item.reason, ms: item.ms,
      needed: item.neededMidis, samples: item.samples,
    })),
  }),
  buildVoiceBlock,
  // 听歌制谱：e2e 需要直接调这些函数验证「上传→轮询→结果」链路。
  startAudioScore, cancelAudioScore, refreshAudioEngineStatus, loadAudioScore, pollAudioJob };
}
renderNotes();
refreshEngineStatus();
refreshAudioEngineStatus();

