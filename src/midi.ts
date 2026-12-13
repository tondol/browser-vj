import type { DeckId } from "./protocol";
import {
  actionInfo,
  matchesPort,
  normalizeStatus,
  type ControllerMapping,
  type InputBinding,
  type Led,
  type RelativeEncoding,
} from "./midi-mapping";

export type { Led } from "./midi-mapping";

// MIDI コントローラを Web MIDI API で受ける
// どのメッセージをどの操作に使うかは ControllerMapping（JSON）で決める

const FOURTEEN_BIT_MAX = 0x3fff;
const SEVEN_BIT_MAX = 0x7f;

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
  // deviceName は使っている MIDI ポート名、mappingName は使っている割り当ての名前
  onStateChange(state: MidiState, deviceName?: string, mappingName?: string): void;
}

// 受信したメッセージ（ノートオフはノートオンの値 0 に揃えてある）
export interface RawMidiMessage {
  portName: string;
  status: number;
  data1: number;
  value: number;
}

// true を返すと、そのメッセージはアプリの操作に流さない
export type MidiMonitor = (message: RawMidiMessage) => boolean;

export interface MidiController {
  // ユーザー操作起点で呼ぶ（初回は Chrome の許可プロンプトが出る）
  connect(): Promise<void>;
  setLed(deck: DeckId, led: Led, on: boolean): void;
  // 先頭ほど優先して、ポート名に合う割り当てを使う
  setMappings(mappings: readonly ControllerMapping[]): void;
  // 割り当ての編集画面から、どの機器のメッセージも覗けるようにする
  setMonitor(monitor: MidiMonitor | null): void;
  inputNames(): string[];
  activeMappingId(): string | null;
}

// 届いたメッセージから、どの割り当てのどの部分かを引く
interface Route {
  binding: InputBinding;
  part: "main" | "lsb";
}

function routeKey(status: number, data1: number): number {
  return (status << 8) | data1;
}

function buildRoutes(mapping: ControllerMapping | null): Map<number, Route[]> {
  const routes = new Map<number, Route[]>();
  const add = (key: number, route: Route) => {
    const list = routes.get(key);
    if (list) list.push(route);
    else routes.set(key, [route]);
  };
  for (const binding of mapping?.inputs ?? []) {
    add(routeKey(binding.status, binding.data1), { binding, part: "main" });
    if (binding.lsb !== undefined) add(routeKey(binding.status, binding.lsb), { binding, part: "lsb" });
  }
  return routes;
}

// 相対値を回転量にする（正で順回転）
export function decodeRelative(value: number, encoding: RelativeEncoding): number {
  switch (encoding) {
    case "offset64":
      return value - 0x40;
    case "twosComplement":
      return value < 0x40 ? value : value - 0x80;
    case "signMagnitude":
      return value & 0x40 ? -(value & 0x3f) : value & 0x3f;
  }
}

const JOG_KIND: Partial<Record<InputBinding["action"], JogKind>> = {
  jogRing: "ring",
  jogPlatter: "platter",
  jogSearch: "search",
};

const EQ_BAND: Partial<Record<InputBinding["action"], EqBand>> = {
  eqHi: "hi",
  eqMid: "mid",
  eqLow: "low",
};

export function createMidiController(
  handlers: MidiHandlers,
  initialMappings: readonly ControllerMapping[],
): MidiController {
  let access: MIDIAccess | null = null;
  let mappings = initialMappings;
  let mapping: ControllerMapping | null = null;
  let routes = buildRoutes(null);
  let input: MIDIInput | null = null;
  let output: MIDIOutput | null = null;
  let monitor: MidiMonitor | null = null;
  // 14bit の CC は MSB → LSB の順に届くので、割り当てごとに MSB を覚えておく
  const msbValues = new WeakMap<InputBinding, number>();
  // 実機の LED 状態は不明なので、未送信（undefined）なら必ず送る
  const leds = new Map<string, boolean>();

  const supported = typeof navigator.requestMIDIAccess === "function";

  function dispatch(binding: InputBinding, value: number): void {
    const deck = binding.deck ?? "a";
    switch (binding.action) {
      case "crossfader":
        return handlers.onCrossfader(value);
      case "browse":
        return handlers.onBrowse(value);
      case "play":
        return handlers.onPlay(deck);
      case "loopIn":
        return handlers.onLoopIn(deck);
      case "loopOut":
        return handlers.onLoopOut(deck);
      case "reloop":
        return handlers.onReloop(deck);
      case "load":
        return handlers.onLoad(deck);
      case "jogTouch":
        return handlers.onJogTouch(deck, value > 0);
      case "tempo":
        return handlers.onTempo(deck, value);
      case "volume":
        return handlers.onVolume(deck, value);
      case "cfx":
        return handlers.onCfx(deck, value);
      case "eqHi":
      case "eqMid":
      case "eqLow":
        return handlers.onEq(deck, EQ_BAND[binding.action]!, value);
      case "jogRing":
      case "jogPlatter":
      case "jogSearch":
        return handlers.onJog(deck, value, JOG_KIND[binding.action]!);
    }
  }

  function handleRoute({ binding, part }: Route, value: number): void {
    switch (actionInfo(binding.action).kind) {
      case "button":
        // 押下で 0 より大きい値、離すと 0 が届くので押下だけ拾う
        if (value > 0) dispatch(binding, value);
        return;
      case "touch":
        dispatch(binding, value);
        return;
      case "relative": {
        const ticks = decodeRelative(value, binding.encoding ?? "offset64");
        if (ticks !== 0) dispatch(binding, ticks);
        return;
      }
      case "absolute":
        if (binding.lsb === undefined) {
          dispatch(binding, value / SEVEN_BIT_MAX);
        } else if (part === "main") {
          // MSB だけでも追従させ、LSB が来たら精度を上げる
          msbValues.set(binding, value);
          dispatch(binding, (value << 7) / FOURTEEN_BIT_MAX);
        } else {
          dispatch(binding, (((msbValues.get(binding) ?? 0) << 7) | value) / FOURTEEN_BIT_MAX);
        }
        return;
    }
  }

  function handleMessage(port: MIDIInput, event: MIDIMessageEvent): void {
    const data = event.data;
    if (!data || data.length < 3) return;
    const rawStatus = data[0]!;
    // クロックなどのシステムメッセージは扱わない
    if (rawStatus >= 0xf0) return;
    const status = normalizeStatus(rawStatus);
    const data1 = data[1]!;
    const value = status === rawStatus ? data[2]! : 0;

    const message = { portName: port.name ?? "", status, data1, value };
    if (monitor?.(message)) return;
    if (port !== input) return;
    for (const route of routes.get(routeKey(status, data1)) ?? []) handleRoute(route, value);
  }

  function connectedPorts<T extends MIDIPort>(ports: Iterable<T>): T[] {
    return [...ports].filter((port) => port.state === "connected");
  }

  // 抜き差しや割り当ての変更に追従して、使う機器と割り当てを選び直す
  function bind(): void {
    if (!access) return;
    const inputs = connectedPorts(access.inputs.values());
    // 編集画面で覗けるよう、割り当てのない機器も含めてすべて受ける
    for (const port of inputs) port.onmidimessage = (event) => handleMessage(port, event);

    let nextMapping: ControllerMapping | null = null;
    let nextInput: MIDIInput | null = null;
    for (const candidate of mappings) {
      const port = inputs.find((p) => matchesPort(candidate, p.name ?? ""));
      if (port) {
        nextMapping = candidate;
        nextInput = port;
        break;
      }
    }
    const nextOutput = nextMapping
      ? (connectedPorts(access.outputs.values()).find((p) => matchesPort(nextMapping, p.name ?? "")) ?? null)
      : null;

    if (nextMapping !== mapping || nextOutput !== output) {
      // 繋ぎ直した機器や変えた割り当てへ LED 状態を送り直す
      leds.clear();
    }
    mapping = nextMapping;
    routes = buildRoutes(mapping);
    input = nextInput;
    output = nextOutput;

    if (input && mapping) {
      handlers.onStateChange("connected", input.name ?? mapping.name, mapping.name);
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
    if (!output || !mapping || leds.get(key) === on) return;
    leds.set(key, on);
    for (const target of mapping.leds) {
      if (target.deck === deck && target.led === led) {
        output.send([target.status, target.data1, on ? target.on : target.off]);
      }
    }
  }

  function setMappings(next: readonly ControllerMapping[]): void {
    mappings = next;
    // 同じ割り当てを編集した場合も LED を送り直す
    mapping = null;
    bind();
  }

  function inputNames(): string[] {
    if (!access) return [];
    return connectedPorts(access.inputs.values()).map((port) => port.name ?? "");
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

  return {
    connect,
    setLed,
    setMappings,
    setMonitor: (next) => {
      monitor = next;
    },
    inputNames,
    activeMappingId: () => mapping?.id ?? null,
  };
}
