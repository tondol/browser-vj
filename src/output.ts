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

// --- エフェクト（グリッチ・残像） ---
// デッキごとにエフェクトを掛けてから、フェーダーで A/B を合成する
// amount は -1〜1 で、正がグリッチ・負が残像
let fxActive = false;
const fxAmount: Record<DeckId, number> = { a: 0, b: 0 };
let faderValue = 0;
let fxAnimId = 0;

// 残像で前フレームを残す割合の上限（1 に近いと映像が止まって見える）
const TRAIL_MAX_PERSISTENCE = 0.9;

const fxCanvas = document.getElementById("fx-canvas") as HTMLCanvasElement;
const fxCtx = fxCanvas.getContext("2d")!;
// デッキごとのエフェクト済みの映像（残像ではここに前フレームが残る）
const layerCanvases: Record<DeckId, HTMLCanvasElement> = {
  a: document.createElement("canvas"),
  b: document.createElement("canvas"),
};
const layerCtxs: Record<DeckId, CanvasRenderingContext2D> = {
  a: layerCanvases.a.getContext("2d")!,
  b: layerCanvases.b.getContext("2d")!,
};
// レイヤーに残像の元になる前フレームがあるか（別の描き方をしたら捨てる）
const trailHasHistory: Record<DeckId, boolean> = { a: false, b: false };
// エフェクト前の映像（object-fit: contain で配置したもの）
const sourceCanvas = document.createElement("canvas");
const sourceCtx = sourceCanvas.getContext("2d")!;
const sliceCanvas = document.createElement("canvas");
const sliceCtx = sliceCanvas.getContext("2d")!;
const channelCanvas = document.createElement("canvas");
const channelCtx = channelCanvas.getContext("2d")!;

// 毎フレーム全画面を何度も描き直すので、内部解像度は上限を設けて負荷を抑える
// 表示サイズへの拡大は CSS（width/height:100%）に任せる
const FX_MAX_WIDTH = 1280;

function resizeFxCanvases(): void {
  const cw = fxCanvas.clientWidth || 1;
  const ch = fxCanvas.clientHeight || 1;
  const scale = Math.min(1, FX_MAX_WIDTH / cw);
  const w = Math.max(1, Math.round(cw * scale));
  const h = Math.max(1, Math.round(ch * scale));
  if (fxCanvas.width === w && fxCanvas.height === h) return;
  for (const c of [fxCanvas, layerCanvases.a, layerCanvases.b, sourceCanvas, sliceCanvas, channelCanvas]) {
    c.width = w;
    c.height = h;
  }
  // サイズ変更で canvas の中身は消える
  trailHasHistory.a = false;
  trailHasHistory.b = false;
}

// video 要素の object-fit: contain と同じ配置で描き、エフェクト ON/OFF で映像が歪まないようにする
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

function setFx(enabled: boolean, amount: Record<DeckId, number>): void {
  fxAmount.a = amount.a;
  fxAmount.b = amount.b;
  // どちらのデッキも 0 なら canvas を止めて video 要素の表示に戻し、描画負荷をなくす
  const nextActive = enabled && (amount.a !== 0 || amount.b !== 0);
  if (nextActive && !fxActive) {
    // 止めている間の古いフレームを残像に混ぜない
    trailHasHistory.a = false;
    trailHasHistory.b = false;
  }
  fxActive = nextActive;
  fxCanvas.hidden = !fxActive;
  cancelAnimationFrame(fxAnimId);
  if (fxActive) {
    resizeFxCanvases();
    fxAnimId = requestAnimationFrame(renderFx);
  }
}

// 1デッキ分の映像を黒背景に object-fit: contain で描く
function drawSource(deck: DeckId, w: number, h: number): void {
  sourceCtx.globalCompositeOperation = "source-over";
  sourceCtx.globalAlpha = 1;
  sourceCtx.fillStyle = "#000";
  sourceCtx.fillRect(0, 0, w, h);
  drawContain(sourceCtx, deck, w, h);
}

// 1デッキ分の映像にエフェクトを掛けて、そのデッキのレイヤーに描く
function renderDeckLayer(deck: DeckId, w: number, h: number): HTMLCanvasElement {
  const amount = fxAmount[deck];
  const ctx = layerCtxs[deck];
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  if (amount < 0) {
    drawTrail(deck, -amount, w, h);
  } else {
    trailHasHistory[deck] = false;
    if (amount > 0) {
      drawGlitch(deck, amount, w, h);
    } else {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, w, h);
      drawContain(ctx, deck, w, h);
    }
  }
  return layerCanvases[deck];
}

// 前フレームの上に今のフレームを薄く重ね、動きが尾を引くようにする
function drawTrail(deck: DeckId, amount: number, w: number, h: number): void {
  const ctx = layerCtxs[deck];
  drawSource(deck, w, h);
  ctx.globalAlpha = trailHasHistory[deck] ? 1 - amount * TRAIL_MAX_PERSISTENCE : 1;
  ctx.drawImage(sourceCanvas, 0, 0);
  ctx.globalAlpha = 1;
  trailHasHistory[deck] = true;
}

function drawGlitch(deck: DeckId, intensity: number, w: number, h: number): void {
  const ctx = layerCtxs[deck];
  drawSource(deck, w, h);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, w, h);

  // 水平スライスのずらし（ディスプレイスメント）
  sliceCtx.globalCompositeOperation = "source-over";
  sliceCtx.globalAlpha = 1;
  sliceCtx.drawImage(sourceCanvas, 0, 0);
  const maxShift = Math.round(w * 0.08 * intensity);
  const numBlocks = Math.floor(intensity * 10 * Math.random());
  for (let i = 0; i < numBlocks; i++) {
    const blockY = Math.floor(Math.random() * h);
    const blockH = Math.min(Math.floor(Math.random() * 50 * intensity) + 2, h - blockY);
    const shift = Math.round((Math.random() - 0.5) * 2 * maxShift);
    sliceCtx.drawImage(sourceCanvas, 0, blockY, w, blockH, shift, blockY, w, blockH);
  }

  // RGB 色分離（黒の上に各色を加算する）
  const rgbShift = Math.round(w * 0.02 * intensity * (0.5 + Math.random() * 0.5));
  const dir = Math.random() > 0.5 ? 1 : -1;
  const channels: [string, number][] = [
    ["#ff0000", -rgbShift * dir],
    ["#00ff00", 0],
    ["#0000ff", rgbShift * dir],
  ];
  ctx.globalCompositeOperation = "lighter";
  for (const [color, shift] of channels) {
    channelCtx.globalCompositeOperation = "source-over";
    channelCtx.globalAlpha = 1;
    channelCtx.clearRect(0, 0, w, h);
    channelCtx.drawImage(sliceCanvas, 0, 0);
    channelCtx.globalCompositeOperation = "multiply";
    channelCtx.fillStyle = color;
    channelCtx.fillRect(0, 0, w, h);
    ctx.drawImage(channelCanvas, shift, 0);
  }
  ctx.globalCompositeOperation = "source-over";
}

function renderFx(): void {
  if (!fxActive) return;
  resizeFxCanvases();

  const w = fxCanvas.width;
  const h = fxCanvas.height;
  if (w === 0 || h === 0) {
    fxAnimId = requestAnimationFrame(renderFx);
    return;
  }

  // A の上に B を fader alpha で重ねる（フェーダーで見えないデッキは描かない）
  fxCtx.globalCompositeOperation = "source-over";
  fxCtx.globalAlpha = 1;
  if (faderValue < 1) {
    fxCtx.drawImage(renderDeckLayer("a", w, h), 0, 0);
  } else {
    trailHasHistory.a = false;
  }
  if (faderValue > 0) {
    fxCtx.globalAlpha = faderValue;
    fxCtx.drawImage(renderDeckLayer("b", w, h), 0, 0);
    fxCtx.globalAlpha = 1;
  } else {
    trailHasHistory.b = false;
  }

  fxAnimId = requestAnimationFrame(renderFx);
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
      if (videos[message.deck].paused) void videos[message.deck].play();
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
    case "fx":
      setFx(message.enabled, message.amount);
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
