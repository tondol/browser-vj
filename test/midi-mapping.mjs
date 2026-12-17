// MIDI 割り当て編集画面のスモークテスト
// 組み込みの割り当てがない機器（Test Controller）をモックし、画面から割り当てを作って使えることを確かめる
// 学習・付け替え・LED の自動追加・JSON の書き出しと読み込み・再読み込み後の保持を検証する

import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEV_URL, launch, collectErrors, sleep, createChecker } from "./helpers.mjs";

const PORT_NAME = "Test Controller";

const { check, done } = createChecker();
const errors = [];
const browser = await launch();
const page = await browser.newPage();
collectErrors(page, "controller", errors);

// ページのスクリプトより先に Web MIDI API を差し替える
await page.evaluateOnNewDocument((portName) => {
  const input = { name: portName, state: "connected", onmidimessage: null };
  const sent = [];
  const output = { name: portName, state: "connected", send: (data) => sent.push([...data]) };
  window.__midi = {
    receive: (bytes) => input.onmidimessage?.({ data: new Uint8Array(bytes) }),
    sent,
  };
  navigator.requestMIDIAccess = async () => ({
    inputs: new Map([["in", input]]),
    outputs: new Map([["out", output]]),
    onstatechange: null,
  });
}, PORT_NAME);

const workDir = mkdtempSync(join(tmpdir(), "browser-vj-midi-mapping-"));
const cdp = await page.createCDPSession();
await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: workDir });

await page.goto(DEV_URL, { waitUntil: "networkidle0" });

const midiReceive = (bytes) => page.evaluate((b) => window.__midi.receive(b), bytes);
const text = (selector) => page.evaluate((s) => document.querySelector(s)?.textContent ?? null, selector);
const midiButtonText = () => text("#btn-midi");
const faderLabel = () => text("#fader-value");
const cell = (action, deck) => `.midi-cell[data-action="${action}"]${deck ? `[data-deck="${deck}"]` : ""}`;
const chips = (selector) =>
  page.evaluate(
    (s) => [...document.querySelectorAll(`${s} .midi-chip`)].map((c) => c.firstChild.textContent),
    selector,
  );
const learn = (selector) => page.click(`${selector} .midi-learn`);

// --- 割り当てのない機器は使わない ---
await page.click("#btn-midi");
await sleep(200);
check("unknown device is not used", (await midiButtonText()) === "MIDI 未検出", await midiButtonText());

// --- 編集画面で新しい割り当てを作る ---
await page.click("#btn-midi-mapping");
await sleep(200);
check("dialog lists connected port", (await text("#midi-ports"))?.includes(PORT_NAME), await text("#midi-ports"));
check("builtin is read-only", await page.evaluate(() => document.querySelector(".midi-learn").disabled));

await page.click("#btn-midi-new");
await sleep(200);
check("new mapping matches the port", (await page.$eval("#midi-match", (e) => e.value)) === PORT_NAME);
check("new mapping is used", (await midiButtonText()) === `MIDI: ${PORT_NAME}`, await midiButtonText());

// --- 14bit のつまみを学習する（学習中のメッセージは操作に流れない） ---
const faderBefore = await faderLabel();
await learn(cell("crossfader"));
await midiReceive([0xb2, 0x05, 0x7f]);
await midiReceive([0xb2, 0x25, 0x7f]);
await sleep(500);
check("learning does not move fader", (await faderLabel()) === faderBefore, await faderLabel());
let learned = await chips(cell("crossfader"));
check("learns 14bit CC", learned[0] === "CC 0xB2 / 0x05 + 0x25", JSON.stringify(learned));

await midiReceive([0xb2, 0x05, 0x7f]);
await midiReceive([0xb2, 0x25, 0x7f]);
await sleep(100);
check("learned crossfader works", (await faderLabel()) === "A 0% / B 100%", await faderLabel());
await midiReceive([0xb2, 0x05, 0x00]);
await midiReceive([0xb2, 0x25, 0x00]);

// --- ボタンを学習すると LED も同じ番号に割り当てる ---
await learn(cell("play", "a"));
await midiReceive([0x92, 0x30, 0x7f]);
await midiReceive([0x82, 0x30, 0x00]); // ノートオフ
await sleep(100);
learned = await chips(cell("play", "a"));
check("learns note button", learned[0] === "Note 0x92 / 0x30", JSON.stringify(learned));
const led = await chips('.midi-cell[data-led="play"][data-deck="a"]');
check("adds LED for the button", led[0] === "0x92 / 0x30", JSON.stringify(led));

// --- 同じボタンを別の操作に割り当てると付け替える ---
await learn(cell("loopIn", "a"));
await midiReceive([0x92, 0x30, 0x7f]);
await sleep(100);
check("reassign removes old binding", (await chips(cell("play", "a"))).length === 0);
check("reassign adds new binding", (await chips(cell("loopIn", "a")))[0] === "Note 0x92 / 0x30");
check("reassign removes old LED route", (await chips('.midi-cell[data-led="play"][data-deck="a"]')).length === 0);
check("reassign moves LED to the new action", (await chips('.midi-cell[data-led="loopIn"][data-deck="a"]'))[0] === "0x92 / 0x30");

// --- ポリフォニック・アフタータッチはボタンに割り当てない ---
await learn(cell("play", "b"));
await midiReceive([0xa0, 0x31, 0x40]);
check("rejects aftertouch for button", await page.$eval("#midi-message", (e) => e.classList.contains("error")));
check("aftertouch does not create a binding", (await chips(cell("play", "b"))).length === 0);
await midiReceive([0x93, 0x31, 0x7f]);
check("can still learn a note after rejecting aftertouch", (await chips(cell("play", "b")))[0] === "Note 0x93 / 0x31");

// --- ジョグは値から読み方を推測する ---
await learn(cell("jogPlatter", "b"));
await midiReceive([0xb3, 0x10, 0x41]);
await midiReceive([0xb3, 0x10, 0x42]);
await sleep(500);
const encoding = await page.$eval(`${cell("jogPlatter", "b")} .midi-chip select`, (e) => e.value);
check("guesses offset64 encoding", encoding === "offset64", encoding);

// --- フェーダー系にノートは割り当てられない ---
await learn(cell("volume", "a"));
await midiReceive([0x92, 0x31, 0x7f]);
await sleep(100);
check("rejects note for fader", await page.$eval("#midi-message", (e) => e.classList.contains("error")));
await learn(cell("volume", "a")); // 中止
check("cancel learning", (await chips(cell("volume", "a"))).length === 0);

// --- JSON に書き出す ---
await page.click("#btn-midi-export");
let exported = null;
for (let i = 0; i < 20 && !exported; i++) {
  await sleep(100);
  const file = readdirSync(workDir).find((f) => f.endsWith(".json"));
  if (file) exported = JSON.parse(readFileSync(join(workDir, file), "utf8"));
}
check("exports JSON", exported?.name === PORT_NAME, JSON.stringify(exported?.name));
check(
  "exported JSON uses hex strings",
  exported?.inputs.some((b) => b.action === "crossfader" && b.status === "0xB2" && b.data1 === "0x05" && b.lsb === "0x25"),
  JSON.stringify(exported?.inputs),
);

// --- 再読み込みしても割り当てが残る ---
await page.reload({ waitUntil: "networkidle0" });
await page.click("#btn-midi");
await sleep(200);
check("mapping persists after reload", (await midiButtonText()) === `MIDI: ${PORT_NAME}`, await midiButtonText());
await midiReceive([0xb2, 0x05, 0x7f]);
await midiReceive([0xb2, 0x25, 0x7f]);
await sleep(100);
check("persisted crossfader works", (await faderLabel()) === "A 0% / B 100%", await faderLabel());

// --- JSON を読み込む ---
await page.click("#btn-midi-mapping");
await sleep(200);
const importFile = async (name, content) => {
  const path = join(workDir, name);
  writeFileSync(path, content);
  const handle = await page.$("#midi-import-file");
  await handle.uploadFile(path);
  await sleep(300);
};

await importFile("broken.json", "{ not json");
check("broken JSON shows error", (await text("#midi-message"))?.includes("JSON として読めません"), await text("#midi-message"));

await importFile("invalid.json", JSON.stringify({ name: "x", inputs: [{ action: "volume", deck: "a", status: "0x90", data1: "0x01" }] }));
check("invalid mapping shows error", (await text("#midi-message"))?.includes("CC"), await text("#midi-message"));

// 7bit のクロスフェーダーだけを持つ割り当て（読み込んだものが優先される）
await importFile(
  "imported.json",
  JSON.stringify({ name: "Imported", match: [PORT_NAME], inputs: [{ action: "crossfader", status: "0xB4", data1: "0x01" }] }),
);
check("imports mapping", (await page.$eval("#midi-name", (e) => e.value)) === "Imported");
check(
  "imported mapping is used",
  (await page.$eval("#midi-mapping-select", (e) => e.selectedOptions[0].textContent)).includes("使用中"),
);
await page.click("#btn-midi-close");
await midiReceive([0xb4, 0x01, 0x00]);
await sleep(100);
check("imported 7bit crossfader works", (await faderLabel()) === "A 100% / B 0%", await faderLabel());

check("no JS errors", errors.length === 0, errors.join(" | "));

await browser.close();
process.exit(done() ? 0 : 1);
