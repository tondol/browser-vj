import type { DeckId } from "./protocol";

// デッキごとの RGB ゲイン（1 で元の色、0 でその色を消す、2 で倍）
export interface RgbGain {
  r: number;
  g: number;
  b: number;
}

export const NEUTRAL_GAIN: RgbGain = { r: 1, g: 1, b: 1 };

const SVG_NS = "http://www.w3.org/2000/svg";

export function colorFilterId(deck: DeckId): string {
  return `rgb-gain-${deck}`;
}

function isNeutral(gain: RgbGain): boolean {
  return gain.r === 1 && gain.g === 1 && gain.b === 1;
}

function matrixValues(gain: RgbGain): string {
  return [
    `${gain.r} 0 0 0 0`,
    `0 ${gain.g} 0 0 0`,
    `0 0 ${gain.b} 0 0`,
    "0 0 0 1 0",
  ].join(" ");
}

// 各チャンネルを掛け算する SVG フィルタを用意し、CSS / Canvas の filter から url(#id) で参照する
// 返り値の関数でゲインを更新する
export function createColorFilters(): (deck: DeckId, gain: RgbGain) => void {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "0");
  svg.setAttribute("height", "0");
  svg.style.position = "absolute";
  const matrices = {} as Record<DeckId, SVGFEColorMatrixElement>;
  for (const deck of ["a", "b"] as const) {
    const filter = document.createElementNS(SVG_NS, "filter");
    filter.id = colorFilterId(deck);
    // 既定の linearRGB だと中間調の見え方が変わるので sRGB のまま掛ける
    filter.setAttribute("color-interpolation-filters", "sRGB");
    const matrix = document.createElementNS(SVG_NS, "feColorMatrix");
    matrix.setAttribute("type", "matrix");
    matrix.setAttribute("values", matrixValues(NEUTRAL_GAIN));
    filter.append(matrix);
    svg.append(filter);
    matrices[deck] = matrix;
  }
  document.body.append(svg);
  return (deck, gain) => matrices[deck].setAttribute("values", matrixValues(gain));
}

// 元の色のときはフィルタを外し、GPU 合成だけの軽い経路に戻す
export function colorFilterCss(deck: DeckId, gain: RgbGain): string {
  return isNeutral(gain) ? "none" : `url(#${colorFilterId(deck)})`;
}
