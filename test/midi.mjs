// MIDI コントローラ（DDJ-FLX4）のスモークテスト
// 実機の代わりに Web MIDI API をモックし、DDJ-FLX4 と同じ MIDI メッセージを流し込む
// クロスフェーダー・PLAY ボタン・PLAY LED・ジョグによる位置調整を検証する

import {
  DEV_URL, launch, collectErrors, dropFile, sleep, createChecker, makeTestVideo,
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

check("no JS errors", errors.length === 0, errors.join(" | "));

await browser.close();
process.exit(done() ? 0 : 1);
