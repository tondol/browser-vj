import { CHANNEL_NAME, type DeckId, type VjMessage } from "./protocol";
import { colorFilterCss, createColorFilters, NEUTRAL_GAIN, type RgbGain } from "./color";

const DRIFT_HARD_SEEK_SEC = 0.5;
const DRIFT_CHASE_SEC = 0.02;
const DRIFT_PAUSED_SEC = 0.05;
const CHASE_RATE = 0.05;

const channel = new BroadcastChannel(CHANNEL_NAME);

const videos: Record<DeckId, HTMLVideoElement> = {
  a: document.getElementById("video-a") as HTMLVideoElement,
  b: document.getElementById("video-b") as HTMLVideoElement,
};
videos.b.style.opacity = "0";

// --- RGB ゲイン ---
const colorGains: Record<DeckId, RgbGain> = { a: { ...NEUTRAL_GAIN }, b: { ...NEUTRAL_GAIN } };
const updateColorFilter = createColorFilters();

function setColor(deck: DeckId, gain: RgbGain): void {
  colorGains[deck] = gain;
  updateColorFilter(deck, gain);
  videos[deck].style.filter = colorFilterCss(deck, gain);
}

// --- グリッチエフェクト ---
let glitchEnabled = false;
let glitchIntensity = 0.5;
let faderValue = 0;
let glitchAnimId = 0;

const glitchCanvas = document.getElementById("glitch-canvas") as HTMLCanvasElement;
const glitchCtx = glitchCanvas.getContext("2d")!;
const compCanvas = document.createElement("canvas");
const compCtx = compCanvas.getContext("2d")!;
const sliceCanvas = document.createElement("canvas");
const sliceCtx = sliceCanvas.getContext("2d")!;
const channelCanvas = document.createElement("canvas");
const channelCtx = channelCanvas.getContext("2d")!;

// 毎フレーム全画面を何度も描き直すので、内部解像度は上限を設けて負荷を抑える
// 表示サイズへの拡大は CSS（width/height:100%）に任せる
const GLITCH_MAX_WIDTH = 1280;

function resizeGlitchCanvases(): void {
  const cw = glitchCanvas.clientWidth || 1;
  const ch = glitchCanvas.clientHeight || 1;
  const scale = Math.min(1, GLITCH_MAX_WIDTH / cw);
  const w = Math.max(1, Math.round(cw * scale));
  const h = Math.max(1, Math.round(ch * scale));
  for (const c of [glitchCanvas, compCanvas, sliceCanvas, channelCanvas]) {
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
  }
}

// video 要素の object-fit: contain と同じ配置で描き、グリッチ ON/OFF で映像が歪まないようにする
// RGB ゲインも video 要素と同じ SVG フィルタで掛ける
function drawContain(
  ctx: CanvasRenderingContext2D,
  deck: DeckId,
  w: number,
  h: number,
): void {
  const video = videos[deck];
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (vw === 0 || vh === 0) return;
  const scale = Math.min(w / vw, h / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  ctx.filter = colorFilterCss(deck, colorGains[deck]);
  ctx.drawImage(video, (w - dw) / 2, (h - dh) / 2, dw, dh);
  ctx.filter = "none";
}

function setGlitch(enabled: boolean, intensity: number): void {
  glitchEnabled = enabled;
  glitchIntensity = intensity;
  glitchCanvas.hidden = !enabled;
  if (enabled) {
    resizeGlitchCanvases();
    cancelAnimationFrame(glitchAnimId);
    glitchAnimId = requestAnimationFrame(renderGlitch);
  } else {
    cancelAnimationFrame(glitchAnimId);
  }
}

function renderGlitch(): void {
  if (!glitchEnabled) return;
  resizeGlitchCanvases();

  const w = glitchCanvas.width;
  const h = glitchCanvas.height;
  if (w === 0 || h === 0) {
    glitchAnimId = requestAnimationFrame(renderGlitch);
    return;
  }

  // Phase 1: B レイヤーを channelCanvas に描画し、A の上に fader alpha で合成
  channelCtx.globalCompositeOperation = "source-over";
  channelCtx.globalAlpha = 1;
  channelCtx.fillStyle = "#000";
  channelCtx.fillRect(0, 0, w, h);
  drawContain(channelCtx, "b", w, h);

  compCtx.globalCompositeOperation = "source-over";
  compCtx.globalAlpha = 1;
  compCtx.fillStyle = "#000";
  compCtx.fillRect(0, 0, w, h);
  drawContain(compCtx, "a", w, h);
  compCtx.globalAlpha = faderValue;
  compCtx.drawImage(channelCanvas, 0, 0);
  compCtx.globalAlpha = 1;

  // Phase 2: 水平スライスのずらし（ディスプレイスメント）
  sliceCtx.globalCompositeOperation = "source-over";
  sliceCtx.globalAlpha = 1;
  sliceCtx.drawImage(compCanvas, 0, 0);
  const maxShift = Math.round(w * 0.08 * glitchIntensity);
  const numBlocks = Math.floor(glitchIntensity * 10 * Math.random());
  for (let i = 0; i < numBlocks; i++) {
    const blockY = Math.floor(Math.random() * h);
    const blockH = Math.min(
      Math.floor(Math.random() * 50 * glitchIntensity) + 2,
      h - blockY,
    );
    const shift = Math.round((Math.random() - 0.5) * 2 * maxShift);
    sliceCtx.drawImage(compCanvas, 0, blockY, w, blockH, shift, blockY, w, blockH);
  }

  // Phase 3: RGB 色分離
  const rgbShift = Math.round(
    w * 0.02 * glitchIntensity * (0.5 + Math.random() * 0.5),
  );
  const dir = Math.random() > 0.5 ? 1 : -1;
  const channels: [string, number][] = [
    ["#ff0000", -rgbShift * dir],
    ["#00ff00", 0],
    ["#0000ff", rgbShift * dir],
  ];

  glitchCtx.clearRect(0, 0, w, h);
  for (let i = 0; i < channels.length; i++) {
    const [color, shift] = channels[i]!;
    channelCtx.globalCompositeOperation = "source-over";
    channelCtx.globalAlpha = 1;
    channelCtx.clearRect(0, 0, w, h);
    channelCtx.drawImage(sliceCanvas, 0, 0);
    channelCtx.globalCompositeOperation = "multiply";
    channelCtx.fillStyle = color;
    channelCtx.fillRect(0, 0, w, h);

    glitchCtx.globalCompositeOperation = i === 0 ? "source-over" : "lighter";
    glitchCtx.drawImage(channelCanvas, shift, 0);
  }
  glitchCtx.globalCompositeOperation = "source-over";

  glitchAnimId = requestAnimationFrame(renderGlitch);
}

// コントローラ側の再生速度（TEMPO フェーダー）
// 追従のための微調整はこの値を基準に掛ける
const baseRates: Record<DeckId, number> = { a: 1, b: 1 };

function setBaseRate(deck: DeckId, rate: number): void {
  if (baseRates[deck] === rate) return;
  baseRates[deck] = rate;
  // src 差し替え時の load で playbackRate は defaultPlaybackRate に戻る
  videos[deck].defaultPlaybackRate = rate;
  videos[deck].playbackRate = rate;
}

function applySync(message: Extract<VjMessage, { type: "sync" }>): void {
  const video = videos[message.deck];
  if (!video.src) return;
  setBaseRate(message.deck, message.rate);
  const rate = message.rate;
  // ループオフで終端に達して自然停止した場合、コントローラの停止検知より
  // 先にsyncが来てもplay()で頭出しされないようにする
  if (video.ended && !video.loop && message.playing) return;
  if (message.playing && video.paused) void video.play();
  if (!message.playing && !video.paused) video.pause();
  // 送信からの経過時間ぶん、コントローラ側の再生速度で進んでいるはず
  const elapsed = message.playing ? ((Date.now() - message.sentAt) / 1000) * rate : 0;
  const drift = video.currentTime - (message.time + elapsed);
  const hardLimit = message.playing ? DRIFT_HARD_SEEK_SEC : DRIFT_PAUSED_SEC;
  if (Math.abs(drift) > hardLimit) {
    video.currentTime = message.time + elapsed;
    video.playbackRate = rate;
  } else if (message.playing && Math.abs(drift) > DRIFT_CHASE_SEC) {
    // 小さいズレはシークせず再生速度の微調整で滑らかに追従する
    video.playbackRate = rate * (drift > 0 ? 1 - CHASE_RATE : 1 + CHASE_RATE);
  } else {
    video.playbackRate = rate;
  }
}

channel.onmessage = (event) => {
  const message = event.data as VjMessage;
  switch (message.type) {
    case "load":
      videos[message.deck].src = message.url;
      break;
    case "play":
      void videos[message.deck].play();
      break;
    case "pause":
      videos[message.deck].pause();
      break;
    case "seek":
      videos[message.deck].currentTime = message.time;
      break;
    case "loop":
      videos[message.deck].loop = message.value;
      break;
    case "fader":
      videos.b.style.opacity = String(message.value);
      faderValue = message.value;
      break;
    case "glitch":
      setGlitch(message.enabled, message.intensity);
      break;
    case "sync":
      applySync(message);
      break;
    case "rate":
      setBaseRate(message.deck, message.value);
      break;
    case "color":
      setColor(message.deck, { r: message.r, g: message.g, b: message.b });
      break;
  }
};

channel.postMessage({ type: "hello" } satisfies VjMessage);

// 出力ウィンドウにフォーカスがあってもホットキーが効くようコントローラへ転送する
document.addEventListener("keydown", (event) => {
  channel.postMessage({
    type: "key",
    code: event.code,
    shiftKey: event.shiftKey,
  } satisfies VjMessage);
});

// Fullscreen API は専用 Space を作り、別ウィンドウのファイルダイアログ等で
// Space が切り替わると裏に隠れて描画が止まる（ADR-0009）。代わりに、ウィンドウ
// 自体を表示中のディスプレイいっぱいに広げてフルスクリーン相当の見た目にする。
let maximized = false;
let restoreRect: { x: number; y: number; w: number; h: number } | null = null;

function maximizeWindow(): void {
  restoreRect = {
    x: window.screenX,
    y: window.screenY,
    w: window.outerWidth,
    h: window.outerHeight,
  };
  // ウィンドウがいるディスプレイの作業領域に合わせる（マルチモニタ対応）
  const left = window.screen.availLeft ?? 0;
  const top = window.screen.availTop ?? 0;
  window.moveTo(left, top);
  window.resizeTo(window.screen.availWidth, window.screen.availHeight);
  document.body.classList.add("maximized");
  maximized = true;
}

function restoreWindow(): void {
  if (restoreRect) {
    window.moveTo(restoreRect.x, restoreRect.y);
    window.resizeTo(restoreRect.w, restoreRect.h);
  }
  document.body.classList.remove("maximized");
  maximized = false;
}

document.addEventListener("dblclick", () => {
  if (maximized) restoreWindow();
  else maximizeWindow();
});

setTimeout(() => {
  document.getElementById("hint")?.style.setProperty("opacity", "0");
}, 5000);
