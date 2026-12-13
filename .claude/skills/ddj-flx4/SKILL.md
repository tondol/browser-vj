---
name: ddj-flx4
description: Pioneer DDJ-FLX4 の MIDI 仕様と、このリポジトリでの割り当て・実装場所・テスト方法。DDJ-FLX4 や MIDI コントローラの操作を追加・変更・調査するとき（ノブ・フェーダー・ボタン・ジョグ・LED の割り当て、src/midi.ts の変更、test/midi.mjs の追加）に読む。
---

# DDJ-FLX4（MIDI コントローラ）

Pioneer DDJ-FLX4 を Web MIDI API で受け、VJ 操作に割り当てている。

## 出典と確度

- MIDI の値は Mixxx の DDJ-FLX4 マッピングから取ったもの
  - https://raw.githubusercontent.com/mixxxdj/mixxx/main/res/controllers/Pioneer-DDJ-FLX4.midi.xml
  - https://raw.githubusercontent.com/mixxxdj/mixxx/main/res/controllers/Pioneer-DDJ-FLX4-script.js
- 実機での確認はまだ（テストは Web MIDI のモックのみ）
- 新しい操作を足すときは、上の XML で status / midino を確認してから使う

## MIDI メッセージ

表記は `status / data1`（16進）。Deck 1 = 左 = Deck A、Deck 2 = 右 = Deck B。

### チャンネルごと（Deck 1: CC `0xB0` / Note `0x90`、Deck 2: CC `0xB1` / Note `0x91`）

| 操作 | 種類 | data1 | 備考 |
| --- | --- | --- | --- |
| TEMPO フェーダー | CC 14bit | MSB `0x00` / LSB `0x20` | 中央 ≒ `0x2000`。Mixxx は `rate = 1 - v / 0x2000` と反転して扱う |
| TRIM | CC 14bit | MSB `0x04` / LSB `0x24` | 未使用 |
| EQ HI | CC 14bit | MSB `0x07` / LSB `0x27` | |
| EQ MID | CC 14bit | MSB `0x0B` / LSB `0x2B` | |
| EQ LOW | CC 14bit | MSB `0x0F` / LSB `0x2F` | |
| チャンネルフェーダー | CC 14bit | MSB `0x13` / LSB `0x33` | |
| ジョグ側面 | CC 相対値 | `0x21` | |
| ジョグ天面（VINYL ON） | CC 相対値 | `0x22` | |
| ジョグ天面（VINYL OFF） | CC 相対値 | `0x23` | |
| SHIFT + ジョグ天面 | CC 相対値 | `0x29` | サーチ |
| ジョグタッチ | Note | `0x36` | SHIFT 時は `0x67`。触れると `0x7F`、離すと `0x00` |
| PLAY/PAUSE | Note | `0x0B` | SHIFT 時は `0x0E`。未使用 |
| LOOP IN | Note | `0x10` | SHIFT 時は `0x4C`（Mixxx ではジョグでの IN 調整）。未使用 |
| LOOP OUT | Note | `0x11` | SHIFT 時は `0x4E`（Mixxx ではジョグでの OUT 調整）。未使用 |
| RELOOP/EXIT | Note | `0x4D` | SHIFT 時は `0x50`（Mixxx では reloop_andstop）。未使用 |
| CUE | Note | `0x0C` | SHIFT 時は `0x48`。未使用 |
| SHIFT | Note | `0x3F` | 未使用 |

### ミキサー・その他

| 操作 | status / data1 | 備考 |
| --- | --- | --- |
| クロスフェーダー | `0xB6` / MSB `0x1F`・LSB `0x3F` | 14bit |
| CFX（CH1） | `0xB6` / MSB `0x17`・LSB `0x37` | 14bit。Mixxx では FILTER |
| CFX（CH2） | `0xB6` / MSB `0x18`・LSB `0x38` | 14bit。Mixxx では FILTER |
| BEAT FX LEVEL/DEPTH | `0xB4` / `0x02` | MSB のみ確認。未使用 |
| LOAD（Deck 1 / 2） | `0x96` / `0x46`・`0x47` | 両デッキとも status は `0x96` |
| ブラウズエンコーダ 回転 | `0xB6` / `0x40` | 相対値。Mixxx は SelectKnob（7bit の2の補数: `0x01` = +1、`0x7F` = -1） |
| SHIFT + ブラウズエンコーダ 回転 | `0xB6` / `0x64` | Mixxx では波形ズーム。未使用 |
| ブラウズエンコーダ 押下 | `0x96` / `0x41` | SHIFT 時は `0x42`。未使用 |

### LED（コントローラへ送る）

| LED | status / data1 | 値 |
| --- | --- | --- |
| PLAY | `0x90`・`0x91` / `0x0B` | `0x7F` 点灯 / `0x00` 消灯 |
| CUE | `0x90`・`0x91` / `0x0C` | 同上 |
| SHIFT + PLAY | `0x90`・`0x91` / `0x47` | 同上 |
| SHIFT + CUE | `0x90`・`0x91` / `0x48` | 同上 |
| LOOP IN | `0x90`・`0x91` / `0x10`・`0x4C` | 同上。Mixxx はループ中に 500ms で点滅させる |
| LOOP OUT | `0x90`・`0x91` / `0x11`・`0x4E` | 同上 |
| RELOOP/EXIT | `0x90`・`0x91` / `0x4D`・`0x50` | 同上。Mixxx はループ中に点灯 |
| トラックロード済み | `0x9F` / デッキ番号（0 or 1） | 同上 |

## 値の性質

- 14bit の CC
  - MSB → LSB の順に届く
  - 値は `(MSB << 7) | LSB` で 0〜16383
  - MSB だけでも即反映し、LSB で精度を上げる実装にしている
- ジョグ
  - 相対値で `64` が停止
  - 64 より大きいと順回転、小さいと逆回転（`value - 64` が回転量）
  - メッセージが大量に届く
- ボタン
  - 押下で `0x7F`、離すと `0x00`
  - 押下だけ拾う
- SHIFT
  - 押下中は別の data1 が届く（例: PLAY `0x0B` → `0x0E`）
  - SHIFT の押下状態を自前で持つ必要はない
- 接続時に現在のフェーダー・ノブ位置は送られてこない
  - 一度動かすまでアプリ側は初期値のまま

## このアプリでの割り当て

| DDJ-FLX4 | 動作 | 実装のポイント |
| --- | --- | --- |
| クロスフェーダー | A/B フェーダー | `setFader` |
| ジョグ天面 | 位置調整（1目盛り 20ms） | `JOG_MS_PER_TICK.platter` |
| ジョグ側面（停止中） | 位置調整（1目盛り 5ms） | `JOG_MS_PER_TICK.ring` |
| ジョグ側面（再生中） | 回している間だけ速度を増減（最大 ±10%、TEMPO に掛け合わせ） | `bendJog`、`JOG_BEND_*`、速度は `tempoRates` × `jogBends` を `applyRate` で反映 |
| SHIFT + ジョグ天面 | 位置調整（1目盛り 100ms） | `JOG_MS_PER_TICK.search` |
| ジョグタッチ（再生中） | 押さえている間だけ停止、離すと再開 | `onJogTouch`、`heldByJogTouch`（押さえ中に PLAY を押したら再開しない） |
| PLAY/PAUSE | 再生/停止 + LED | `togglePlay`、LED は `sendStatus` → `updateMidiLeds` |
| LOOP IN / OUT | AB ループの開始点 / 終了点（OUT で開始点へ戻って繰り返し） | `setAbIn`・`setAbOut`、折り返しは `checkAbLoop`（tick と `timeupdate`） |
| RELOOP/EXIT | AB ループを抜ける / 再開 | `toggleAbLoop`、ループ中は IN / OUT の LED を `AB_LED_BLINK_MS` で点滅 |
| TEMPO | 再生速度 ±16%（中央 ±1% は等速） | `TEMPO_RANGE`、`tempoToRate` |
| EQ HI / MID / LOW | R / G / B の強さ（0〜2 倍、中央 ±3% は 1） | `eqKnobToGain` |
| チャンネルフェーダー | 明るさ（0 でブラックアウト、上端 2% は 1） | `volumeToLevel` |
| CFX | エフェクト量 -1〜1（右でグリッチ、左で残像、中央 ±3% は 0） | `cfxToFxAmount`、`setFxAmount` |
| ブラウズエンコーダ | ライブラリの選択を移動（端で止まる、未選択なら回した向きの端から） | `moveLibrarySelection`、`selectedEntryId`、タイルに `.selected` |
| LOAD | 選択中のライブラリ動画をデッキに読み込む | `selectedEntry`、`loadFromLibrary` |

- 未確認事項
  - TEMPO の向き。今は MIDI 値が大きいほど速い（下げるほど速い想定）。逆なら `tempoToRate` を反転する

## 実装の構成

- [src/controllers/ddj-flx4.json](../../../src/controllers/ddj-flx4.json)
  - DDJ-FLX4 の割り当て（どの status / data1 をどの操作・LED に使うか）
  - SHIFT 側の番号も別の項目として並べる
- [src/midi-mapping.ts](../../../src/midi-mapping.ts)
  - 割り当ての型、操作の一覧（`ACTIONS`、種類は button / touch / absolute / relative）
  - JSON の検証（`parseMapping`）と書き出し（`mappingToJson`）、localStorage への保存
- [src/midi.ts](../../../src/midi.ts)
  - Web MIDI の接続（ポート名が割り当ての `match` に合う機器を選ぶ、ユーザーの割り当てを組み込みより優先、抜き差しに追従）
  - 割り当てを引いて MIDI メッセージを解釈（14bit の合成、ジョグの相対値）
  - `MidiHandlers` のコールバックを呼ぶだけで、アプリの状態は持たない
  - LED 送信（`setLed`、同じ値は再送しない）
- [src/midi-editor.ts](../../../src/midi-editor.ts)
  - ヘッダの「MIDI 割り当て」で開く編集画面（実機を操作して割り当てる、JSON の書き出し・読み込み）
- [src/main.ts](../../../src/main.ts) の「MIDI コントローラ」節
  - `createMidiController` にハンドラを渡し、値をアプリの操作に変換
  - ジョグは `JOG_FLUSH_INTERVAL_MS` ごとにまとめてシーク
  - ヘッダの `#btn-midi` に接続状態を表示
- 色・明るさ
  - [src/color.ts](../../../src/color.ts) の SVG `feColorMatrix` フィルタ
  - 明るさは RGB ゲインに掛け合わせ、`color` メッセージで出力ウィンドウへ送る
- 再生速度
  - `rate` メッセージと `sync` の `rate` で出力ウィンドウへ送る
  - [src/output.ts](../../../src/output.ts) は `rate` を基準に追従の微調整を掛ける

## 操作を追加するときの手順

1. Mixxx の XML で status / data1 と 14bit かどうかを確認する
2. `src/midi-mapping.ts`
   - `MidiAction` と `ACTIONS` に操作を追加（種類・デッキごとか・LED を決める）
3. `src/midi.ts`
   - `MidiHandlers` にコールバックを追加
   - `dispatch` に分岐を追加（14bit の合成や相対値の解釈は種類ごとに共通で済む）
4. `src/controllers/ddj-flx4.json` に割り当てを追加
5. `src/main.ts` の `createMidiController` 呼び出しにハンドラを追加
6. 出力ウィンドウに関わるなら `src/protocol.ts` にメッセージを足し、`hello` 受信時にも再送する
7. `test/midi.mjs` にテストを追加
8. `index.html` のヘルプの MIDI 表と `README.md` の MIDI 節を更新する

## テスト

- [test/midi.mjs](../../../test/midi.mjs)
  - `evaluateOnNewDocument` で `navigator.requestMIDIAccess` を差し替える
  - `window.__midi.receive([status, data1, value])` で実機と同じメッセージを流し込む
  - `window.__midi.sent` に LED 送信が溜まる
  - 14bit の操作は `eq(status, msb, value14)` ヘルパで MSB と LSB をまとめて送れる
  - 描画色は Deck A の FX をずれが出ない弱いグリッチ（スライダー値 1）にし、`#fx-canvas` のピクセルで確かめる
  - FX は両デッキとも 0 だと canvas を止める（`hidden` になる）
- 実行は `node test/run.mjs midi`（全体は `npm test`）
