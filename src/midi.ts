import type { DeckId } from "./protocol";

// Pioneer DDJ-FLX4 を Web MIDI API で受ける
// MIDI メッセージの値は Mixxx の DDJ-FLX4 マッピング（Pioneer-DDJ-FLX4.midi.xml）準拠

const DEVICE_NAME = "DDJ-FLX4";

const NOTE_STATUS_TO_DECK: Record<number, DeckId> = { 0x90: "a", 0x91: "b" };
const CC_STATUS_TO_DECK: Record<number, DeckId> = { 0xb0: "a", 0xb1: "b" };
const DECK_TO_NOTE_STATUS: Record<DeckId, number> = { a: 0x90, b: 0x91 };

const CC_STATUS_MIXER = 0xb6;
const CC_CROSSFADER_MSB = 0x1f;
const CC_CROSSFADER_LSB = 0x3f;

// CFX ノブ（Mixxx では FILTER、14bit）はミキサーの status でチャンネルごとに data1 が違う
const CC_CFX_MSB_TO_DECK: Record<number, DeckId> = { 0x17: "a", 0x18: "b" };
const CC_CFX_LSB_TO_DECK: Record<number, DeckId> = { 0x37: "a", 0x38: "b" };

// 最上部中央のブラウズエンコーダ（相対値: 1〜63 で順回転、65〜127 で逆回転）
const CC_BROWSE = 0x40;

// LOAD ボタンは両デッキとも同じ status で data1 が違う
const NOTE_STATUS_BROWSER = 0x96;
const NOTE_LOAD_TO_DECK: Record<number, DeckId> = { 0x46: "a", 0x47: "b" };

const CC_JOG_RING = 0x21; // ジョグ側面
const CC_JOG_PLATTER = 0x22; // ジョグ天面（VINYL モード ON）
const CC_JOG_PLATTER_BEND = 0x23; // ジョグ天面（VINYL モード OFF）
const CC_JOG_SEARCH = 0x29; // SHIFT + ジョグ天面

// EQ ノブ（14bit: MSB と LSB は 0x20 違い）
const CC_EQ_MSB_TO_BAND: Record<number, EqBand> = { 0x07: "hi", 0x0b: "mid", 0x0f: "low" };
const CC_EQ_LSB_TO_BAND: Record<number, EqBand> = { 0x27: "hi", 0x2b: "mid", 0x2f: "low" };

// TEMPO フェーダー（14bit）
const CC_TEMPO_MSB = 0x00;
const CC_TEMPO_LSB = 0x20;

// チャンネルフェーダー（14bit）
const CC_VOLUME_MSB = 0x13;
const CC_VOLUME_LSB = 0x33;

const NOTE_PLAY = 0x0b;
// LOOP セクション（IN / OUT / RELOOP・EXIT）
const NOTE_LOOP_IN = 0x10;
const NOTE_LOOP_OUT = 0x11;
const NOTE_RELOOP = 0x4d;
// ジョグ天面のタッチ（SHIFT 押下中は別の番号で届く）
const NOTE_JOG_TOUCH = 0x36;
const NOTE_JOG_TOUCH_SHIFT = 0x67;

// ジョグは相対値で 64 が停止、64 より大きいと順回転・小さいと逆回転
const JOG_CENTER = 64;

const FOURTEEN_BIT_MAX = 0x3fff;

// LED ごとの data1（SHIFT 押下中の表示も揃えるため、SHIFT 側の番号にも送る）
const LED_NOTES: Record<Led, number[]> = {
  play: [NOTE_PLAY],
  loopIn: [NOTE_LOOP_IN, 0x4c],
  loopOut: [NOTE_LOOP_OUT, 0x4e],
  reloop: [NOTE_RELOOP, 0x50],
};

export type Led = "play" | "loopIn" | "loopOut" | "reloop";

// ring = 側面、platter = 天面、search = SHIFT + 天面
export type JogKind = "ring" | "platter" | "search";

export type EqBand = "hi" | "mid" | "low";

export type MidiState = "unsupported" | "idle" | "denied" | "not-found" | "connected";

export interface MidiHandlers {
  // 0 = A, 1 = B
  onCrossfader(value: number): void;
  // ticks は回転量（正で順方向）、kind は回した場所
  onJog(deck: DeckId, ticks: number, kind: JogKind): void;
  onPlay(deck: DeckId): void;
  onLoopIn(deck: DeckId): void;
  onLoopOut(deck: DeckId): void;
  onReloop(deck: DeckId): void;
  // ジョグ天面に触れたら true、離したら false
  onJogTouch(deck: DeckId, touched: boolean): void;
  // 0 = 左いっぱい、0.5 = 中央、1 = 右いっぱい
  onEq(deck: DeckId, band: EqBand, value: number): void;
  // 0 = 下いっぱい、1 = 上いっぱい
  onVolume(deck: DeckId, value: number): void;
  // MIDI の値をそのまま 0〜1 にしたもの（0.5 が中央）
  onTempo(deck: DeckId, value: number): void;
  // 0 = 左いっぱい、0.5 = 中央、1 = 右いっぱい
  onCfx(deck: DeckId, value: number): void;
  // steps は回転量（正で順回転 = 時計回り）
  onBrowse(steps: number): void;
  onLoad(deck: DeckId): void;
  onStateChange(state: MidiState, deviceName?: string): void;
}

export interface MidiController {
  // ユーザー操作起点で呼ぶ（初回は Chrome の許可プロンプトが出る）
  connect(): Promise<void>;
  setLed(deck: DeckId, led: Led, on: boolean): void;
}

export function createMidiController(handlers: MidiHandlers): MidiController {
  let access: MIDIAccess | null = null;
  let input: MIDIInput | null = null;
  let output: MIDIOutput | null = null;
  let crossfaderMsb = 0;
  const eqMsb: Record<DeckId, Record<EqBand, number>> = {
    a: { hi: 0, mid: 0, low: 0 },
    b: { hi: 0, mid: 0, low: 0 },
  };
  const volumeMsb: Record<DeckId, number> = { a: 0, b: 0 };
  const tempoMsb: Record<DeckId, number> = { a: 0, b: 0 };
  const cfxMsb: Record<DeckId, number> = { a: 0, b: 0 };
  // 実機の LED 状態は不明なので、未送信（undefined）なら必ず送る
  const leds = new Map<string, boolean>();

  const supported = typeof navigator.requestMIDIAccess === "function";

  function handleMessage(event: MIDIMessageEvent): void {
    const data = event.data;
    if (!data || data.length < 3) return;
    const status = data[0]!;
    const number = data[1]!;
    const value = data[2]!;

    if (status === CC_STATUS_MIXER) {
      // 14bit 値は MSB → LSB の順に届く
      // MSB だけでも追従させ、LSB が来たら精度を上げる
      if (number === CC_CROSSFADER_MSB) {
        crossfaderMsb = value;
        handlers.onCrossfader((value << 7) / FOURTEEN_BIT_MAX);
      } else if (number === CC_CROSSFADER_LSB) {
        handlers.onCrossfader(((crossfaderMsb << 7) | value) / FOURTEEN_BIT_MAX);
      }
      const cfxDeck = CC_CFX_MSB_TO_DECK[number];
      if (cfxDeck) {
        cfxMsb[cfxDeck] = value;
        handlers.onCfx(cfxDeck, (value << 7) / FOURTEEN_BIT_MAX);
      }
      const cfxLsbDeck = CC_CFX_LSB_TO_DECK[number];
      if (cfxLsbDeck) {
        handlers.onCfx(cfxLsbDeck, ((cfxMsb[cfxLsbDeck] << 7) | value) / FOURTEEN_BIT_MAX);
      }
      // 7bit の2の補数として読む（0x01 = +1、0x7F = -1）
      if (number === CC_BROWSE && value !== 0) {
        handlers.onBrowse(value < 0x40 ? value : value - 0x80);
      }
      return;
    }

    if (status === NOTE_STATUS_BROWSER) {
      const loadDeck = NOTE_LOAD_TO_DECK[number];
      if (loadDeck && value > 0) handlers.onLoad(loadDeck);
      return;
    }

    const ccDeck = CC_STATUS_TO_DECK[status];
    if (ccDeck) {
      const msbBand = CC_EQ_MSB_TO_BAND[number];
      if (msbBand) {
        eqMsb[ccDeck][msbBand] = value;
        handlers.onEq(ccDeck, msbBand, (value << 7) / FOURTEEN_BIT_MAX);
        return;
      }
      const lsbBand = CC_EQ_LSB_TO_BAND[number];
      if (lsbBand) {
        const full = (eqMsb[ccDeck][lsbBand] << 7) | value;
        handlers.onEq(ccDeck, lsbBand, full / FOURTEEN_BIT_MAX);
        return;
      }
      switch (number) {
        case CC_VOLUME_MSB:
          volumeMsb[ccDeck] = value;
          handlers.onVolume(ccDeck, (value << 7) / FOURTEEN_BIT_MAX);
          break;
        case CC_VOLUME_LSB:
          handlers.onVolume(ccDeck, ((volumeMsb[ccDeck] << 7) | value) / FOURTEEN_BIT_MAX);
          break;
        case CC_TEMPO_MSB:
          tempoMsb[ccDeck] = value;
          handlers.onTempo(ccDeck, (value << 7) / FOURTEEN_BIT_MAX);
          break;
        case CC_TEMPO_LSB:
          handlers.onTempo(ccDeck, ((tempoMsb[ccDeck] << 7) | value) / FOURTEEN_BIT_MAX);
          break;
        case CC_JOG_RING:
          handlers.onJog(ccDeck, value - JOG_CENTER, "ring");
          break;
        case CC_JOG_PLATTER:
        case CC_JOG_PLATTER_BEND:
          handlers.onJog(ccDeck, value - JOG_CENTER, "platter");
          break;
        case CC_JOG_SEARCH:
          handlers.onJog(ccDeck, value - JOG_CENTER, "search");
          break;
      }
      return;
    }

    const noteDeck = NOTE_STATUS_TO_DECK[status];
    if (!noteDeck) return;
    // ボタンは押下で 0x7F、離すと 0x00 が届くので押下だけ拾う
    if (value > 0) {
      switch (number) {
        case NOTE_PLAY:
          handlers.onPlay(noteDeck);
          break;
        case NOTE_LOOP_IN:
          handlers.onLoopIn(noteDeck);
          break;
        case NOTE_LOOP_OUT:
          handlers.onLoopOut(noteDeck);
          break;
        case NOTE_RELOOP:
          handlers.onReloop(noteDeck);
          break;
      }
    }
    // タッチは触れた・離したの両方を拾う
    if (number === NOTE_JOG_TOUCH || number === NOTE_JOG_TOUCH_SHIFT) {
      handlers.onJogTouch(noteDeck, value > 0);
    }
  }

  function findPort<T extends MIDIPort>(ports: Iterable<T>): T | null {
    for (const port of ports) {
      if (port.state === "connected" && port.name?.includes(DEVICE_NAME)) return port;
    }
    return null;
  }

  // 抜き差しに追従して入出力ポートを選び直す
  function bind(): void {
    if (!access) return;
    const nextInput = findPort(access.inputs.values());
    if (nextInput !== input) {
      if (input) input.onmidimessage = null;
      input = nextInput;
      if (input) input.onmidimessage = handleMessage;
    }
    const nextOutput = findPort(access.outputs.values());
    if (nextOutput !== output) {
      output = nextOutput;
      // 繋ぎ直した機器へ LED 状態を送り直す
      leds.clear();
    }
    if (input) {
      handlers.onStateChange("connected", input.name ?? DEVICE_NAME);
    } else {
      handlers.onStateChange("not-found");
    }
  }

  async function connect(): Promise<void> {
    if (!supported) {
      handlers.onStateChange("unsupported");
      return;
    }
    if (access) {
      bind();
      return;
    }
    try {
      access = await navigator.requestMIDIAccess({ sysex: false });
    } catch {
      handlers.onStateChange("denied");
      return;
    }
    access.onstatechange = () => bind();
    bind();
  }

  function setLed(deck: DeckId, led: Led, on: boolean): void {
    const key = `${deck}:${led}`;
    if (!output || leds.get(key) === on) return;
    leds.set(key, on);
    for (const note of LED_NOTES[led]) {
      output.send([DECK_TO_NOTE_STATUS[deck], note, on ? 0x7f : 0x00]);
    }
  }

  handlers.onStateChange(supported ? "idle" : "unsupported");

  // 許可済みならプロンプトなしで繋がるので、起動時に自動接続する
  if (supported && navigator.permissions) {
    navigator.permissions
      .query({ name: "midi" as PermissionName })
      .then((status) => {
        if (status.state === "granted") void connect();
      })
      .catch(() => {
        // permissions.query が midi を知らない環境では手動接続に任せる
      });
  }

  return { connect, setLed };
}
