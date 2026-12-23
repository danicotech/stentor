// 卡片繪圖的共用工具:色票、字型名、文字排版、進度條、星空與極光。
//
// 這裡只有「怎麼畫一個元素」,不決定版面;版面在 card-styles.ts。
// 兩組色票:plum / amber 是視覺規範的 token(theatron tokens.md),
// sky 系是 2026-10-31 使用者為卡片指定的星空極光配色(淡藍綠主色、深靛藍底)。

import { createCanvas, type Canvas, type Image, type SKRSContext2D } from '@napi-rs/canvas';

import { formatDuration } from './embeds.ts';
import type { LoopMode, Track } from './types.ts';

export type Ctx = SKRSContext2D;

export interface CardInput {
  readonly track: Track;
  readonly elapsedMs: number;
  readonly paused: boolean;
  readonly volume: number;
  readonly queueLength: number;
  readonly loop: LoopMode;
}

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 420;

export const PALETTE = {
  plum900: '#17101F',
  plum800: '#241A30',
  plum700: '#2F2340',
  plum500: '#4A3A5E',
  plum300: '#A292B5',
  plum050: '#F0E8F5',
  amber: '#FFC145',
  mint: '#3DE0A8',
  rose: '#FF4D6D',
  white: '#FFFFFF',
  // 星空極光
  sky900: '#060B24',
  sky800: '#0C1745',
  sky700: '#152462',
  sky500: '#2A3F8F',
  sky300: '#9FB8D8',
  aqua: '#7FF5E3',
  teal: '#3DE0C8',
  violet: '#8E7CFF',
  pink: '#FF8AD4',
} as const;

export const FONT_TEXT = 'JhengHei';
export const FONT_MONO = 'Mono';
/** 手寫字(theatron 的 guanju-brush),拍立得用;沒載到就退回 FONT_TEXT。 */
export const FONT_BRUSH = 'Brush';

export const LOOP_TEXT: Record<LoopMode, string> = {
  off: '不循環',
  one: '單曲循環',
  all: '全部循環',
};

export function stateLabel(input: CardInput): string {
  return input.paused ? 'PAUSED' : 'NOW PLAYING';
}

// ── 基本形狀 ───────────────────────────────────────────────────────────

export function roundRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/** 有投影的圓角紙卡,上面一層很淡的斜紋。 */
export function drawPaper(
  ctx: Ctx,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fill: string,
): void {
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.5)';
  ctx.shadowBlur = 30;
  ctx.shadowOffsetY = 8;
  roundRect(ctx, x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.restore();
  ctx.save();
  roundRect(ctx, x, y, w, h, r);
  ctx.clip();
  ctx.strokeStyle = 'rgba(23,16,31,0.025)';
  ctx.lineWidth = 1;
  const slant = h + 48;
  for (let at = Math.floor((x - slant) / 14) * 14; at < x + w; at += 14) {
    ctx.beginPath();
    ctx.moveTo(at, y);
    ctx.lineTo(at + slant, y + h);
    ctx.stroke();
  }
  ctx.restore();
}

/** 有投影的方角相紙。 */
export function drawPhotoPaper(
  ctx: Ctx,
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string,
): void {
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = 34;
  ctx.shadowOffsetY = 12;
  ctx.fillStyle = fill;
  ctx.fillRect(x, y, w, h);
  ctx.restore();
}

/** 接下來畫的東西都繞著這一點轉。呼叫端自己 save / restore。 */
export function rotateAbout(ctx: Ctx, cx: number, cy: number, angle: number): void {
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  ctx.translate(-cx, -cy);
}

/** 等同 CSS object-fit: cover。 */
export function drawCover(ctx: Ctx, img: Image, x: number, y: number, w: number, h: number): void {
  const scale = Math.max(w / img.width, h / img.height);
  const sw = w / scale;
  const sh = h / scale;
  const sx = (img.width - sw) / 2;
  const sy = (img.height - sh) / 2;
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

export function drawPlaceholder(ctx: Ctx, x: number, y: number, w: number, h: number): void {
  const g = ctx.createLinearGradient(x, y, x + w, y + h);
  g.addColorStop(0, PALETTE.sky700);
  g.addColorStop(1, PALETTE.sky500);
  ctx.fillStyle = g;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = PALETTE.sky300;
  ctx.font = `${Math.round(h * 0.45)}px ${FONT_TEXT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('♪', x + w / 2, y + h / 2);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

export function drawCoverRounded(
  ctx: Ctx,
  img: Image | null,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.save();
  roundRect(ctx, x, y, w, h, r);
  ctx.clip();
  if (img) drawCover(ctx, img, x, y, w, h);
  else drawPlaceholder(ctx, x, y, w, h);
  ctx.restore();
}

export function drawCircleImage(
  ctx: Ctx,
  img: Image | null,
  cx: number,
  cy: number,
  r: number,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();
  if (img) drawCover(ctx, img, cx - r, cy - r, r * 2, r * 2);
  else drawPlaceholder(ctx, cx - r, cy - r, r * 2, r * 2);
  ctx.restore();
}

// ── 文字 ───────────────────────────────────────────────────────────────

/** 把字截到 maxWidth 內,超過補「…」。 */
export function fitText(ctx: Ctx, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid) + '…').width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + '…';
}

/**
 * 換行單位:英文單字整個一起走(含後面的空白),中日韓每個字可以單獨斷。
 * 歌名常常中英混排,純逐字會把 "Day" 折成 "D / ay"。
 */
function tokens(text: string): string[] {
  return text.trim().match(/[A-Za-z0-9'’.\-&()]+\s*|\S\s*|\s+/g) ?? [];
}

/** 最多 maxLines 行,塞不下的部分在最後一行截斷補「…」。 */
export function wrapLines(ctx: Ctx, text: string, maxWidth: number, maxLines: number): string[] {
  const parts = tokens(text);
  const lines: string[] = [];
  let current = '';
  let index = 0;
  for (; index < parts.length; index += 1) {
    const part = parts[index] as string;
    const candidate = current + part;
    if (ctx.measureText(candidate.trimEnd()).width > maxWidth && current.trim() !== '') {
      lines.push(current.trimEnd());
      if (lines.length === maxLines) break;
      current = part;
    } else {
      current = candidate;
    }
  }
  if (lines.length < maxLines) {
    if (current.trim()) lines.push(fitText(ctx, current.trimEnd(), maxWidth));
    return lines;
  }
  const rest = parts.slice(index).join('');
  const last = lines[maxLines - 1] as string;
  lines[maxLines - 1] = fitText(ctx, last + rest, maxWidth);
  return lines;
}

/** 標題(最多兩行)+ 上傳者,回傳下一個可用的 y。 */
export function drawTitleBlock(
  ctx: Ctx,
  input: CardInput,
  x: number,
  y: number,
  maxWidth: number,
  options: {
    readonly titleSize: number;
    readonly titleColor: string;
    readonly subColor: string;
    readonly subSize?: number;
    readonly font?: string;
  },
): number {
  const font = options.font ?? FONT_TEXT;
  ctx.fillStyle = options.titleColor;
  ctx.font = `bold ${options.titleSize}px ${font}`;
  const lineHeight = Math.round(options.titleSize * 1.22);
  const lines = wrapLines(ctx, input.track.title, maxWidth, 2);
  lines.forEach((line, i) => ctx.fillText(line, x, y + i * lineHeight));
  const subSize = options.subSize ?? Math.round(options.titleSize * 0.58);
  ctx.fillStyle = options.subColor;
  ctx.font = `${subSize}px ${FONT_TEXT}`;
  const subY = y + lines.length * lineHeight + 6;
  ctx.fillText(fitText(ctx, input.track.uploader || 'YouTube', maxWidth), x, subY);
  return subY + subSize;
}

export function drawLabel(ctx: Ctx, text: string, x: number, y: number, color: string): void {
  ctx.fillStyle = color;
  ctx.font = `bold 18px ${FONT_MONO}`;
  ctx.letterSpacing = '4px';
  ctx.fillText(text, x, y);
  ctx.letterSpacing = '0px';
}

// ── 進度、點歌人、標籤 ────────────────────────────────────────────────

export interface ProgressColors {
  readonly track: string;
  readonly fill: string;
  readonly knob: string;
  readonly text: string;
  /** 有給就在填滿的部分加發光。 */
  readonly glow?: string;
}

export function drawProgress(
  ctx: Ctx,
  input: CardInput,
  x: number,
  y: number,
  w: number,
  h: number,
  colors: ProgressColors,
): void {
  const total = input.track.durationMs;
  const ratio = total > 0 ? Math.max(0, Math.min(1, input.elapsedMs / total)) : 1;
  roundRect(ctx, x, y, w, h, h / 2);
  ctx.fillStyle = colors.track;
  ctx.fill();
  if (ratio > 0) {
    ctx.save();
    if (colors.glow) {
      ctx.shadowColor = colors.glow;
      ctx.shadowBlur = 14;
    }
    roundRect(ctx, x, y, Math.max(h, w * ratio), h, h / 2);
    ctx.fillStyle = colors.fill;
    ctx.fill();
    ctx.restore();
  }
  ctx.beginPath();
  ctx.arc(x + w * ratio, y + h / 2, h * 0.9 + 2, 0, Math.PI * 2);
  ctx.fillStyle = colors.knob;
  ctx.fill();

  ctx.fillStyle = colors.text;
  ctx.font = `20px ${FONT_MONO}`;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.fillText(formatDuration(input.elapsedMs), x, y + h + 10);
  ctx.textAlign = 'right';
  ctx.fillText(total > 0 ? formatDuration(total) : 'LIVE', x + w, y + h + 10);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

export function drawRequester(
  ctx: Ctx,
  avatar: Image | null,
  input: CardInput,
  x: number,
  cy: number,
  color: string,
  ring: string,
): void {
  const r = 20;
  ctx.beginPath();
  ctx.arc(x + r, cy, r + 2, 0, Math.PI * 2);
  ctx.fillStyle = ring;
  ctx.fill();
  drawCircleImage(ctx, avatar, x + r, cy, r);
  ctx.fillStyle = color;
  ctx.font = `22px ${FONT_TEXT}`;
  ctx.textBaseline = 'middle';
  ctx.fillText(fitText(ctx, `${input.track.requestedBy.name} 點的歌`, 360), x + r * 2 + 14, cy);
  ctx.textBaseline = 'alphabetic';
}

/** 右對齊的一排小標籤(音量、佇列、循環)。回傳最左邊的 x。 */
export function drawPills(
  ctx: Ctx,
  input: CardInput,
  rightX: number,
  cy: number,
  bg: string,
  fg: string,
): number {
  const items = [`VOL ${input.volume}`, `佇列 ${input.queueLength}`, LOOP_TEXT[input.loop]];
  let x = rightX;
  for (const text of items.reverse()) {
    ctx.font = /[^\x20-\x7e]/.test(text) ? `18px ${FONT_TEXT}` : `18px ${FONT_MONO}`;
    const w = ctx.measureText(text).width + 24;
    x -= w;
    roundRect(ctx, x, cy - 16, w, 32, 16);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + 12, cy + 1);
    ctx.textBaseline = 'alphabetic';
    x -= 10;
  }
  return x;
}

// ── 星空與極光 ─────────────────────────────────────────────────────────

/** 固定種子的亂數:同一首歌每次畫出來的星星位置都一樣,重畫時不會閃。 */
export function seededRandom(seed: string): () => number {
  let h = 2166136261;
  for (const ch of seed) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return () => {
    h = (h + 0x6d2b79f5) >>> 0;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function drawSkyBackground(ctx: Ctx, w: number, h: number): void {
  const g = ctx.createLinearGradient(0, h, w, 0);
  g.addColorStop(0, PALETTE.sky900);
  g.addColorStop(0.55, PALETTE.sky800);
  g.addColorStop(1, PALETTE.sky700);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  // 銀河:一道斜斜的淡光帶
  ctx.save();
  ctx.filter = 'blur(40px)';
  ctx.globalAlpha = 0.35;
  ctx.fillStyle = PALETTE.sky500;
  ctx.beginPath();
  ctx.moveTo(w * 0.15, -40);
  ctx.lineTo(w * 0.45, -40);
  ctx.lineTo(w * 1.05, h + 40);
  ctx.lineTo(w * 0.75, h + 40);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export function drawStarfield(
  ctx: Ctx,
  w: number,
  h: number,
  seed: string,
  count = 220,
  options: { readonly sparkles?: number; readonly dim?: number } = {},
): void {
  const rand = seededRandom(seed);
  const dim = options.dim ?? 1;
  ctx.save();
  for (let i = 0; i < count; i += 1) {
    const x = rand() * w;
    const y = rand() * h;
    const r = 0.5 + rand() * 1.3;
    const a = (0.25 + rand() * 0.75) * dim;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = rand() < 0.15 ? `rgba(127,245,227,${a})` : `rgba(255,255,255,${a})`;
    ctx.fill();
  }
  const sparkles = options.sparkles ?? 7;
  for (let i = 0; i < sparkles; i += 1) {
    const x = rand() * w;
    const y = rand() * h * 0.8;
    const len = 6 + rand() * 10;
    ctx.strokeStyle = `rgba(255,255,255,${0.7 * dim})`;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(x - len, y);
    ctx.lineTo(x + len, y);
    ctx.moveTo(x, y - len);
    ctx.lineTo(x, y + len);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y, 2.2, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(255,255,255,${0.95 * dim})`;
    ctx.fill();
  }
  ctx.restore();
}

export interface AuroraBand {
  /** 帶子中心高度(0–1,乘以畫布高)。 */
  readonly y: number;
  /** 起伏幅度(px)。 */
  readonly amplitude: number;
  /** 波長(px)。 */
  readonly wavelength: number;
  readonly phase: number;
  /** 往下拖多長(px)。 */
  readonly drop: number;
  readonly color: string;
  readonly alpha: number;
}

export const DEFAULT_AURORA: readonly AuroraBand[] = [
  {
    y: 0.2,
    amplitude: 40,
    wavelength: 420,
    phase: 0.4,
    drop: 200,
    color: PALETTE.teal,
    alpha: 0.85,
  },
  {
    y: 0.34,
    amplitude: 28,
    wavelength: 310,
    phase: 2.1,
    drop: 160,
    color: PALETTE.aqua,
    alpha: 0.55,
  },
  {
    y: 0.1,
    amplitude: 24,
    wavelength: 520,
    phase: 4.0,
    drop: 140,
    color: PALETTE.violet,
    alpha: 0.5,
  },
];

/** 極光簾幕:幾條起伏的帶子,各自往下漸隱,整體加一層模糊與疊加發光。 */
export function drawAurora(
  ctx: Ctx,
  w: number,
  h: number,
  bands: readonly AuroraBand[] = DEFAULT_AURORA,
  xFrom = 0,
  xTo = w,
): void {
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.filter = 'blur(22px)';
  for (const band of bands) {
    const base = band.y * h;
    const path = (): void => {
      ctx.beginPath();
      for (let x = xFrom - 40; x <= xTo + 40; x += 12) {
        const y =
          base +
          Math.sin(x / band.wavelength + band.phase) * band.amplitude +
          Math.sin(x / (band.wavelength * 0.37) + band.phase * 1.7) * (band.amplitude * 0.35);
        if (x === xFrom - 40) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.lineTo(xTo + 40, h + 60);
      ctx.lineTo(xFrom - 40, h + 60);
      ctx.closePath();
    };
    const g = ctx.createLinearGradient(0, base - band.amplitude, 0, base + band.drop);
    g.addColorStop(0, rgba(band.color, band.alpha));
    g.addColorStop(0.35, rgba(band.color, band.alpha * 0.45));
    g.addColorStop(1, rgba(band.color, 0));
    path();
    ctx.fillStyle = g;
    ctx.fill();
  }
  ctx.restore();

  // 簾幕的直紋:很淡的垂直線,讓它像布幕而不是色塊
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.filter = 'blur(3px)';
  const rand = seededRandom('curtain');
  for (let x = xFrom; x < xTo; x += 14) {
    const band = bands[Math.floor(rand() * bands.length)] as AuroraBand;
    const base = band.y * h + Math.sin(x / band.wavelength + band.phase) * band.amplitude;
    const len = band.drop * (0.5 + rand() * 0.7);
    const g = ctx.createLinearGradient(0, base, 0, base + len);
    g.addColorStop(0, rgba(band.color, 0.18));
    g.addColorStop(1, rgba(band.color, 0));
    ctx.fillStyle = g;
    ctx.fillRect(x, base, 3, len);
  }
  ctx.restore();
}

/** `#RRGGBB` → `rgba(r,g,b,a)`。 */
export function rgba(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

/** 由影片 id 算出一組固定的條碼寬度:同一首歌每次都一樣。 */
export function barcodeWidths(seed: string, count = 46): number[] {
  const rand = seededRandom(seed);
  const widths: number[] = [];
  for (let i = 0; i < count; i += 1) widths.push(1 + Math.floor(rand() * 4));
  return widths;
}

// ── 封面呈現變體 ─────────────────────────────────────────────────────────
//
// 2026-10-31 使用者要求:左邊的封面不要每次都是同一種方框,要隨機換、而且要融入背景。
// 參考網路上音樂卡常見的做法:羽化融入背景(Spotify Canvas 那種)、拍貼機三連拍、
// 圓形唱片、傾斜立體卡、CD 光碟。由曲目 id 決定用哪一種,同一首重畫不會跳。

export const COVER_VARIANTS = [
  'rounded',
  'feather',
  'photobooth',
  'circle',
  'tilted',
  'disc',
] as const;
export type CoverVariant = (typeof COVER_VARIANTS)[number];

export function coverVariantFor(seed: string): CoverVariant {
  const rand = seededRandom(`${seed}:cover`);
  return COVER_VARIANTS[Math.floor(rand() * COVER_VARIANTS.length)] as CoverVariant;
}

export interface CoverBox {
  readonly x: number;
  readonly y: number;
  readonly size: number;
}

/** 封面的來源圖;沒有就畫佔位。 */
function coverSource(cover: Image | null, size: number): Image | Canvas {
  if (cover) return cover;
  const c = createCanvas(size, size);
  drawPlaceholder(c.getContext('2d'), 0, 0, size, size);
  return c;
}

/** 羽化:封面邊緣以徑向漸層淡出,看起來像從背景浮出來,沒有邊框。 */
function drawFeathered(ctx: Ctx, cover: Image | null, box: CoverBox, accent: string): void {
  const pad = 40;
  const size = box.size + pad * 2;
  const off = createCanvas(size, size);
  const octx = off.getContext('2d');
  const src = coverSource(cover, box.size);
  drawCover(octx, src as unknown as Image, pad, pad, box.size, box.size);
  // 從中心 22% 開始淡、到 52% 完全透明:四角與邊都消失在背景裡
  const mask = octx.createRadialGradient(
    size / 2,
    size / 2,
    box.size * 0.22,
    size / 2,
    size / 2,
    box.size * 0.52,
  );
  mask.addColorStop(0, 'rgba(0,0,0,1)');
  mask.addColorStop(0.55, 'rgba(0,0,0,0.7)');
  mask.addColorStop(1, 'rgba(0,0,0,0)');
  octx.globalCompositeOperation = 'destination-in';
  octx.fillStyle = mask;
  octx.fillRect(0, 0, size, size);
  ctx.save();
  const glow = ctx.createRadialGradient(
    box.x + box.size / 2,
    box.y + box.size / 2,
    box.size * 0.2,
    box.x + box.size / 2,
    box.y + box.size / 2,
    box.size * 0.75,
  );
  glow.addColorStop(0, rgba(accent, 0.18));
  glow.addColorStop(1, rgba(accent, 0));
  ctx.fillStyle = glow;
  ctx.fillRect(box.x - pad, box.y - pad, size, size);
  // @napi-rs/canvas 的型別只收 Image | SvgCanvas,但 drawImage 實際上也吃 Canvas
  ctx.drawImage(off, box.x - pad, box.y - pad);
  ctx.restore();
}

/** 拍貼機:一條直的相片條,三格同一張封面、不同色調,微微歪。 */
function drawPhotobooth(ctx: Ctx, cover: Image | null, box: CoverBox, seed: string): void {
  const stripW = box.size * 0.62;
  const margin = 12;
  const frameW = stripW - margin * 2;
  const frameH = (box.size - margin * 4) / 3;
  const x = box.x + (box.size - stripW) / 2;
  const y = box.y;
  const tilt = (seededRandom(`${seed}:tilt`)() - 0.5) * 0.12;
  ctx.save();
  ctx.translate(x + stripW / 2, y + box.size / 2);
  ctx.rotate(tilt);
  ctx.translate(-(x + stripW / 2), -(y + box.size / 2));
  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = 26;
  ctx.shadowOffsetY = 10;
  ctx.fillStyle = '#F7F4EE';
  ctx.fillRect(x, y, stripW, box.size);
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  const filters = ['none', 'grayscale(1) contrast(1.1)', 'sepia(0.55) saturate(1.2)'];
  for (let i = 0; i < 3; i += 1) {
    const fy = y + margin + i * (frameH + margin);
    ctx.save();
    ctx.beginPath();
    ctx.rect(x + margin, fy, frameW, frameH);
    ctx.clip();
    ctx.filter = filters[i] as string;
    const src = coverSource(cover, box.size) as unknown as Image;
    // 三格取同一張圖的不同區域,像連拍
    const scale = Math.max(frameW / src.width, frameH / src.height) * 1.25;
    const sw = frameW / scale;
    const sh = frameH / scale;
    const sx = (src.width - sw) * (0.2 + i * 0.3);
    const sy = (src.height - sh) * 0.35;
    ctx.drawImage(src, sx, sy, sw, sh, x + margin, fy, frameW, frameH);
    ctx.filter = 'none';
    ctx.restore();
  }
  ctx.fillStyle = '#9A948A';
  ctx.font = `12px ${FONT_MONO}`;
  ctx.letterSpacing = '2px';
  ctx.fillText('PHOTO BOOTH', x + margin, y + box.size - 4);
  ctx.letterSpacing = '0px';
  ctx.restore();
}

/** 圓形:像唱片標籤,外圈一道細環。 */
function drawCircleCover(ctx: Ctx, cover: Image | null, box: CoverBox, accent: string): void {
  const r = box.size / 2;
  const cx = box.x + r;
  const cy = box.y + r;
  ctx.save();
  ctx.shadowColor = rgba(accent, 0.6);
  ctx.shadowBlur = 40;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = PALETTE.sky900;
  ctx.fill();
  ctx.restore();
  drawCircleImage(ctx, cover, cx, cy, r - 6);
  ctx.beginPath();
  ctx.arc(cx, cy, r - 3, 0, Math.PI * 2);
  ctx.lineWidth = 2;
  ctx.strokeStyle = rgba(accent, 0.8);
  ctx.stroke();
}

/** 傾斜立體卡:往右微微轉、投影,像從桌面立起來。 */
function drawTilted(ctx: Ctx, cover: Image | null, box: CoverBox, accent: string): void {
  ctx.save();
  ctx.translate(box.x + box.size / 2, box.y + box.size / 2);
  ctx.transform(0.94, 0.07, 0, 1, 0, 0);
  ctx.translate(-box.size / 2, -box.size / 2);
  ctx.shadowColor = 'rgba(0,0,0,0.6)';
  ctx.shadowBlur = 36;
  ctx.shadowOffsetX = 14;
  ctx.shadowOffsetY = 18;
  roundRect(ctx, 0, 0, box.size, box.size, 18);
  ctx.fillStyle = PALETTE.sky900;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  drawCoverRounded(ctx, cover, 0, 0, box.size, box.size, 18);
  // 右側一道亮邊,像光打在卡的邊緣
  const edge = ctx.createLinearGradient(box.size - 40, 0, box.size, 0);
  edge.addColorStop(0, rgba(accent, 0));
  edge.addColorStop(1, rgba(accent, 0.35));
  roundRect(ctx, 0, 0, box.size, box.size, 18);
  ctx.fillStyle = edge;
  ctx.fill();
  ctx.restore();
}

/** CD 光碟:圓形封面、中間透明孔、一圈彩虹反光。 */
function drawDisc(ctx: Ctx, cover: Image | null, box: CoverBox, accent: string): void {
  const r = box.size / 2;
  const cx = box.x + r;
  const cy = box.y + r;
  ctx.save();
  ctx.shadowColor = rgba(accent, 0.5);
  ctx.shadowBlur = 34;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = '#0A0A14';
  ctx.fill();
  ctx.restore();
  drawCircleImage(ctx, cover, cx, cy, r - 4);
  // 反光:幾道斜向的淡色扇形
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r - 4, 0, Math.PI * 2);
  ctx.clip();
  ctx.globalCompositeOperation = 'lighter';
  const sheen = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
  sheen.addColorStop(0.2, 'rgba(255,255,255,0)');
  sheen.addColorStop(0.42, 'rgba(255,170,220,0.22)');
  sheen.addColorStop(0.5, 'rgba(170,240,255,0.26)');
  sheen.addColorStop(0.58, 'rgba(255,240,170,0.22)');
  sheen.addColorStop(0.8, 'rgba(255,255,255,0)');
  ctx.fillStyle = sheen;
  ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
  ctx.restore();
  // 中孔
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.16, 0, Math.PI * 2);
  ctx.fillStyle = '#0A0A14';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.09, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.16, 0, Math.PI * 2);
  ctx.lineWidth = 2;
  ctx.strokeStyle = rgba(accent, 0.6);
  ctx.stroke();
}

/** 預設:圓角卡 + 發光邊。 */
function drawRoundedCard(ctx: Ctx, cover: Image | null, box: CoverBox, accent: string): void {
  ctx.save();
  ctx.shadowColor = rgba(accent, 0.65);
  ctx.shadowBlur = 44;
  roundRect(ctx, box.x, box.y, box.size, box.size, 26);
  ctx.fillStyle = PALETTE.sky900;
  ctx.fill();
  ctx.restore();
  drawCoverRounded(ctx, cover, box.x, box.y, box.size, box.size, 26);
  roundRect(ctx, box.x, box.y, box.size, box.size, 26);
  ctx.lineWidth = 2;
  ctx.strokeStyle = rgba(accent, 0.85);
  ctx.stroke();
}

/** 依曲目 id 隨機挑一種呈現畫封面。 */
export function drawCoverArt(
  ctx: Ctx,
  cover: Image | null,
  box: CoverBox,
  accent: string,
  seed: string,
  variant: CoverVariant = coverVariantFor(seed),
): void {
  switch (variant) {
    case 'feather':
      drawFeathered(ctx, cover, box, accent);
      return;
    case 'photobooth':
      drawPhotobooth(ctx, cover, box, seed);
      return;
    case 'circle':
      drawCircleCover(ctx, cover, box, accent);
      return;
    case 'tilted':
      drawTilted(ctx, cover, box, accent);
      return;
    case 'disc':
      drawDisc(ctx, cover, box, accent);
      return;
    default:
      drawRoundedCard(ctx, cover, box, accent);
  }
}
