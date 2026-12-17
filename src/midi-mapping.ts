import type { DeckId } from "./protocol";
import flx4 from "./controllers/ddj-flx4.json";

// MIDI コントローラの割り当て（どの MIDI メッセージをどの操作に使うか）
// JSON ファイルとして読み書きでき、機種ごとの違いはすべてここに閉じ込める

export type Led = "play" | "loopIn" | "loopOut" | "reloop";

export type MidiAction =
  | "crossfader"
  | "browse"
  | "play"
  | "loopIn"
  | "loopOut"
  | "reloop"
  | "load"
  | "jogTouch"
  | "tempo"
  | "eqHi"
  | "eqMid"
  | "eqLow"
  | "volume"
  | "cfx"
  | "jogRing"
  | "jogPlatter"
  | "jogSearch";

// button = 押下だけ拾う、touch = 押下と離したときの両方、absolute = フェーダー・ノブ、relative = ジョグ・エンコーダ
export type ActionKind = "button" | "touch" | "absolute" | "relative";

// 相対値の読み方
// offset64 = 64 が停止で差分が回転量、twosComplement = 7bit の2の補数、signMagnitude = 0x40 の bit が符号
export type RelativeEncoding = "offset64" | "twosComplement" | "signMagnitude";

export interface ActionInfo {
  id: MidiAction;
  label: string;
  kind: ActionKind;
  perDeck: boolean;
  // ボタンに対応する LED があれば、割り当て時に同じ番号の LED も足す
  led?: Led;
}

// 編集画面の表示順も兼ねる
export const ACTIONS: readonly ActionInfo[] = [
  { id: "crossfader", label: "クロスフェーダー", kind: "absolute", perDeck: false },
  { id: "browse", label: "ライブラリ選択", kind: "relative", perDeck: false },
  { id: "play", label: "再生/停止", kind: "button", perDeck: true, led: "play" },
  { id: "loopIn", label: "AB ループ IN", kind: "button", perDeck: true, led: "loopIn" },
  { id: "loopOut", label: "AB ループ OUT", kind: "button", perDeck: true, led: "loopOut" },
  { id: "reloop", label: "RELOOP/EXIT", kind: "button", perDeck: true, led: "reloop" },
  { id: "load", label: "ライブラリから読み込み", kind: "button", perDeck: true },
  { id: "tempo", label: "再生速度", kind: "absolute", perDeck: true },
  { id: "eqHi", label: "R の強さ", kind: "absolute", perDeck: true },
  { id: "eqMid", label: "G の強さ", kind: "absolute", perDeck: true },
  { id: "eqLow", label: "B の強さ", kind: "absolute", perDeck: true },
  { id: "volume", label: "明るさ", kind: "absolute", perDeck: true },
  { id: "cfx", label: "エフェクト量", kind: "absolute", perDeck: true },
  { id: "jogPlatter", label: "位置調整（大）/ ジョグ天面", kind: "relative", perDeck: true },
  { id: "jogRing", label: "位置調整（小）・速度ベンド / ジョグ側面", kind: "relative", perDeck: true },
  { id: "jogSearch", label: "位置調整（サーチ）", kind: "relative", perDeck: true },
  { id: "jogTouch", label: "押さえて一時停止 / ジョグタッチ", kind: "touch", perDeck: true },
];

export const LEDS: readonly { id: Led; label: string }[] = [
  { id: "play", label: "再生中" },
  { id: "loopIn", label: "AB ループ IN" },
  { id: "loopOut", label: "AB ループ OUT" },
  { id: "reloop", label: "AB ループ中" },
];

export const ENCODINGS: readonly { id: RelativeEncoding; label: string }[] = [
  { id: "offset64", label: "64 中心" },
  { id: "twosComplement", label: "2の補数" },
  { id: "signMagnitude", label: "符号ビット" },
];

const ACTION_BY_ID = new Map(ACTIONS.map((action) => [action.id, action]));

export function actionInfo(id: MidiAction): ActionInfo {
  return ACTION_BY_ID.get(id)!;
}

export interface InputBinding {
  action: MidiAction;
  deck?: DeckId;
  // ノートオフ（0x8n）はノートオン（0x9n）に揃えて持つ
  status: number;
  data1: number;
  // 14bit の CC なら下位7bit の data1
  lsb?: number;
  encoding?: RelativeEncoding;
}

export interface LedBinding {
  led: Led;
  deck: DeckId;
  status: number;
  data1: number;
  on: number;
  off: number;
}

export interface ControllerMapping {
  id: string;
  name: string;
  // MIDI ポート名にこのいずれかを含む機器で使う
  match: string[];
  inputs: InputBinding[];
  leds: LedBinding[];
  builtin: boolean;
}

const FORMAT_VERSION = 1;
const LED_ON = 0x7f;
const LED_OFF = 0x00;

export function isNoteStatus(status: number): boolean {
  return (status & 0xf0) === 0x90;
}

export function isCcStatus(status: number): boolean {
  return (status & 0xf0) === 0xb0;
}

export function isInputStatus(status: number): boolean {
  return isNoteStatus(status) || isCcStatus(status);
}

// ノートオフを、値 0 のノートオンとして扱う
export function normalizeStatus(status: number): number {
  return (status & 0xf0) === 0x80 ? 0x90 | (status & 0x0f) : status;
}

export function hex(value: number): string {
  return `0x${value.toString(16).toUpperCase().padStart(2, "0")}`;
}

// 割り当ての読み込みに失敗したときに、ユーザーへそのまま見せる
export class MappingError extends Error {}

function fail(message: string): never {
  throw new MappingError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// "0x0B" のような16進文字列と数値のどちらでも受ける
function parseByte(value: unknown, where: string, min: number, max: number): number {
  let n: number;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string" && /^0x[0-9a-f]{1,2}$/i.test(value.trim())) {
    n = parseInt(value.trim().slice(2), 16);
  } else {
    fail(`${where} は "0x0B" のような16進数か数値で書いてください`);
  }
  if (!Number.isInteger(n) || n < min || n > max) {
    fail(`${where} は ${hex(min)}〜${hex(max)} の範囲で書いてください`);
  }
  return n;
}

function parseDeck(value: unknown, where: string): DeckId {
  if (value === "a" || value === "b") return value;
  fail(`${where} の deck は "a" か "b" にしてください`);
}

function parseInput(raw: unknown, index: number): InputBinding {
  const where = `inputs[${index}]`;
  if (!isRecord(raw)) fail(`${where} がオブジェクトではありません`);
  const info = typeof raw.action === "string" ? ACTION_BY_ID.get(raw.action as MidiAction) : undefined;
  if (!info) fail(`${where} の action "${String(raw.action)}" は使えません`);
  const binding: InputBinding = {
    action: info.id,
    status: normalizeStatus(parseByte(raw.status, `${where}.status`, 0x80, 0xbf)),
    data1: parseByte(raw.data1, `${where}.data1`, 0, 0x7f),
  };
  if (info.perDeck) binding.deck = parseDeck(raw.deck, where);
  // ノートで操作できるのはボタンとタッチだけ（値の大きさを持たないため）
  if ((info.kind === "absolute" || info.kind === "relative") && !isCcStatus(binding.status)) {
    fail(`${where} の ${info.id} は CC（0xB0〜0xBF）にしか割り当てられません`);
  }
  if (!isInputStatus(binding.status)) {
    fail(`${where}.status はノート（0x80〜0x9F）か CC（0xB0〜0xBF）にしてください`);
  }
  if (raw.lsb !== undefined) {
    if (info.kind !== "absolute") fail(`${where} の lsb はフェーダー・ノブの操作にだけ書けます`);
    binding.lsb = parseByte(raw.lsb, `${where}.lsb`, 0, 0x7f);
  }
  if (info.kind === "relative") {
    const encoding = raw.encoding ?? "offset64";
    if (!ENCODINGS.some((e) => e.id === encoding)) {
      fail(`${where} の encoding "${String(encoding)}" は使えません`);
    }
    binding.encoding = encoding as RelativeEncoding;
  }
  return binding;
}

function parseLed(raw: unknown, index: number): LedBinding {
  const where = `leds[${index}]`;
  if (!isRecord(raw)) fail(`${where} がオブジェクトではありません`);
  if (!LEDS.some((led) => led.id === raw.led)) fail(`${where} の led "${String(raw.led)}" は使えません`);
  return {
    led: raw.led as Led,
    deck: parseDeck(raw.deck, where),
    status: parseByte(raw.status, `${where}.status`, 0x80, 0xef),
    data1: parseByte(raw.data1, `${where}.data1`, 0, 0x7f),
    on: raw.on === undefined ? LED_ON : parseByte(raw.on, `${where}.on`, 0, 0x7f),
    off: raw.off === undefined ? LED_OFF : parseByte(raw.off, `${where}.off`, 0, 0x7f),
  };
}

// JSON.parse した値を検証して割り当てにする（id はファイルに含めないので呼び出し側が決める）
export function parseMapping(raw: unknown, id: string, builtin = false): ControllerMapping {
  if (!isRecord(raw)) fail("マッピングの JSON がオブジェクトではありません");
  if (raw.version !== undefined && raw.version !== FORMAT_VERSION) {
    fail(`version ${String(raw.version)} のマッピングには対応していません`);
  }
  if (typeof raw.name !== "string" || raw.name.trim() === "") fail("name を書いてください");
  const match = raw.match ?? [];
  if (!Array.isArray(match) || !match.every((m) => typeof m === "string")) {
    fail("match は文字列の配列にしてください");
  }
  const inputs = raw.inputs ?? [];
  const leds = raw.leds ?? [];
  if (!Array.isArray(inputs)) fail("inputs は配列にしてください");
  if (!Array.isArray(leds)) fail("leds は配列にしてください");
  return {
    id,
    name: raw.name.trim(),
    match: match.map((m) => m.trim()).filter((m) => m !== ""),
    inputs: inputs.map(parseInput),
    leds: leds.map(parseLed),
    builtin,
  };
}

// ファイルに書き出す形（数値は仕様書と見比べやすい16進文字列にする）
export function mappingToJson(mapping: ControllerMapping): string {
  const file = {
    version: FORMAT_VERSION,
    name: mapping.name,
    match: mapping.match,
    inputs: mapping.inputs.map((b) => ({
      action: b.action,
      ...(b.deck ? { deck: b.deck } : {}),
      status: hex(b.status),
      data1: hex(b.data1),
      ...(b.lsb !== undefined ? { lsb: hex(b.lsb) } : {}),
      ...(b.encoding ? { encoding: b.encoding } : {}),
    })),
    leds: mapping.leds.map((l) => ({
      led: l.led,
      deck: l.deck,
      status: hex(l.status),
      data1: hex(l.data1),
      ...(l.on !== LED_ON ? { on: hex(l.on) } : {}),
      ...(l.off !== LED_OFF ? { off: hex(l.off) } : {}),
    })),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

export function matchesPort(mapping: ControllerMapping, portName: string): boolean {
  return mapping.match.some((m) => portName.includes(m));
}

export const BUILTIN_MAPPINGS: readonly ControllerMapping[] = [
  parseMapping(flx4, "builtin:ddj-flx4", true),
];

// --- ユーザーの割り当て（localStorage に保存する） ---

const STORAGE_KEY = "browser-vj:midi-mappings";

export function newMappingId(): string {
  return `user:${crypto.randomUUID()}`;
}

export function loadUserMappings(): ControllerMapping[] {
  let stored: unknown;
  try {
    stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(stored)) return [];
  const mappings: ControllerMapping[] = [];
  for (const item of stored) {
    // 壊れた項目があっても他の割り当ては使えるようにする
    try {
      const id = isRecord(item) && typeof item.id === "string" ? item.id : newMappingId();
      mappings.push(parseMapping(item, id));
    } catch {
      // 読めない項目は捨てる
    }
  }
  return mappings;
}

export function saveUserMappings(mappings: ControllerMapping[]): void {
  const stored = mappings.map((m) => ({ id: m.id, ...JSON.parse(mappingToJson(m)) }));
  localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
}
