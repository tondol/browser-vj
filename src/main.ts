import { CHANNEL_NAME, type DeckId, type DeckStatus, type VjMessage } from "./protocol";
import { Library, type LibraryEntry } from "./library";
import { createMidiController, type EqBand, type JogKind, type MidiState } from "./midi";
import { BUILTIN_MAPPINGS, loadUserMappings } from "./midi-mapping";
import { createMidiEditor } from "./midi-editor";
import { colorFilterCss, createColorFilters, NEUTRAL_GAIN, type RgbGain } from "./color";

const NUDGE_FINE_MS = 100;
const NUDGE_COARSE_MS = 1000;
const FADER_STEP = 0.05;
const FADER_STEP_FINE = 0.01;
const SYNC_INTERVAL_MS = 500;

const channel = new BroadcastChannel(CHANNEL_NAME);
const post = (message: VjMessage) => channel.postMessage(message);

function $<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

interface Deck {
  id: DeckId;
  video: HTMLVideoElement;
  nameLabel: HTMLElement;
  timeLabel: HTMLElement;
  seekBar: HTMLInputElement;
  playButton: HTMLButtonElement;
  url: string | null;
  fileName: string;
  playing: boolean;
  loop: boolean;
  ab: AbLoop;
  abButtons: { in: HTMLButtonElement; out: HTMLButtonElement; reloop: HTMLButtonElement };
  abRegion: HTMLElement;
}

// AB ループの区間（秒）、looping は区間内を繰り返している最中か
interface AbLoop {
  in: number | null;
  out: number | null;
  looping: boolean;
}

function createDeck(id: DeckId): Deck {
  const deck: Deck = {
    id,
    video: $(`video-${id}`),
    nameLabel: $(`name-${id}`),
    timeLabel: $(`time-${id}`),
    seekBar: $(`seek-${id}`),
    playButton: $(`btn-play-${id}`),
    url: null,
    fileName: "",
    playing: false,
    loop: true,
    ab: { in: null, out: null, looping: false },
    abButtons: {
      in: $(`btn-ab-in-${id}`),
      out: $(`btn-ab-out-${id}`),
      reloop: $(`btn-ab-reloop-${id}`),
    },
    abRegion: $(`ab-region-${id}`),
  };
  deck.abButtons.in.addEventListener("click", () => setAbIn(deck));
  deck.abButtons.out.addEventListener("click", () => setAbOut(deck));
  deck.abButtons.reloop.addEventListener("click", () => toggleAbLoop(deck));
  // rAF が止まる裏タブでも区間の終わりで折り返せるようにする
  deck.video.addEventListener("timeupdate", () => checkAbLoop(deck));
  deck.video.addEventListener("ended", () => {
    if (deck.ab.looping) {
      checkAbLoop(deck);
      return;
    }
    // ループオフで終端に達したら停止状態に落とす
    if (deck.playing) {
      deck.playing = false;
      deck.playButton.textContent = "再生";
      post({ type: "pause", deck: deck.id });
      sendStatus();
    }
  });
  deck.playButton.addEventListener("click", () => togglePlay(deck));
  const loopCheckbox = $<HTMLInputElement>(`loop-${id}`);
  loopCheckbox.addEventListener("change", () => {
    setLoop(deck, loopCheckbox.checked);
    loopCheckbox.blur();
  });
  deck.seekBar.addEventListener("input", () => {
    const ratio = Number(deck.seekBar.value) / 1000;
    seekTo(deck, ratio * (deck.video.duration || 0));
  });
  deck.seekBar.addEventListener("change", () => deck.seekBar.blur());
  return deck;
}

const deckA = createDeck("a");
const deckB = createDeck("b");
const decks = [deckA, deckB];

function setLoop(deck: Deck, value: boolean): void {
  deck.loop = value;
  syncNativeLoop(deck);
}

function syncNativeLoop(deck: Deck): void {
  // AB ループ中は動画要素が先に先頭へ戻らないようにする
  const value = deck.loop && !deck.ab.looping;
  if (deck.video.loop === value) return;
  deck.video.loop = value;
  previewVideos[deck.id].loop = value;
  post({ type: "loop", deck: deck.id, value });
}

function startPlayback(deck: Deck): void {
  deck.playing = true;
  deck.playButton.textContent = "停止";
  void deck.video.play();
  post({ type: "play", deck: deck.id });
  sendStatus();
}

function stopPlayback(deck: Deck): void {
  deck.playing = false;
  deck.playButton.textContent = "再生";
  deck.video.pause();
  post({ type: "pause", deck: deck.id });
  sendStatus();
}

function loadFile(deck: Deck, file: File): void {
  const oldUrl = deck.url;
  deck.url = URL.createObjectURL(file);
  deck.fileName = file.name;
  deck.video.src = deck.url;
  deck.nameLabel.textContent = file.name;
  deck.seekBar.disabled = false;
  deck.playButton.disabled = false;
  previewVideos[deck.id].src = deck.url;
  post({ type: "load", deck: deck.id, url: deck.url, name: file.name });
  // 前の動画の区間は意味を持たないので捨てる
  deck.ab = { in: null, out: null, looping: false };
  renderAbLoop(deck);
  startPlayback(deck);
  if (oldUrl) {
    // ミラー側が新しいURLへ切り替えるまでの猶予をとってから解放する
    setTimeout(() => URL.revokeObjectURL(oldUrl), 5000);
  }
}

function togglePlay(deck: Deck): void {
  if (!deck.url) return;
  if (deck.playing) {
    stopPlayback(deck);
    return;
  }
  const duration = deck.video.duration;
  if (duration && deck.video.currentTime >= duration) {
    seekTo(deck, deck.ab.looping ? (deck.ab.in ?? 0) : 0);
  }
  startPlayback(deck);
}

function seekTo(deck: Deck, time: number): void {
  if (!deck.url) return;
  const duration = deck.video.duration || 0;
  const clamped = Math.min(Math.max(time, 0), duration);
  deck.video.currentTime = clamped;
  post({ type: "seek", deck: deck.id, time: clamped });
}

function setRate(deck: Deck, rate: number): void {
  if (deck.video.playbackRate === rate) return;
  // src 差し替え時の load で playbackRate は defaultPlaybackRate に戻るので両方設定する
  deck.video.defaultPlaybackRate = rate;
  deck.video.playbackRate = rate;
  previewVideos[deck.id].defaultPlaybackRate = rate;
  previewVideos[deck.id].playbackRate = rate;
  post({ type: "rate", deck: deck.id, value: rate });
}

function nudge(deck: Deck, ms: number): void {
  seekTo(deck, deck.video.currentTime + ms / 1000);
}

// --- AB ループ ---
// IN で開始点、OUT で終了点を置くとすぐ開始点へ戻って区間を繰り返す
// RELOOP は繰り返し中なら抜け、抜けていれば開始点へ戻って繰り返しを再開する
// 出力ウィンドウへは seek を送るだけで、折り返しの判断はコントローラが行う

// これより短い区間は作らない（押し間違いで OUT を連打したときの暴走よけ）
const AB_MIN_LENGTH_SEC = 0.05;

function setAbIn(deck: Deck): void {
  if (!deck.url) return;
  // 新しい開始点を置いたら終了点は置き直す
  deck.ab = { in: deck.video.currentTime, out: null, looping: false };
  renderAbLoop(deck);
}

function setAbOut(deck: Deck): void {
  const start = deck.ab.in;
  if (!deck.url || start === null) return;
  const end = deck.video.currentTime;
  if (end - start < AB_MIN_LENGTH_SEC) return;
  deck.ab = { in: start, out: end, looping: true };
  seekTo(deck, start);
  renderAbLoop(deck);
}

function toggleAbLoop(deck: Deck): void {
  const { in: start, out: end } = deck.ab;
  if (start === null || end === null) return;
  deck.ab.looping = !deck.ab.looping;
  if (deck.ab.looping) seekTo(deck, start);
  renderAbLoop(deck);
}

// 再生中に終了点を越えたら開始点へ戻す
// 停止中はジョグで終了点の先を見られるよう折り返さない（再生を始めたら戻る）
function checkAbLoop(deck: Deck): void {
  const { in: start, out: end, looping } = deck.ab;
  if (!looping || !deck.playing || start === null || end === null) return;
  if (deck.video.currentTime < end) return;
  seekTo(deck, start);
  if (deck.video.paused) {
    startPlayback(deck);
  } else {
    // 出力だけが先に動画の終端で止まっていることがある
    post({ type: "play", deck: deck.id });
  }
}

function renderAbLoop(deck: Deck): void {
  syncNativeLoop(deck);
  const { in: start, out: end, looping } = deck.ab;
  const buttons = deck.abButtons;
  buttons.in.disabled = !deck.url;
  buttons.out.disabled = start === null;
  buttons.reloop.disabled = end === null;
  buttons.in.classList.toggle("set", start !== null);
  buttons.out.classList.toggle("set", end !== null);
  buttons.reloop.classList.toggle("looping", looping);
  buttons.reloop.textContent = looping ? "EXIT" : "RELOOP";

  const duration = deck.video.duration;
  const region = deck.abRegion;
  region.hidden = start === null || !duration;
  if (start !== null && duration) {
    // 終了点が未定のうちは開始点の位置に細い印だけ出す
    region.style.setProperty("--ab-start", String(start / duration));
    region.style.setProperty("--ab-length", String(end === null ? 0 : (end - start) / duration));
    region.style.minWidth = end === null ? "2px" : "";
    region.classList.toggle("inactive", !looping);
  }
  updateMidiLeds();
}

// --- フェーダー (0 = A, 1 = B) ---

const faderInput = $<HTMLInputElement>("fader");
const faderLabel = $<HTMLOutputElement>("fader-value");
let faderPosition = 0;

function setFader(value: number, updateInput = true): void {
  faderPosition = Math.min(Math.max(value, 0), 1);
  if (updateInput) faderInput.value = String(Math.round(faderPosition * 1000));
  const b = Math.round(faderPosition * 100);
  faderLabel.textContent = `A ${100 - b}% / B ${b}%`;
  previewVideos.b.style.opacity = String(faderPosition);
  post({ type: "fader", value: faderPosition });
  sendStatus();
}

faderInput.addEventListener("input", () =>
  setFader(Number(faderInput.value) / 1000, false),
);
faderInput.addEventListener("change", () => faderInput.blur());

// --- エフェクト（グリッチ・残像） ---

// 量はデッキごとに -1〜1（正でグリッチ、負で残像、0 でなし）、有効チェックは全体の ON/OFF

const fxCheckbox = $<HTMLInputElement>("fx-enabled");
const fxSliders: Record<DeckId, HTMLInputElement> = {
  a: $("fx-amount-a"),
  b: $("fx-amount-b"),
};
const fxLabels: Record<DeckId, HTMLOutputElement> = {
  a: $("fx-value-a"),
  b: $("fx-value-b"),
};
let fxEnabled = true;
const fxAmount: Record<DeckId, number> = { a: 0, b: 0 };

function sendFx(): void {
  post({ type: "fx", enabled: fxEnabled, amount: { ...fxAmount } });
}

function setFxEnabled(value: boolean): void {
  fxEnabled = value;
  fxCheckbox.checked = value;
  sendFx();
}

function formatFx(amount: number): string {
  const percent = Math.round(Math.abs(amount) * 100);
  if (percent === 0) return "";
  return `${amount > 0 ? "グリッチ" : "残像"} ${percent}%`;
}

function setFxAmount(deckId: DeckId, value: number, updateInput = true): void {
  const amount = Math.min(Math.max(value, -1), 1);
  fxAmount[deckId] = amount;
  if (updateInput) fxSliders[deckId].value = String(Math.round(amount * 1000));
  fxLabels[deckId].textContent = formatFx(amount);
  sendFx();
}

fxCheckbox.addEventListener("change", () => {
  setFxEnabled(fxCheckbox.checked);
  fxCheckbox.blur();
});
for (const deckId of ["a", "b"] as const) {
  const slider = fxSliders[deckId];
  slider.addEventListener("input", () => setFxAmount(deckId, Number(slider.value) / 1000, false));
  slider.addEventListener("change", () => slider.blur());
}

// --- RGB ゲイン（デッキごとの色の強さ）と明るさ ---
// 明るさ（0 でブラックアウト）は RGB ゲインに掛け合わせて1つのフィルタで処理する

const colorGains: Record<DeckId, RgbGain> = { a: { ...NEUTRAL_GAIN }, b: { ...NEUTRAL_GAIN } };
const deckLevels: Record<DeckId, number> = { a: 1, b: 1 };
const updateColorFilter = createColorFilters();

function effectiveGain(deckId: DeckId): RgbGain {
  const gain = colorGains[deckId];
  const level = deckLevels[deckId];
  return { r: gain.r * level, g: gain.g * level, b: gain.b * level };
}

function sendColor(deckId: DeckId): void {
  post({ type: "color", deck: deckId, ...effectiveGain(deckId) });
}

function applyColor(deckId: DeckId): void {
  const gain = effectiveGain(deckId);
  updateColorFilter(deckId, gain);
  previewVideos[deckId].style.filter = colorFilterCss(deckId, gain);
  sendColor(deckId);
}

function setColorGain(deckId: DeckId, channel: keyof RgbGain, value: number): void {
  const gain = colorGains[deckId];
  if (gain[channel] === value) return;
  gain[channel] = value;
  applyColor(deckId);
}

function setDeckLevel(deckId: DeckId, value: number): void {
  if (deckLevels[deckId] === value) return;
  deckLevels[deckId] = value;
  applyColor(deckId);
}

// --- ファイル選択 ---

function isMp4(name: string): boolean {
  // "._" で始まるファイルはmacOSのAppleDoubleメタデータなので除外する
  return name.toLowerCase().endsWith(".mp4") && !name.startsWith("._");
}

function pickWithInput(setup: (input: HTMLInputElement) => void): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    setup(input);
    input.onchange = () => resolve([...(input.files ?? [])].filter((f) => isMp4(f.name)));
    input.oncancel = () => resolve([]);
    input.click();
  });
}

// ファイル選択は <input> 経由（File System Access API は使わない。ADR-0008）
function pickVideoFiles(multiple: boolean): Promise<File[]> {
  return pickWithInput((input) => {
    input.accept = "video/mp4";
    input.multiple = multiple;
  });
}

function pickFolderVideos(): Promise<File[]> {
  return pickWithInput((input) => {
    input.webkitdirectory = true;
  });
}

$("btn-load-a").addEventListener("click", () => void loadFromPicker(deckA));
$("btn-load-b").addEventListener("click", () => void loadFromPicker(deckB));

async function loadFromPicker(deck: Deck): Promise<void> {
  const [file] = await pickVideoFiles(false);
  if (file) loadFile(deck, file);
}

// --- ライブラリ ---

const library = new Library();
const libraryList = $<HTMLUListElement>("library-list");

// スマホリモコン用 WebSocket。renderLibrary から sendLibraryList 経由で参照されるため、
// 非同期な DnD ロード（await を挟む）でも TDZ を踏まないよう、ここで先に宣言しておく。
let remoteSocket: WebSocket | null = null;

// entry.id -> サムネ dataURL。再描画での再デコードを避けるためのキャッシュ。
const thumbnailCache = new Map<number, string>();

const THUMB_WIDTH = 320;
// この平均輝度（0-255）を下回るフレームは「黒つぶれ」とみなし次の候補を試す
const THUMB_MIN_BRIGHTNESS = 16;
// 動画長に対する候補位置（先頭はフェードイン等で暗いことが多いので避ける）
const THUMB_SEEK_RATIOS = [0.1, 0.3];

// File から動画の1フレームを抜いてサムネイルの dataURL を作る。
// 冒頭は黒みがちなので、複数候補位置を順に試し、黒つぶれなら次を採る。失敗時は null。
async function createThumbnail(file: File): Promise<string | null> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  video.src = url;

  const cleanup = () => {
    URL.revokeObjectURL(url);
    video.removeAttribute("src");
    video.load();
  };

  try {
    await once(video, "loadeddata");
    const duration = video.duration || 0;
    const ratio = video.videoHeight / video.videoWidth || 0.5625;
    const canvas = document.createElement("canvas");
    canvas.width = THUMB_WIDTH;
    canvas.height = Math.round(THUMB_WIDTH * ratio);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    let lastDataUrl: string | null = null;
    for (const seekRatio of THUMB_SEEK_RATIOS) {
      video.currentTime = duration * seekRatio;
      await once(video, "seeked");
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      lastDataUrl = canvas.toDataURL("image/jpeg", 0.7);
      if (averageBrightness(ctx, canvas) >= THUMB_MIN_BRIGHTNESS) break;
    }
    return lastDataUrl;
  } catch {
    return null;
  } finally {
    cleanup();
  }
}

function once(target: HTMLVideoElement, type: "loadeddata" | "seeked"): Promise<void> {
  return new Promise((resolve, reject) => {
    target.addEventListener(type, () => resolve(), { once: true });
    target.addEventListener("error", () => reject(new Error("video error")), { once: true });
  });
}

function averageBrightness(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement): number {
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let sum = 0;
  // 16px ごとに間引いてサンプリング（RGB の単純平均で十分）
  const stride = 16 * 4;
  let count = 0;
  for (let i = 0; i < data.length; i += stride) {
    sum += (data[i]! + data[i + 1]! + data[i + 2]!) / 3;
    count++;
  }
  return count ? sum / count : 0;
}

function entryTile(entry: LibraryEntry): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "entry-tile";
  li.dataset.id = String(entry.id);
  li.classList.toggle("selected", entry.id === selectedEntryId);

  const thumb = document.createElement("div");
  thumb.className = "entry-thumb";
  const removeButton = document.createElement("button");
  removeButton.className = "entry-remove";
  removeButton.textContent = "×";
  removeButton.title = "ライブラリから削除";
  removeButton.addEventListener("click", () => {
    thumbnailCache.delete(entry.id);
    library.remove(entry.id);
    renderLibrary();
  });
  thumb.append(removeButton);

  const name = document.createElement("span");
  name.className = "entry-name";
  name.textContent = entry.name;
  name.title = entry.name;

  const actions = document.createElement("div");
  actions.className = "entry-actions";
  for (const deck of decks) {
    const button = document.createElement("button");
    button.textContent = `→ ${deck.id.toUpperCase()}`;
    button.addEventListener("click", () => loadFromLibrary(entry, deck));
    actions.append(button);
  }

  li.append(thumb, name, actions);

  const cached = thumbnailCache.get(entry.id);
  if (cached) {
    thumb.style.backgroundImage = `url(${cached})`;
  } else {
    // サムネを生成して後から差し込み、entry.id でキャッシュして再デコードを避ける
    void createThumbnail(entry.file).then((dataUrl) => {
      if (!dataUrl) return;
      thumbnailCache.set(entry.id, dataUrl);
      thumb.style.backgroundImage = `url(${dataUrl})`;
      sendLibraryList(); // サムネ生成後にスマホ一覧へも反映する
    });
  }

  return li;
}

function loadFromLibrary(entry: LibraryEntry, deck: Deck): void {
  loadFile(deck, entry.file);
}

// MIDI のブラウズエンコーダで選んでいるエントリ（LOAD ボタンで読み込む対象）
let selectedEntryId: number | null = null;

// 表示順で steps だけ選択を動かす（端で止まる）
// 未選択なら回した向きの端から選び始める
function moveLibrarySelection(steps: number): void {
  const entries = library.list();
  if (entries.length === 0) return;
  const current = entries.findIndex((e) => e.id === selectedEntryId);
  const next =
    current === -1
      ? steps > 0 ? 0 : entries.length - 1
      : Math.min(Math.max(current + steps, 0), entries.length - 1);
  selectedEntryId = entries[next]!.id;
  for (const li of libraryList.children) {
    const selected = (li as HTMLElement).dataset.id === String(selectedEntryId);
    li.classList.toggle("selected", selected);
    if (selected) scrollEntryIntoView(li as HTMLElement);
  }
}

// 上部に sticky で固定したデッキエリアの裏に隠れないよう、その下端を可視範囲の上端として扱う
// scrollIntoView は viewport 上端に合わせるため上方向の移動でデッキエリアに隠れてしまう
function scrollEntryIntoView(li: HTMLElement): void {
  const margin = 8;
  const stickyBottom = document.querySelector("main")?.getBoundingClientRect().bottom ?? 0;
  const rect = li.getBoundingClientRect();
  if (rect.top < stickyBottom) {
    window.scrollBy({ top: rect.top - stickyBottom - margin });
  } else if (rect.bottom > window.innerHeight) {
    window.scrollBy({ top: rect.bottom - window.innerHeight + margin });
  }
}

function selectedEntry(): LibraryEntry | undefined {
  return library.list().find((e) => e.id === selectedEntryId);
}

function renderLibrary(): void {
  // 削除・クリアで選択中のエントリが消えたら選択を外す
  if (selectedEntryId !== null && !selectedEntry()) selectedEntryId = null;
  libraryList.replaceChildren(...library.list().map(entryTile));
  // スマホリモコンが繋がっていれば一覧を同期する（追加・削除・クリアに追従）。
  sendLibraryList();
}

interface LibraryItem {
  file: File;
  path: string; // ソート用のフルパス
}

function addToLibrary(items: LibraryItem[]): void {
  if (items.length === 0) return; // 選択キャンセル時など、無駄な再描画を避ける
  for (const item of items) library.add(item.file, item.path);
  renderLibrary();
}

// <input> 経由（ファイル / フォルダ追加）。フォルダ追加では webkitRelativePath が
// "dir/sub/clip.mp4" 形式で取れる。単体ファイルでは空なので name で代用する。
function itemsFromInput(files: File[]): LibraryItem[] {
  return files.map((file) => ({ file, path: file.webkitRelativePath || file.name }));
}

$("btn-add-files").addEventListener("click", () => {
  void pickVideoFiles(true).then((files) => addToLibrary(itemsFromInput(files)));
});
$("btn-add-folder").addEventListener("click", () => {
  void pickFolderVideos().then((files) => addToLibrary(itemsFromInput(files)));
});
$("btn-clear-library").addEventListener("click", () => {
  if (!confirm("ライブラリを全て削除しますか？")) return;
  thumbnailCache.clear();
  library.clear();
  renderLibrary();
});

renderLibrary();

// --- ドラッグ＆ドロップ ---

function setupDropZone(
  element: HTMLElement,
  onDrop: (dataTransfer: DataTransfer) => void,
): void {
  element.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    element.classList.add("drag-over");
  });
  element.addEventListener("dragleave", (event) => {
    if (event.relatedTarget instanceof Node && element.contains(event.relatedTarget)) return;
    element.classList.remove("drag-over");
  });
  element.addEventListener("drop", (event) => {
    event.preventDefault();
    element.classList.remove("drag-over");
    if (event.dataTransfer) onDrop(event.dataTransfer);
  });
}

for (const deck of decks) {
  setupDropZone($(`deck-${deck.id}`), (dataTransfer) => {
    const file = [...dataTransfer.files].find((f) => isMp4(f.name));
    if (file) loadFile(deck, file);
  });
}

function entryFile(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

function readDirEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

// ドロップされた entry（ファイル / フォルダ）を再帰的にたどり、mp4 を集める。
// path は entry.fullPath（"/dir/sub/clip.mp4"）。File.webkitRelativePath は
// この経路では空になるため、ソート用パスは fullPath から取る。
async function collectMp4Files(
  entries: (FileSystemEntry | null)[],
): Promise<LibraryItem[]> {
  const items: LibraryItem[] = [];
  for (const entry of entries) {
    if (!entry) continue;
    if (entry.isFile) {
      const file = await entryFile(entry as FileSystemFileEntry);
      if (isMp4(file.name)) items.push({ file, path: entry.fullPath });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      // readEntries は1回で全件返るとは限らないので空になるまで繰り返す
      const children: FileSystemEntry[] = [];
      for (;;) {
        const batch = await readDirEntries(reader);
        if (batch.length === 0) break;
        children.push(...batch);
      }
      items.push(...(await collectMp4Files(children)));
    }
  }
  return items;
}

setupDropZone($("library"), (dataTransfer) => {
  // webkitGetAsEntry は drop イベント中に同期的に呼ぶ必要がある。
  // 取れればフォルダも展開できる。取れない環境では files へフォールバック。
  const entries = [...dataTransfer.items]
    .filter((item) => item.kind === "file")
    .map((item) => item.webkitGetAsEntry?.() ?? null);
  if (entries.some((e) => e !== null)) {
    void collectMp4Files(entries).then((items) => addToLibrary(items));
  } else {
    addToLibrary(itemsFromInput([...dataTransfer.files].filter((f) => isMp4(f.name))));
  }
});

// --- 出力ウィンドウ ---

const outputUrl = `${import.meta.env.BASE_URL}output.html`;
$("btn-output").addEventListener("click", () => {
  window.open(outputUrl, "vj-output", "width=1280,height=720");
});

// --- ヘルプダイアログ ---
const helpDialog = $<HTMLDialogElement>("help-dialog");
// リモコン無効ビルド（GitHub Pages 等）ではヘルプのリモコン欄ごと隠す。
if (!__REMOTE_ENABLED__) $("help-remote").style.display = "none";

$("btn-help").addEventListener("click", () => {
  helpDialog.showModal();
  if (__REMOTE_ENABLED__) void loadRemoteQr();
});

// 中継サーバ（bridge/server.mjs）の待受ポート。WS 接続も QR/info 取得も同じ。
const REMOTE_PORT = 8787;

// /info からリモコン URL と QR を取得して表示する。
// サーバ未起動なら案内文のまま（毎回開くたびに取り直すので、後から起動しても反映される）。
async function loadRemoteQr(): Promise<void> {
  const container = $("help-qr");
  try {
    const res = await fetch(`http://${location.hostname}:${REMOTE_PORT}/info`);
    if (!res.ok) throw new Error("info failed");
    const info = (await res.json()) as { url: string; qr: string };
    const img = document.createElement("img");
    img.src = info.qr;
    img.alt = "リモコンURLのQRコード";
    img.width = 200;
    img.height = 200;
    const link = document.createElement("p");
    link.className = "help-note";
    link.textContent = info.url;
    container.replaceChildren(img, link);
  } catch {
    // サーバ未起動・到達不可。案内文を出す（再度開けば再試行される）。
    const note = document.createElement("p");
    note.className = "help-note";
    note.textContent = "QR を準備中…（中継サーバ node bridge/server.mjs を起動してください）";
    container.replaceChildren(note);
  }
}
$("btn-help-close").addEventListener("click", () => helpDialog.close());
// 背景（バックドロップ）クリックで閉じる。
// <dialog> のバックドロップはダイアログ本体への click として届くため、
// event.target だけではコンテンツ上のクリックと区別できない（テキスト選択を
// 解除するクリック等で誤って閉じてしまう）。そこで mousedown と mouseup の
// 両方の座標がダイアログの描画矩形の外にあるときだけ閉じる。
function isOutsideDialog(event: MouseEvent): boolean {
  const r = helpDialog.getBoundingClientRect();
  return (
    event.clientX < r.left ||
    event.clientX > r.right ||
    event.clientY < r.top ||
    event.clientY > r.bottom
  );
}
let downOutside = false;
helpDialog.addEventListener("mousedown", (event) => {
  downOutside = isOutsideDialog(event);
});
helpDialog.addEventListener("mouseup", (event) => {
  if (downOutside && isOutsideDialog(event)) helpDialog.close();
});

// --- 埋め込みプレビュー ---
// 出力ウィンドウと同じ「<video>2枚をopacityで重ねる」合成をコントローラ内で再現する。
// 同一ウィンドウ内なので BroadcastChannel を介さず、デッキ動画へ直接追従させる。
const previewVideos: Record<DeckId, HTMLVideoElement> = {
  a: $("preview-a"),
  b: $("preview-b"),
};
previewVideos.b.style.opacity = "0";

function syncPreview(): void {
  for (const deck of decks) {
    const pv = previewVideos[deck.id];
    if (!deck.url) continue;
    // ズレたときだけ合わせ、毎フレームの代入で再生を乱さないようにする
    if (Math.abs(pv.currentTime - deck.video.currentTime) > 0.1) {
      pv.currentTime = deck.video.currentTime;
    }
    if (pv.playbackRate !== deck.video.playbackRate) pv.playbackRate = deck.video.playbackRate;
    if (deck.playing && pv.paused) void pv.play();
    if (!deck.playing && !pv.paused) pv.pause();
  }
}

channel.onmessage = (event) => {
  const message = event.data as VjMessage;
  if (message.type === "key") {
    handleHotkey(message.code, message.shiftKey);
    return;
  }
  if (message.type !== "hello") return;
  for (const deck of decks) {
    if (!deck.url) continue;
    post({ type: "load", deck: deck.id, url: deck.url, name: deck.fileName });
    post({ type: "loop", deck: deck.id, value: deck.video.loop });
    post({ type: "rate", deck: deck.id, value: deck.video.playbackRate });
    post({ type: "seek", deck: deck.id, time: deck.video.currentTime });
    post({ type: deck.playing ? "play" : "pause", deck: deck.id });
  }
  post({ type: "fader", value: faderPosition });
  sendFx();
  for (const deck of decks) sendColor(deck.id);
};

setInterval(() => {
  for (const deck of decks) {
    if (!deck.url) continue;
    post({
      type: "sync",
      deck: deck.id,
      time: deck.video.currentTime,
      playing: deck.playing,
      sentAt: Date.now(),
      rate: deck.video.playbackRate,
    });
  }
  // 再生中はスマホ側の進捗バーを動かすため、状態変化が無くても定期的に送る。
  if (remoteSocket?.readyState === WebSocket.OPEN) sendStatus();
}, SYNC_INTERVAL_MS);

// --- 表示更新 ---

function formatTime(time: number): string {
  if (!Number.isFinite(time)) return "-:--.---";
  const minutes = Math.floor(time / 60);
  const seconds = time - minutes * 60;
  return `${minutes}:${seconds.toFixed(3).padStart(6, "0")}`;
}

// 等速のときは表示しない
function formatRate(rate: number): string {
  if (rate === 1) return "";
  const percent = (rate - 1) * 100;
  return ` (${percent > 0 ? "+" : ""}${percent.toFixed(1)}%)`;
}

function tick(): void {
  for (const deck of decks) {
    const { video } = deck;
    checkAbLoop(deck);
    deck.timeLabel.textContent =
      `${formatTime(video.currentTime)} / ${formatTime(video.duration)}` + formatRate(video.playbackRate);
    if (deck.url && video.duration && document.activeElement !== deck.seekBar) {
      deck.seekBar.value = String(Math.round((video.currentTime / video.duration) * 1000));
    }
  }
  syncPreview();
  requestAnimationFrame(tick);
}
tick();

// --- ホットキー ---

for (const button of document.querySelectorAll<HTMLButtonElement>(".nudge")) {
  button.addEventListener("click", () => {
    const deck = button.dataset.deck === "a" ? deckA : deckB;
    nudge(deck, Number(button.dataset.ms));
  });
}

document.addEventListener("click", (event) => {
  if (event.target instanceof HTMLButtonElement) event.target.blur();
});

function handleHotkey(code: string, shiftKey: boolean): boolean {
  const nudgeMs = shiftKey ? NUDGE_COARSE_MS : NUDGE_FINE_MS;
  const faderStep = shiftKey ? FADER_STEP_FINE : FADER_STEP;
  switch (code) {
    case "ArrowLeft":
      setFader(faderPosition - faderStep);
      break;
    case "ArrowRight":
      setFader(faderPosition + faderStep);
      break;
    case "Digit1":
      setFader(0);
      break;
    case "Digit2":
      setFader(1);
      break;
    case "KeyS":
      togglePlay(deckA);
      break;
    case "KeyL":
      togglePlay(deckB);
      break;
    case "KeyQ":
      nudge(deckA, -nudgeMs);
      break;
    case "KeyW":
      nudge(deckA, nudgeMs);
      break;
    case "KeyO":
      nudge(deckB, -nudgeMs);
      break;
    case "KeyP":
      nudge(deckB, nudgeMs);
      break;
    case "KeyG":
      setFxEnabled(!fxEnabled);
      break;
    default:
      return false;
  }
  return true;
}

document.addEventListener("keydown", (event) => {
  if (
    event.target instanceof HTMLInputElement ||
    event.target instanceof HTMLTextAreaElement
  ) {
    return;
  }
  // MIDI 割り当ての編集中はキー操作をデッキに流さない
  if ($<HTMLDialogElement>("midi-dialog").open) return;
  if (handleHotkey(event.code, event.shiftKey)) event.preventDefault();
});

// --- MIDI コントローラ ---
// 機種ごとの割り当ては src/midi-mapping.ts（組み込みは DDJ-FLX4）
// クロスフェーダー → フェーダー、ジョグ → 再生位置の微調整、PLAY → 再生/停止
// 再生中のジョグ側面 → 再生速度の一時的な増減

// ジョグ1目盛りあたりの移動量（ms）
// 天面は大きめの送り、側面は細かい合わせ込み、SHIFT + 天面はサーチとして粗く動かす
const JOG_MS_PER_TICK: Record<JogKind, number> = {
  platter: 20,
  ring: 5,
  search: 100,
};
// ジョグは細かいメッセージが大量に届くので、溜めてからまとめてシークする
const JOG_FLUSH_INTERVAL_MS = 50;
// 再生中のジョグ側面はシークせず、回している間だけ再生速度を増減する（ピッチベンド）
// JOG_FLUSH_INTERVAL_MS の間に届いた1目盛りあたりの速度変化
const JOG_BEND_PER_TICK = 0.005;
// ベンドの上限（±10%）
const JOG_BEND_MAX = 0.1;
// 回すのをやめてから元の速度に戻すまでの時間
const JOG_BEND_RELEASE_MS = 150;

// EQ ノブ HI / MID / LOW → R / G / B のゲイン
const EQ_BAND_TO_CHANNEL: Record<EqBand, keyof RgbGain> = { hi: "r", mid: "g", low: "b" };
// ノブの中央付近はクリック位置のばらつきを吸収して元の色に戻す
const EQ_CENTER_DEAD_ZONE = 0.03;

// 左いっぱいで 0（その色を消す）、中央で 1、右いっぱいで 2（倍）
function eqKnobToGain(value: number): number {
  if (Math.abs(value - 0.5) <= EQ_CENTER_DEAD_ZONE) return 1;
  return Math.round(value * 200) / 100;
}

// TEMPO フェーダーの可変幅（±16%）
const TEMPO_RANGE = 0.16;
// 中央のクリック位置付近は等速に戻す
const TEMPO_CENTER_DEAD_ZONE = 0.01;

// value は 0〜1（0.5 が中央）で、大きいほど速くする
function tempoToRate(value: number): number {
  const offset = (value - 0.5) * 2;
  if (Math.abs(offset) <= TEMPO_CENTER_DEAD_ZONE * 2) return 1;
  return Math.round((1 + offset * TEMPO_RANGE) * 1000) / 1000;
}

// チャンネルフェーダーの上端付近は元の明るさとみなし、フィルタを外せるようにする
const VOLUME_TOP_DEAD_ZONE = 0.02;

// 下いっぱいで 0（ブラックアウト）、上いっぱいで 1
function volumeToLevel(value: number): number {
  if (value >= 1 - VOLUME_TOP_DEAD_ZONE) return 1;
  return Math.round(value * 100) / 100;
}

// CFX ノブの中央付近はクリック位置のばらつきを吸収してエフェクトを切る
const CFX_CENTER_DEAD_ZONE = 0.03;

// 中央で 0（エフェクトなし）、右（HI 側）いっぱいで 1（グリッチ）、左（LOW 側）いっぱいで -1（残像）
function cfxToFxAmount(value: number): number {
  const offset = Math.abs(value - 0.5);
  if (offset <= CFX_CENTER_DEAD_ZONE) return 0;
  const ratio = (offset - CFX_CENTER_DEAD_ZONE) / (0.5 - CFX_CENTER_DEAD_ZONE);
  return Math.sign(value - 0.5) * Math.min(Math.round(ratio * 100) / 100, 1);
}

const midiButton = $<HTMLButtonElement>("btn-midi");
const pendingJogMs: Record<DeckId, number> = { a: 0, b: 0 };
const pendingBendTicks: Record<DeckId, number> = { a: 0, b: 0 };
let jogFlushTimer: number | null = null;
// TEMPO フェーダーで決めた速度と、ジョグ側面によるベンド量
const tempoRates: Record<DeckId, number> = { a: 1, b: 1 };
const jogBends: Record<DeckId, number> = { a: 0, b: 0 };
const jogBendReleaseTimers: Record<DeckId, number | null> = { a: null, b: null };
// 再生中にジョグ天面を押さえて止めたデッキ（離したら再生を再開する）
const heldByJogTouch: Record<DeckId, boolean> = { a: false, b: false };

function deckById(id: DeckId): Deck {
  return id === "a" ? deckA : deckB;
}

function applyRate(id: DeckId): void {
  const rate = tempoRates[id] * (1 + jogBends[id]);
  setRate(deckById(id), Math.round(rate * 1000) / 1000);
}

function bendJog(id: DeckId, ticks: number): void {
  const bend = Math.min(Math.max(ticks * JOG_BEND_PER_TICK, -JOG_BEND_MAX), JOG_BEND_MAX);
  jogBends[id] = bend;
  applyRate(id);
  const timer = jogBendReleaseTimers[id];
  if (timer !== null) clearTimeout(timer);
  jogBendReleaseTimers[id] = window.setTimeout(() => {
    jogBendReleaseTimers[id] = null;
    jogBends[id] = 0;
    applyRate(id);
  }, JOG_BEND_RELEASE_MS);
}

function flushJog(): void {
  jogFlushTimer = null;
  for (const deck of decks) {
    const ms = pendingJogMs[deck.id];
    if (ms !== 0) {
      pendingJogMs[deck.id] = 0;
      nudge(deck, ms);
    }
    const ticks = pendingBendTicks[deck.id];
    if (ticks !== 0) {
      pendingBendTicks[deck.id] = 0;
      bendJog(deck.id, ticks);
    }
  }
}

const MIDI_STATE_LABELS: Record<MidiState, string> = {
  unsupported: "MIDI 非対応",
  idle: "MIDI 接続",
  denied: "MIDI 拒否",
  "not-found": "MIDI 未検出",
  connected: "MIDI",
};

// 割り当てはユーザーが作ったものを組み込みより優先する
const userMappings = loadUserMappings();

const midi = createMidiController({
  onCrossfader: (value) => setFader(value),
  onJog: (deckId, ticks, kind) => {
    if (kind === "ring" && deckById(deckId).playing) {
      pendingBendTicks[deckId] += ticks;
    } else {
      pendingJogMs[deckId] += ticks * JOG_MS_PER_TICK[kind];
    }
    jogFlushTimer ??= window.setTimeout(flushJog, JOG_FLUSH_INTERVAL_MS);
  },
  onPlay: (deckId) => {
    // 押さえている間に PLAY を押したら、その操作を優先して離しても再開しない
    heldByJogTouch[deckId] = false;
    togglePlay(deckById(deckId));
  },
  onLoopIn: (deckId) => setAbIn(deckById(deckId)),
  onLoopOut: (deckId) => setAbOut(deckById(deckId)),
  onReloop: (deckId) => toggleAbLoop(deckById(deckId)),
  onJogTouch: (deckId, touched) => {
    const deck = deckById(deckId);
    if (touched) {
      if (!deck.playing) return;
      heldByJogTouch[deckId] = true;
      stopPlayback(deck);
    } else if (heldByJogTouch[deckId]) {
      heldByJogTouch[deckId] = false;
      if (!deck.playing) togglePlay(deck);
    }
  },
  onEq: (deckId, band, value) => setColorGain(deckId, EQ_BAND_TO_CHANNEL[band], eqKnobToGain(value)),
  onVolume: (deckId, value) => setDeckLevel(deckId, volumeToLevel(value)),
  onTempo: (deckId, value) => {
    tempoRates[deckId] = tempoToRate(value);
    applyRate(deckId);
  },
  onCfx: (deckId, value) => setFxAmount(deckId, cfxToFxAmount(value)),
  onBrowse: (steps) => moveLibrarySelection(steps),
  onLoad: (deckId) => {
    const entry = selectedEntry();
    if (entry) loadFromLibrary(entry, deckById(deckId));
  },
  onStateChange: (state, deviceName) => {
    midiButton.textContent =
      state === "connected" ? `MIDI: ${deviceName}` : MIDI_STATE_LABELS[state];
    midiButton.classList.toggle("connected", state === "connected");
    midiButton.disabled = state === "unsupported";
    if (state === "connected") updateMidiLeds();
  },
}, [...userMappings, ...BUILTIN_MAPPINGS]);

midiButton.addEventListener("click", () => void midi.connect());

const midiEditor = createMidiEditor(midi, userMappings);
$("btn-midi-mapping").addEventListener("click", () => midiEditor.open());

// AB ループ中は実機と同じく IN / OUT の LED を点滅させる
const AB_LED_BLINK_MS = 500;
let abLedBlinkOn = true;

function updateMidiLeds(): void {
  for (const deck of decks) {
    const { in: start, out: end, looping } = deck.ab;
    midi.setLed(deck.id, "play", deck.playing);
    midi.setLed(deck.id, "loopIn", looping ? abLedBlinkOn : start !== null);
    midi.setLed(deck.id, "loopOut", looping ? abLedBlinkOn : end !== null);
    midi.setLed(deck.id, "reloop", looping);
  }
}

setInterval(() => {
  abLedBlinkOn = !abLedBlinkOn;
  if (decks.some((deck) => deck.ab.looping)) updateMidiLeds();
}, AB_LED_BLINK_MS);

setFader(0);

// --- スマホ用リモコン（WebSocket ブリッジ） ---
// bridge/server.mjs に繋ぎ、スマホから届く {type:"key"} を handleHotkey に流す。
// 中継サーバは操作UIと同じホストの REMOTE_PORT で動いている前提（同一LANの使い捨て構成）。
// サーバが起動していなければ繋がらないだけで、ローカル操作には影響しない。

function sendRemote(message: VjMessage): void {
  if (remoteSocket?.readyState === WebSocket.OPEN) {
    remoteSocket.send(JSON.stringify(message));
  }
}

// スマホ一覧用に id/name/thumb だけを抜き出して送る（thumb は生成済みのみ）。
function sendLibraryList(): void {
  const entries = library.list().map((entry) => ({
    id: entry.id,
    name: entry.name,
    thumb: thumbnailCache.get(entry.id) ?? null,
  }));
  sendRemote({ type: "library-list", entries });
}

// スマホ側で出力中デッキを表示するための現在状態を送る。
function deckStatus(deck: Deck): DeckStatus {
  const duration = deck.video.duration || 0;
  const progress = duration ? deck.video.currentTime / duration : 0;
  return { name: deck.fileName, playing: deck.playing, progress };
}

function sendStatus(): void {
  updateMidiLeds();
  sendRemote({
    type: "status",
    fader: faderPosition,
    decks: { a: deckStatus(deckA), b: deckStatus(deckB) },
  });
}

function connectRemote(): void {
  const url = `ws://${location.hostname}:${REMOTE_PORT}`;
  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch {
    return; // 生成失敗時は黙って諦める
  }
  remoteSocket = socket;
  socket.onmessage = (event) => {
    let message: VjMessage;
    try {
      message = JSON.parse(String(event.data)) as VjMessage;
    } catch {
      return;
    }
    switch (message.type) {
      case "key":
        handleHotkey(message.code, message.shiftKey);
        break;
      case "fader":
        // スマホのスライダーからの絶対値指定。post で他クライアントにも反映される。
        setFader(message.value);
        break;
      case "library-request":
        sendLibraryList();
        sendStatus(); // 接続直後にも現在の出力状態を送る
        break;
      case "library-load": {
        const entry = library.list().find((e) => e.id === message.id);
        const deck = message.deck === "a" ? deckA : deckB;
        if (entry) loadFromLibrary(entry, deck);
        break;
      }
    }
  };
  // 切断されたら一定間隔で繋ぎ直す（サーバ後起動・再起動に追従）。
  socket.onclose = () => {
    if (remoteSocket === socket) remoteSocket = null;
    setTimeout(connectRemote, 2000);
  };
  socket.onerror = () => socket.close();
}
// リモコン無効ビルド（中継サーバのない静的配信）では WS 接続を試みない。
if (__REMOTE_ENABLED__) connectRemote();
