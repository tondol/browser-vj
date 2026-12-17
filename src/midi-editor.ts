import type { DeckId } from "./protocol";
import type { MidiController, RawMidiMessage } from "./midi";
import {
  ACTIONS,
  BUILTIN_MAPPINGS,
  ENCODINGS,
  LEDS,
  MappingError,
  actionInfo,
  hex,
  isCcStatus,
  isInputStatus,
  isNoteStatus,
  mappingToJson,
  newMappingId,
  parseMapping,
  saveUserMappings,
  type ControllerMapping,
  type InputBinding,
  type Led,
  type MidiAction,
  type RelativeEncoding,
} from "./midi-mapping";

// MIDI 割り当ての編集画面
// 「割り当て」を押してから実機を操作すると、届いたメッセージをその操作に割り当てる

// つまみは MSB と LSB が続けて届くので、最初のメッセージから少し待ってまとめて判定する
const LEARN_SETTLE_MS = 300;

const DECKS: readonly DeckId[] = ["a", "b"];

type LearnTarget =
  | { type: "input"; action: MidiAction; deck?: DeckId }
  | { type: "led"; led: Led; deck: DeckId };

interface Learning {
  target: LearnTarget;
  first: RawMidiMessage | null;
  data1: number;
  lsb?: number;
  values: number[];
  timer: number | null;
}

export interface MidiEditor {
  open(): void;
  // 先頭ほど優先（ユーザーの割り当てを組み込みより優先する）
  allMappings(): ControllerMapping[];
}

function $<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  children: (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

export function formatMessage(status: number, data1: number, lsb?: number): string {
  const type = isNoteStatus(status) ? "Note" : isCcStatus(status) ? "CC" : "MIDI";
  return `${type} ${hex(status)} / ${hex(data1)}${lsb !== undefined ? ` + ${hex(lsb)}` : ""}`;
}

// 相対値の読み方を、届いた値から推測する（違っていれば画面で選び直せる）
function guessEncoding(values: number[]): RelativeEncoding {
  return values.some((v) => v >= 0x30 && v <= 0x50) ? "offset64" : "twosComplement";
}

function bindingKeys(binding: { status: number; data1: number; lsb?: number }): number[] {
  const keys = [(binding.status << 8) | binding.data1];
  if (binding.lsb !== undefined) keys.push((binding.status << 8) | binding.lsb);
  return keys;
}

function fileNameFor(mapping: ControllerMapping): string {
  return `${mapping.name.replace(/[\\/:*?"<>|]/g, "_")}.json`;
}

export function createMidiEditor(midi: MidiController, userMappings: ControllerMapping[]): MidiEditor {
  const dialog = $<HTMLDialogElement>("midi-dialog");
  const select = $<HTMLSelectElement>("midi-mapping-select");
  const nameInput = $<HTMLInputElement>("midi-name");
  const matchInput = $<HTMLInputElement>("midi-match");
  const portList = $<HTMLDataListElement>("midi-port-list");
  const ports = $("midi-ports");
  const monitorLine = $("midi-monitor");
  const message = $("midi-message");
  const readonlyNote = $("midi-readonly");
  const inputTable = $<HTMLTableSectionElement>("midi-input-rows");
  const ledTable = $<HTMLTableSectionElement>("midi-led-rows");
  const importFile = $<HTMLInputElement>("midi-import-file");
  const buttons = {
    duplicate: $<HTMLButtonElement>("btn-midi-duplicate"),
    remove: $<HTMLButtonElement>("btn-midi-delete"),
  };

  let selectedId: string | null = null;
  let learning: Learning | null = null;

  function allMappings(): ControllerMapping[] {
    return [...userMappings, ...BUILTIN_MAPPINGS];
  }

  function selected(): ControllerMapping {
    return allMappings().find((m) => m.id === selectedId) ?? allMappings()[0]!;
  }

  function editable(): ControllerMapping | null {
    const mapping = selected();
    return mapping.builtin ? null : mapping;
  }

  function showMessage(text: string, isError = false): void {
    message.textContent = text;
    message.classList.toggle("error", isError);
  }

  // 保存して、使う割り当てにもすぐ反映する
  function commitChanges(): void {
    saveUserMappings(userMappings);
    midi.setMappings(allMappings());
    render();
  }

  function addMapping(mapping: ControllerMapping): void {
    userMappings.unshift(mapping);
    selectedId = mapping.id;
    commitChanges();
  }

  // --- 割り当ての学習 ---

  function stopLearning(): void {
    if (learning?.timer != null) clearTimeout(learning.timer);
    learning = null;
  }

  function startLearning(target: LearnTarget): void {
    stopLearning();
    learning = { target, first: null, data1: 0, values: [], timer: null };
    showMessage("割り当てたいボタン・つまみを操作してください（もう一度押すと中止）");
    // 未接続でも編集できるよう、ここで MIDI に繋ぐ
    void midi.connect();
    render();
  }

  function isLearning(target: LearnTarget): boolean {
    if (!learning) return false;
    const t = learning.target;
    if (t.type === "input" && target.type === "input") return t.action === target.action && t.deck === target.deck;
    if (t.type === "led" && target.type === "led") return t.led === target.led && t.deck === target.deck;
    return false;
  }

  function assignInput(target: Extract<LearnTarget, { type: "input" }>, binding: InputBinding): void {
    const mapping = editable();
    if (!mapping) return;
    // 1つのボタン・つまみは1つの操作にだけ使う
    const keys = new Set(bindingKeys(binding));
    const replaced = mapping.inputs.filter((b) => bindingKeys(b).some((k) => keys.has(k)));
    mapping.inputs = mapping.inputs.filter((b) => !replaced.includes(b));
    mapping.inputs.push(binding);

    // 付け替えたボタンと同じアドレスにある旧操作の LED も付け替える
    const { status, data1 } = binding;
    const led = actionInfo(target.action).led;
    const sameAddress = (output: { status: number; data1: number }) =>
      output.status === status && output.data1 === data1;
    const oldLed = mapping.leds.find((output) => sameAddress(output) && replaced.some((input) =>
      actionInfo(input.action).led === output.led && input.deck === output.deck &&
      (output.led !== led || output.deck !== target.deck),
    ));
    if (oldLed) mapping.leds = mapping.leds.filter((output) => output !== oldLed);

    // 明示的に設定された送り先を優先し、1つのLEDへ複数の状態を送らない
    if (led && target.deck && isNoteStatus(status) &&
        !mapping.leds.some((output) => sameAddress(output) || (output.led === led && output.deck === target.deck))) {
      mapping.leds.push({ led, deck: target.deck, status, data1, on: oldLed?.on ?? 0x7f, off: oldLed?.off ?? 0x00 });
    }
    const label = formatMessage(binding.status, binding.data1, binding.lsb);
    const moved = replaced.length > 0 ? `（${replaced.map((b) => actionInfo(b.action).label).join("・")} から付け替え）` : "";
    showMessage(`${label} を ${actionInfo(target.action).label} に割り当てました${moved}`);
  }

  function assignLed(target: Extract<LearnTarget, { type: "led" }>, status: number, data1: number): void {
    const mapping = editable();
    if (!mapping) return;
    const exists = mapping.leds.some(
      (l) => l.led === target.led && l.deck === target.deck && l.status === status && l.data1 === data1,
    );
    if (!exists) mapping.leds.push({ led: target.led, deck: target.deck, status, data1, on: 0x7f, off: 0x00 });
    showMessage(`${formatMessage(status, data1)} に LED を送るようにしました`);
  }

  function finishLearning(): void {
    const current = learning;
    if (!current?.first) return;
    const { target, first } = current;
    stopLearning();
    if (target.type === "led") {
      assignLed(target, first.status, first.data1);
    } else {
      const binding: InputBinding = { action: target.action, status: first.status, data1: current.data1 };
      if (target.deck) binding.deck = target.deck;
      const kind = actionInfo(target.action).kind;
      if (kind === "absolute" && current.lsb !== undefined) binding.lsb = current.lsb;
      if (kind === "relative") binding.encoding = guessEncoding(current.values);
      assignInput(target, binding);
    }
    commitChanges();
  }

  function learn(msg: RawMidiMessage): void {
    const current = learning;
    if (!current) return;
    const kind = current.target.type === "led" ? "button" : actionInfo(current.target.action).kind;

    // ボタンは押したときのメッセージだけで決まる
    if (kind === "button" || kind === "touch") {
      if (current.target.type === "input" && !isInputStatus(msg.status)) {
        showMessage("ボタン・タッチ操作にはノートまたは CC を送るものを割り当ててください", true);
        return;
      }
      if (msg.value === 0) return;
      current.first = msg;
      current.data1 = msg.data1;
      finishLearning();
      return;
    }

    // フェーダー・ノブ・ジョグは CC だけを受ける
    if (!isCcStatus(msg.status)) {
      showMessage("この操作にはフェーダー・ノブ・ジョグなど CC を送るものを割り当ててください", true);
      return;
    }
    if (!current.first) {
      current.first = msg;
      current.data1 = msg.data1;
      current.values.push(msg.value);
      current.timer = window.setTimeout(finishLearning, LEARN_SETTLE_MS);
      return;
    }
    if (msg.status !== current.first.status) return;
    if (msg.data1 === current.data1) {
      current.values.push(msg.value);
    } else if (kind === "absolute" && current.lsb === undefined) {
      // 14bit の CC は MSB の data1 + 0x20 に LSB が届く（途中から動かすと LSB が先に届くこともある）
      if (current.data1 < 0x20 && msg.data1 === current.data1 + 0x20) {
        current.lsb = msg.data1;
      } else if (current.data1 >= 0x20 && msg.data1 === current.data1 - 0x20) {
        current.lsb = current.data1;
        current.data1 = msg.data1;
      }
    }
  }

  function onMidiMessage(msg: RawMidiMessage): boolean {
    monitorLine.textContent = `受信: ${formatMessage(msg.status, msg.data1)} = ${hex(msg.value)}（${msg.portName}）`;
    if (!learning) return false;
    learn(msg);
    return true;
  }

  // --- 描画 ---

  function learnButton(target: LearnTarget): HTMLButtonElement {
    const active = isLearning(target);
    const button = el("button", {
      className: `midi-learn${active ? " learning" : ""}`,
      textContent: active ? "操作待ち…" : "＋",
      title: "押してからコントローラを操作すると割り当てる",
      disabled: !editable(),
    });
    button.addEventListener("click", () => {
      if (isLearning(target)) {
        stopLearning();
        showMessage("");
        render();
      } else {
        startLearning(target);
      }
    });
    return button;
  }

  function removeButton(onRemove: () => void): HTMLButtonElement {
    const button = el("button", { className: "midi-remove", textContent: "×", title: "外す", disabled: !editable() });
    button.addEventListener("click", () => {
      onRemove();
      commitChanges();
    });
    return button;
  }

  function inputChip(mapping: ControllerMapping, binding: InputBinding): HTMLElement {
    const chip = el("span", { className: "midi-chip" }, [formatMessage(binding.status, binding.data1, binding.lsb)]);
    if (binding.encoding) {
      const encoding = el("select", { title: "相対値の読み方（回す向きが逆なら変える）", disabled: !editable() });
      for (const e of ENCODINGS) encoding.append(el("option", { value: e.id, textContent: e.label }));
      encoding.value = binding.encoding;
      encoding.addEventListener("change", () => {
        binding.encoding = encoding.value as RelativeEncoding;
        commitChanges();
      });
      chip.append(encoding);
    }
    chip.append(removeButton(() => (mapping.inputs = mapping.inputs.filter((b) => b !== binding))));
    return chip;
  }

  function inputCell(mapping: ControllerMapping, action: MidiAction, deck?: DeckId): HTMLTableCellElement {
    const cell = el("td", { className: "midi-cell" });
    cell.dataset.action = action;
    if (deck) cell.dataset.deck = deck;
    for (const binding of mapping.inputs) {
      if (binding.action === action && binding.deck === deck) cell.append(inputChip(mapping, binding));
    }
    cell.append(learnButton({ type: "input", action, deck }));
    return cell;
  }

  function ledCell(mapping: ControllerMapping, led: Led, deck: DeckId): HTMLTableCellElement {
    const cell = el("td", { className: "midi-cell" });
    cell.dataset.led = led;
    cell.dataset.deck = deck;
    for (const target of mapping.leds) {
      if (target.led !== led || target.deck !== deck) continue;
      const chip = el("span", { className: "midi-chip" }, [`${hex(target.status)} / ${hex(target.data1)}`]);
      chip.append(removeButton(() => (mapping.leds = mapping.leds.filter((l) => l !== target))));
      cell.append(chip);
    }
    cell.append(learnButton({ type: "led", led, deck }));
    return cell;
  }

  function renderPorts(): void {
    const names = midi.inputNames();
    portList.replaceChildren(...names.map((name) => el("option", { value: name })));
    const activeId = midi.activeMappingId();
    const active = allMappings().find((m) => m.id === activeId);
    ports.textContent =
      names.length === 0
        ? "MIDI 機器が見つかりません（繋いでから開き直してください）"
        : `接続中の機器: ${names.join("、")}${active ? `（「${active.name}」を使用中）` : "（合うマッピングなし）"}`;
  }

  function render(): void {
    const mappings = allMappings();
    const activeId = midi.activeMappingId();
    if (!mappings.some((m) => m.id === selectedId)) selectedId = activeId ?? mappings[0]!.id;
    select.replaceChildren(
      ...mappings.map((m) => {
        const tags = [m.builtin ? "組み込み" : "", m.id === activeId ? "使用中" : ""].filter(Boolean);
        return el("option", { value: m.id, textContent: tags.length ? `${m.name}（${tags.join("・")}）` : m.name });
      }),
    );
    select.value = selectedId!;

    const mapping = selected();
    const canEdit = !mapping.builtin;
    // 入力中の欄は書き換えない（カーソル位置が飛ぶため）
    if (document.activeElement !== nameInput) nameInput.value = mapping.name;
    if (document.activeElement !== matchInput) matchInput.value = mapping.match.join(", ");
    nameInput.disabled = !canEdit;
    matchInput.disabled = !canEdit;
    readonlyNote.hidden = canEdit;
    buttons.remove.disabled = !canEdit;

    inputTable.replaceChildren(
      ...ACTIONS.map((action) => {
        const row = el("tr", {}, [el("th", { textContent: action.label })]);
        if (action.perDeck) {
          for (const deck of DECKS) row.append(inputCell(mapping, action.id, deck));
        } else {
          const cell = inputCell(mapping, action.id);
          cell.colSpan = 2;
          row.append(cell);
        }
        return row;
      }),
    );
    ledTable.replaceChildren(
      ...LEDS.map((led) =>
        el("tr", {}, [el("th", { textContent: led.label }), ...DECKS.map((deck) => ledCell(mapping, led.id, deck))]),
      ),
    );
    renderPorts();
  }

  // --- ツールバー ---

  select.addEventListener("change", () => {
    stopLearning();
    selectedId = select.value;
    showMessage("");
    render();
  });

  nameInput.addEventListener("change", () => {
    const mapping = editable();
    if (!mapping) return;
    mapping.name = nameInput.value.trim() || "名前なし";
    commitChanges();
  });

  matchInput.addEventListener("change", () => {
    const mapping = editable();
    if (!mapping) return;
    mapping.match = matchInput.value
      .split(",")
      .map((m) => m.trim())
      .filter((m) => m !== "");
    commitChanges();
  });

  $("btn-midi-new").addEventListener("click", () => {
    const port = midi.inputNames()[0];
    addMapping({
      id: newMappingId(),
      name: port ?? "新しいマッピング",
      match: port ? [port] : [],
      inputs: [],
      leds: [],
      builtin: false,
    });
    showMessage("新しいマッピングを作りました。各操作の「＋」を押してからコントローラを操作してください");
  });

  buttons.duplicate.addEventListener("click", () => {
    const source = selected();
    const copy = parseMapping(JSON.parse(mappingToJson(source)), newMappingId());
    copy.name = `${source.name}（コピー）`;
    addMapping(copy);
    showMessage(`「${source.name}」を複製しました`);
  });

  buttons.remove.addEventListener("click", () => {
    const mapping = editable();
    if (!mapping || !confirm(`「${mapping.name}」を削除しますか？`)) return;
    stopLearning();
    userMappings.splice(userMappings.indexOf(mapping), 1);
    selectedId = null;
    commitChanges();
    showMessage(`「${mapping.name}」を削除しました`);
  });

  $("btn-midi-export").addEventListener("click", () => {
    const mapping = selected();
    const url = URL.createObjectURL(new Blob([mappingToJson(mapping)], { type: "application/json" }));
    const link = el("a", { href: url, download: fileNameFor(mapping) });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  });

  $("btn-midi-import").addEventListener("click", () => importFile.click());
  importFile.addEventListener("change", async () => {
    const file = importFile.files?.[0];
    importFile.value = "";
    if (!file) return;
    let raw: unknown;
    try {
      raw = JSON.parse(await file.text());
    } catch {
      showMessage(`${file.name} を JSON として読めませんでした`, true);
      return;
    }
    try {
      const mapping = parseMapping(raw, newMappingId());
      addMapping(mapping);
      showMessage(`「${mapping.name}」を読み込みました`);
    } catch (error) {
      if (!(error instanceof MappingError)) throw error;
      showMessage(`${file.name} を読み込めませんでした: ${error.message}`, true);
    }
  });

  $("btn-midi-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    stopLearning();
    midi.setMonitor(null);
  });

  function open(): void {
    selectedId = midi.activeMappingId() ?? selectedId;
    showMessage("");
    monitorLine.textContent = "受信: —";
    midi.setMonitor(onMidiMessage);
    dialog.showModal();
    render();
    // 未許可なら許可を求め、繋がったら機器の一覧を出し直す
    void midi.connect().then(render);
  }

  return { open, allMappings };
}
