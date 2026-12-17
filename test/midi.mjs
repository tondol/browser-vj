// MIDI コントローラ（DDJ-FLX4）のスモークテスト
// 実機の代わりに Web MIDI API をモックし、DDJ-FLX4 と同じ MIDI メッセージを流し込む
// クロスフェーダー・PLAY ボタン・PLAY LED・ジョグによる位置調整を検証する

import {
  DEV_URL, VIDEO_DURATION_SEC, launch, collectErrors, dropFile, openOutputWindow, sleep, wrapDistance, createChecker, makeTestVideo,
} from "./helpers.mjs";

const red = makeTestVideo("red.mp4", "color=red:s=640x360:r=30");
if (!red) {
  console.log("SKIP: ffmpeg が無いためテスト動画を生成できません");
  process.exit(0);
}

const { check, done } = createChecker();
const errors = [];
const browser = await launch();
const page = await browser.newPage();
collectErrors(page, "controller", errors);

// ページのスクリプトより先に Web MIDI API を差し替える
await page.evaluateOnNewDocument(() => {
  const input = { name: "DDJ-FLX4", state: "connected", onmidimessage: null };
  const sent = [];
  const output = { name: "DDJ-FLX4", state: "connected", send: (data) => sent.push([...data]) };
  window.__midi = {
    receive: (bytes) => input.onmidimessage?.({ data: new Uint8Array(bytes) }),
    sent,
  };
  navigator.requestMIDIAccess = async () => ({
    inputs: new Map([["in", input]]),
    outputs: new Map([["out", output]]),
    onstatechange: null,
  });
});

await page.goto(DEV_URL, { waitUntil: "networkidle0" });

const midiReceive = (bytes) => page.evaluate((b) => window.__midi.receive(b), bytes);
const faderLabel = () => page.evaluate(() => document.getElementById("fader-value").textContent);
const timeA = () => page.evaluate(() => document.getElementById("video-a").currentTime);

// --- 接続 ---
await page.click("#btn-midi");
await sleep(200);
const buttonText = await page.evaluate(() => document.getElementById("btn-midi").textContent);
check("connects to DDJ-FLX4", buttonText === "MIDI: DDJ-FLX4", buttonText);

// --- クロスフェーダー（14bit: MSB → LSB） ---
await midiReceive([0xb6, 0x1f, 0x7f]);
await midiReceive([0xb6, 0x3f, 0x7f]);
await sleep(100);
check("crossfader right -> B", (await faderLabel()) === "A 0% / B 100%", await faderLabel());
await midiReceive([0xb6, 0x1f, 0x40]);
await midiReceive([0xb6, 0x3f, 0x00]);
await sleep(100);
check("crossfader center", (await faderLabel()) === "A 50% / B 50%", await faderLabel());
await midiReceive([0xb6, 0x1f, 0x00]);
await midiReceive([0xb6, 0x3f, 0x00]);
await sleep(100);
check("crossfader left -> A", (await faderLabel()) === "A 100% / B 0%", await faderLabel());

// --- PLAY ボタンと LED ---
await dropFile(page, "#deck-a", red, "red.mp4");
await sleep(800);
const ledOn = await page.evaluate(() =>
  window.__midi.sent.some((m) => m[0] === 0x90 && m[1] === 0x0b && m[2] === 0x7f),
);
check("play LED on when deck A plays", ledOn);

await midiReceive([0x90, 0x0b, 0x7f]);
await midiReceive([0x90, 0x0b, 0x00]); // 離した通知では反応しない
await sleep(300);
check("PLAY pauses deck A", await page.evaluate(() => document.getElementById("video-a").paused));
const lastLed = await page.evaluate(() =>
  window.__midi.sent.filter((m) => m[0] === 0x90 && m[1] === 0x0b).at(-1),
);
check("play LED off when deck A pauses", lastLed?.[2] === 0x00, JSON.stringify(lastLed));

// --- ジョグで位置調整（停止中に計測） ---
const before = await timeA();
for (let i = 0; i < 5; i++) await midiReceive([0xb0, 0x22, 0x40 + 1]); // 天面 1目盛り x 5回 x 20ms = +100ms
await sleep(300);
const afterJog = await timeA();
check("jog nudges +100ms", Math.abs(afterJog - before - 0.1) < 0.02, `${before.toFixed(3)} -> ${afterJog.toFixed(3)}`);

await midiReceive([0xb0, 0x21, 0x40 - 20]); // 側面を逆回転 20目盛り x 5ms = -100ms
await sleep(300);
const afterRing = await timeA();
check("jog ring nudges -100ms", Math.abs(afterJog - afterRing - 0.1) < 0.02, `${afterJog.toFixed(3)} -> ${afterRing.toFixed(3)}`);

await midiReceive([0xb0, 0x29, 0x40 + 10]); // SHIFT + 天面 10目盛り = +1s
await sleep(300);
const afterSearch = await timeA();
check("shift jog searches +1s", Math.abs(afterSearch - afterRing - 1) < 0.02, `${afterRing.toFixed(3)} -> ${afterSearch.toFixed(3)}`);

await midiReceive([0xb1, 0x22, 0x40 + 10]); // Deck B 側（未ロード）は A に影響しない
await sleep(300);
check("deck B jog does not move deck A", Math.abs((await timeA()) - afterSearch) < 0.001);

// --- EQ ノブ → RGB ゲイン ---
const output = await openOutputWindow(browser, page);
collectErrors(output, "output", errors);
await sleep(500);

const eq = async (deckStatus, msb, value14) => {
  await midiReceive([deckStatus, msb, value14 >> 7]);
  await midiReceive([deckStatus, msb + 0x20, value14 & 0x7f]);
};
const outputColor = () =>
  output.evaluate(() => ({
    filter: document.getElementById("video-a").style.filter,
    matrix: document.querySelector("#rgb-gain-a feColorMatrix").getAttribute("values"),
  }));

await eq(0xb0, 0x07, 0); // HI 左いっぱい → R = 0
await eq(0xb0, 0x0f, 0x3fff); // LOW 右いっぱい → B = 2
await sleep(300);
let color = await outputColor();
check("EQ applies filter to output", color.filter.includes("rgb-gain-a"), color.filter);
check("HI -> R 0, LOW -> B 2", color.matrix.startsWith("0 0 0 0 0 0 1 0 0 0 0 0 2 0 0"), color.matrix);
const previewFilter = await page.evaluate(() => document.getElementById("preview-a").style.filter);
check("EQ applies filter to preview", previewFilter.includes("rgb-gain-a"), previewFilter);

// FX 経路（ずれが出ないごく弱いグリッチ）で実際の描画色を確かめる（赤い動画の R を 0 にすると黒になる）
const setFxSlider = (deck, value) =>
  page.evaluate(
    ([d, v]) => {
      const slider = document.getElementById(`fx-amount-${d}`);
      slider.value = String(v);
      slider.dispatchEvent(new Event("input"));
    },
    [deck, value],
  );
await setFxSlider("a", 1);
await sleep(500);
const pixel = () =>
  output.evaluate(() => {
    const c = document.getElementById("fx-canvas");
    const d = c.getContext("2d").getImageData(c.width >> 1, c.height >> 1, 1, 1).data;
    return [d[0], d[1], d[2]];
  });
const dark = await pixel();
check("R gain 0 turns red video black", dark[0] < 30, JSON.stringify(dark));

await eq(0xb0, 0x07, 0x2000); // HI 中央 → R = 1
await eq(0xb0, 0x0f, 0x2000); // LOW 中央 → B = 1
await sleep(500);
const restored = await pixel();
check("center restores red", restored[0] > 200, JSON.stringify(restored));
color = await outputColor();
check("center removes filter", color.filter === "none", color.filter);

// --- チャンネルフェーダー → 明るさ ---
await eq(0xb0, 0x13, 0); // CH1 下いっぱい → ブラックアウト
await sleep(500);
const blackout = await pixel();
check("volume 0 blacks out", blackout[0] < 30, JSON.stringify(blackout));

await eq(0xb0, 0x13, 0x2000); // 半分 → R 半分程度
await sleep(500);
const half = await pixel();
check("volume half dims", half[0] > 90 && half[0] < 170, JSON.stringify(half));

await eq(0xb0, 0x07, 0x3fff); // HI 右いっぱい（R x2）と半分の明るさが掛け合わさる
await sleep(300);
color = await outputColor();
check("EQ and volume multiply", color.matrix.startsWith("1 0 0 0 0"), color.matrix);
await eq(0xb0, 0x07, 0x2000);

await eq(0xb0, 0x13, 0x3fff); // 上いっぱい → 元の明るさ
await sleep(500);
const full = await pixel();
check("volume full restores", full[0] > 200, JSON.stringify(full));
color = await outputColor();
check("volume full removes filter", color.filter === "none", color.filter);

// 残像でも描画色が追従すること（前フレームは薄まっていき、最終的に今のフレームになる）
await setFxSlider("a", -1000);
await sleep(300);
const trailRed = await pixel();
check("trail keeps red video red", trailRed[0] > 200, JSON.stringify(trailRed));
await eq(0xb0, 0x13, 0); // ブラックアウトすると残像が薄まって黒になる
await sleep(1000);
const trailFaded = await pixel();
check("trail fades to blackout", trailFaded[0] < 30, JSON.stringify(trailFaded));
await eq(0xb0, 0x13, 0x3fff);
await setFxSlider("a", 0);

// --- CFX ノブ → デッキごとのエフェクト（右でグリッチ、左で残像） ---
const fxState = async () => ({
  a: await page.evaluate(() => document.getElementById("fx-value-a").textContent),
  b: await page.evaluate(() => document.getElementById("fx-value-b").textContent),
  canvasHidden: await output.evaluate(() => document.getElementById("fx-canvas").hidden),
});

await sleep(300);
let g = await fxState();
check("fx off when both amounts are 0", g.canvasHidden, JSON.stringify(g));

await eq(0xb6, 0x17, 0x3fff); // CH1 CFX 右いっぱい → Deck A グリッチ 100%
await sleep(300);
g = await fxState();
check("CFX CH1 right -> deck A glitch 100%", g.a === "グリッチ 100%" && g.b === "", JSON.stringify(g));
check("fx canvas shown", !g.canvasHidden, JSON.stringify(g));

await eq(0xb6, 0x18, 0); // CH2 CFX 左いっぱい → Deck B 残像 100%
await sleep(300);
g = await fxState();
check("CFX CH2 left -> deck B trail 100%", g.b === "残像 100%", JSON.stringify(g));

await page.keyboard.press("g"); // 全体 OFF
await sleep(300);
g = await fxState();
check("G disables fx", g.canvasHidden && g.a === "グリッチ 100%", JSON.stringify(g));
await page.keyboard.press("g");

await eq(0xb6, 0x17, 0x2000); // 中央 → OFF
await eq(0xb6, 0x18, 0x2000);
await sleep(300);
g = await fxState();
check("CFX center -> OFF", g.a === "" && g.b === "" && g.canvasHidden, JSON.stringify(g));

// --- TEMPO フェーダー → 再生速度 ---
const rates = async () => ({
  ctrl: await page.evaluate(() => document.getElementById("video-a").playbackRate),
  preview: await page.evaluate(() => document.getElementById("preview-a").playbackRate),
  output: await output.evaluate(() => document.getElementById("video-a").playbackRate),
  label: await page.evaluate(() => document.getElementById("time-a").textContent),
});

await midiReceive([0x90, 0x0b, 0x7f]); // 再生を再開
await eq(0xb0, 0x00, 0x3fff); // TEMPO 端 → +16%
await sleep(300);
let r = await rates();
check("tempo max -> +16%", r.ctrl === 1.16 && r.preview === 1.16, JSON.stringify(r));
check("output follows tempo", Math.abs(r.output - 1.16) < 0.1, String(r.output));
check("rate shown in label", r.label.includes("+16.0%"), r.label);

// 速度を変えたまま再生しても出力がずれないこと（ループ跨ぎを避けて短めに計測）
await sleep(1500);
const drift = await Promise.all([
  page.evaluate(() => document.getElementById("video-a").currentTime),
  output.evaluate(() => document.getElementById("video-a").currentTime),
]);
const tempoDrift = wrapDistance(drift[0], drift[1]);
check("output stays in sync at +16%", tempoDrift < 0.15, `drift=${tempoDrift.toFixed(3)}`);

await eq(0xb0, 0x00, 0); // 反対の端 → -16%
await sleep(300);
r = await rates();
check("tempo min -> -16%", r.ctrl === 0.84, JSON.stringify(r));

await eq(0xb0, 0x00, 0x2000); // 中央 → 等速
await sleep(300);
r = await rates();
check("tempo center -> 1x", r.ctrl === 1 && !r.label.includes("%"), JSON.stringify(r));

// --- 再生中のジョグ側面 → 一時的な速度変化（ピッチベンド） ---
const beforeBend = await timeA();
await midiReceive([0xb0, 0x21, 0x40 + 10]); // 順回転 10目盛り → +5%
await sleep(80);
r = await rates();
check("ring jog bends faster while playing", r.ctrl === 1.05 && r.preview === 1.05, JSON.stringify(r));
check("ring jog does not seek while playing", Math.abs((await timeA()) - beforeBend) < 0.5);
await sleep(300);
r = await rates();
check("bend releases to 1x", r.ctrl === 1, JSON.stringify(r));

await eq(0xb0, 0x00, 0x3fff); // TEMPO +16% の上にベンドを重ねる
await midiReceive([0xb0, 0x21, 0x40 - 30]); // 逆回転 30目盛り（-15%）→ 上限の -10%
await sleep(80);
r = await rates();
check("ring jog bends slower on top of tempo", r.ctrl === 1.044, JSON.stringify(r));
await sleep(300);
r = await rates();
check("bend releases to tempo rate", r.ctrl === 1.16, JSON.stringify(r));
await eq(0xb0, 0x00, 0x2000);

// --- 再生中にジョグ天面を押さえると止まり、離すと再開する ---
const pausedA = () => page.evaluate(() => document.getElementById("video-a").paused);
await midiReceive([0x90, 0x36, 0x7f]);
await sleep(200);
check("jog touch pauses playing deck", await pausedA());
const heldAt = await timeA();
await sleep(300);
check("stays paused while touched", Math.abs((await timeA()) - heldAt) < 0.001);
await midiReceive([0x90, 0x36, 0x00]);
await sleep(200);
check("jog release resumes", !(await pausedA()));

// 押さえている間に PLAY を押したら、離しても再開しない
await midiReceive([0x90, 0x36, 0x7f]);
await midiReceive([0x90, 0x0b, 0x7f]); // 再生
await midiReceive([0x90, 0x0b, 0x7f]); // 停止
await midiReceive([0x90, 0x36, 0x00]);
await sleep(200);
check("PLAY during touch wins over release", await pausedA());

// 停止中に触れて離しても再生は始まらない
await midiReceive([0x90, 0x36, 0x7f]);
await midiReceive([0x90, 0x36, 0x00]);
await sleep(200);
check("jog touch while paused keeps paused", await pausedA());

// --- LOOP IN / OUT / RELOOP・EXIT → AB ループ ---
const lastSent = (status, note) =>
  page.evaluate((s, n) => window.__midi.sent.filter((m) => m[0] === s && m[1] === n).at(-1)?.[2], status, note);
const reloopText = () => page.evaluate(() => document.getElementById("btn-ab-reloop-a").textContent);

// 4秒の動画なので、区間を抜けたあとも終端で巻き戻らないよう頭から始める
await page.evaluate(() => { document.getElementById("video-a").currentTime = 0; });
await midiReceive([0x90, 0x0b, 0x7f]); // 再生
await sleep(300);
await midiReceive([0x90, 0x10, 0x7f]); // LOOP IN
await midiReceive([0x90, 0x10, 0x00]);
const abIn = await timeA();
await sleep(150);
check("loop in LED on", (await lastSent(0x90, 0x10)) === 0x7f);
check("loop in also lights shift LED", (await lastSent(0x90, 0x4c)) === 0x7f);
await sleep(500);
await midiReceive([0x90, 0x11, 0x7f]); // LOOP OUT → 開始点へ戻って繰り返す
await midiReceive([0x90, 0x11, 0x00]);
const afterOut = await timeA();
check("loop out jumps back to in", Math.abs(afterOut - abIn) < 0.1, `in=${abIn} now=${afterOut}`);
check("reloop LED on while looping", (await lastSent(0x90, 0x4d)) === 0x7f);
check("reloop button shows EXIT", (await reloopText()) === "EXIT", await reloopText());
check("AB region shown", await page.evaluate(() => !document.getElementById("ab-region-a").hidden));

// 区間（約0.6秒）より長く再生しても区間内に留まる
let stayed = true;
for (let i = 0; i < 12; i++) {
  await sleep(100);
  const t = await timeA();
  if (t < abIn - 0.05 || t > abIn + 0.8) stayed = false;
}
check("stays within AB loop", stayed);

await midiReceive([0x90, 0x4d, 0x7f]); // EXIT
await midiReceive([0x90, 0x4d, 0x00]);
await sleep(150);
check("reloop LED off after exit", (await lastSent(0x90, 0x4d)) === 0x00);
check("reloop button shows RELOOP", (await reloopText()) === "RELOOP", await reloopText());
await sleep(1200);
check("plays past out after exit", (await timeA()) > abIn + 1, String(await timeA()));

await midiReceive([0x90, 0x4d, 0x7f]); // RELOOP → 開始点へ戻る
await midiReceive([0x90, 0x4d, 0x00]);
check("reloop jumps back to in", Math.abs((await timeA()) - abIn) < 0.1, String(await timeA()));
await midiReceive([0x90, 0x4d, 0x7f]); // 抜けておく
await midiReceive([0x90, 0x0b, 0x7f]); // 停止
await sleep(100);

// OUT を動画の終端に置いた AB ループは、通常ループの設定によらず繰り返す
for (const nativeLoop of [true, false]) {
  await page.evaluate(async (nativeLoop) => {
    const video = document.getElementById("video-a");
    const loop = document.getElementById("loop-a");
    if (loop.checked !== nativeLoop) loop.click();
    const seek = (time) => new Promise((resolve) => {
      video.addEventListener("seeked", resolve, { once: true });
      video.currentTime = time;
    });
    await seek(video.duration - 0.7);
    document.getElementById("btn-ab-in-a").click();
    await seek(video.duration);
    document.getElementById("btn-ab-out-a").click();
    document.getElementById("btn-play-a").click();
  }, nativeLoop);

  await sleep(1250);
  const playback = await Promise.all([page, output].map((tab) => tab.$eval("#video-a", (video) => ({
    time: video.currentTime, paused: video.paused,
  }))));
  check(
    `AB loop at end with native loop ${nativeLoop ? "on" : "off"} stays playing on controller and output`,
    playback.every(({ time, paused }) => !paused && time >= 3.25 && time < VIDEO_DURATION_SEC),
    JSON.stringify(playback),
  );
  await midiReceive([0x90, 0x4d, 0x7f]); // EXIT
  check("EXIT restores the native loop setting", await page.$eval("#video-a", (video) => video.loop) === nativeLoop);
  await midiReceive([0x90, 0x0b, 0x7f]); // 停止
}

// --- ブラウズエンコーダでライブラリを選び、LOAD でデッキに読み込む ---
await dropFile(page, "#library", red, "clip1.mp4");
await dropFile(page, "#library", red, "clip2.mp4");
await dropFile(page, "#library", red, "clip3.mp4");
await sleep(500);
const selectedName = () =>
  page.evaluate(() => document.querySelector("#library-list .entry-tile.selected .entry-name")?.textContent ?? null);

check("no selection initially", (await selectedName()) === null);
await midiReceive([0xb6, 0x40, 0x01]); // 順回転 → 先頭を選ぶ
check("browse selects first entry", (await selectedName()) === "clip1.mp4", await selectedName());
await midiReceive([0xb6, 0x40, 0x01]);
await midiReceive([0xb6, 0x40, 0x01]);
check("browse moves down", (await selectedName()) === "clip3.mp4", await selectedName());
await midiReceive([0xb6, 0x40, 0x01]); // 末尾で止まる
check("browse stops at end", (await selectedName()) === "clip3.mp4", await selectedName());
await midiReceive([0xb6, 0x40, 0x7f]); // 逆回転
check("browse moves up", (await selectedName()) === "clip2.mp4", await selectedName());

await midiReceive([0x96, 0x47, 0x7f]); // LOAD (Deck 2)
await midiReceive([0x96, 0x47, 0x00]);
await sleep(900);
const nameB = await page.evaluate(() => document.getElementById("name-b").textContent);
check("LOAD loads selected entry into deck B", nameB === "clip2.mp4", nameB);

check("no JS errors", errors.length === 0, errors.join(" | "));

await browser.close();
process.exit(done() ? 0 : 1);
