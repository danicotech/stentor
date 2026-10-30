// 三款主題卡片(2026-10-31,依使用者給的三張參考圖萃取元素自行繪製,不複製圖片):
//   moonlight  暗夜月光:深紫夜空、發光新月、蓬鬆紫雲、星點與十字閃光
//   dreamy     夢幻星空:藍紫天空、大新月帶月暈、淡色雲海、散景星光
//   pinkmoon   粉月流星:粉紫天空、淡黃滿月、流星拖尾、粉色雲、金色星星
//
// 版面與其他樣板一致:封面在左、文字在右,差別只在天空怎麼畫。
// 三款共用的元素(月亮、雲、閃光、流星)寫成小函式,調色各自帶。

import type { Image } from '@napi-rs/canvas';

import {
  CARD_HEIGHT,
  CARD_WIDTH,
  drawCoverRounded,
  drawLabel,
  drawPills,
  drawProgress,
  drawRequester,
  drawStarfield,
  drawTitleBlock,
  PALETTE,
  rgba,
  roundRect,
  seededRandom,
  stateLabel,
  type CardInput,
  type Ctx,
} from './card-draw.ts';

const W = CARD_WIDTH;
const H = CARD_HEIGHT;

// ── 共用元素 ───────────────────────────────────────────────────────────

/** 四角閃光(參考圖裡那種十字形的星星)。 */
function drawSparkle(ctx: Ctx, x: number, y: number, size: number, color: string): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = color;
  ctx.shadowColor = color;
  ctx.shadowBlur = size;
  ctx.beginPath();
  for (let i = 0; i < 4; i += 1) {
    const a = (i * Math.PI) / 2;
    ctx.lineTo(Math.cos(a) * size, Math.sin(a) * size);
    const b = a + Math.PI / 4;
    ctx.lineTo(Math.cos(b) * size * 0.28, Math.sin(b) * size * 0.28);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawSparkles(
  ctx: Ctx,
  seed: string,
  count: number,
  color: string,
  area: { x0: number; y0: number; x1: number; y1: number },
): void {
  const rand = seededRandom(`${seed}:sparkle`);
  for (let i = 0; i < count; i += 1) {
    const x = area.x0 + rand() * (area.x1 - area.x0);
    const y = area.y0 + rand() * (area.y1 - area.y0);
    drawSparkle(ctx, x, y, 5 + rand() * 9, color);
  }
}

/** 新月:亮圓減去一個偏移的暗圓,外面加一圈月暈。 */
function drawCrescent(
  ctx: Ctx,
  cx: number,
  cy: number,
  r: number,
  moon: string,
  shadow: string,
  glow: string,
): void {
  ctx.save();
  const halo = ctx.createRadialGradient(cx, cy, r * 0.9, cx, cy, r * 3.2);
  halo.addColorStop(0, rgba(glow, 0.35));
  halo.addColorStop(0.5, rgba(glow, 0.12));
  halo.addColorStop(1, rgba(glow, 0));
  ctx.fillStyle = halo;
  ctx.fillRect(cx - r * 3.2, cy - r * 3.2, r * 6.4, r * 6.4);

  ctx.shadowColor = glow;
  ctx.shadowBlur = r * 0.8;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = moon;
  ctx.fill();
  ctx.shadowBlur = 0;
  // 挖掉一塊變成新月(偏右上)
  ctx.beginPath();
  ctx.arc(cx + r * 0.42, cy - r * 0.28, r * 0.86, 0, Math.PI * 2);
  ctx.fillStyle = shadow;
  ctx.fill();
  ctx.restore();
}

/** 滿月:帶一點表面陰影與大月暈。 */
function drawFullMoon(
  ctx: Ctx,
  cx: number,
  cy: number,
  r: number,
  moon: string,
  glow: string,
): void {
  ctx.save();
  const halo = ctx.createRadialGradient(cx, cy, r, cx, cy, r * 2.6);
  halo.addColorStop(0, rgba(glow, 0.45));
  halo.addColorStop(0.6, rgba(glow, 0.12));
  halo.addColorStop(1, rgba(glow, 0));
  ctx.fillStyle = halo;
  ctx.fillRect(cx - r * 2.6, cy - r * 2.6, r * 5.2, r * 5.2);
  ctx.shadowColor = glow;
  ctx.shadowBlur = r * 0.9;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = moon;
  ctx.fill();
  ctx.shadowBlur = 0;
  // 月面:幾塊淡淡的暗斑
  const rand = seededRandom('moon');
  ctx.fillStyle = 'rgba(190,160,120,0.18)';
  for (let i = 0; i < 6; i += 1) {
    const a = rand() * Math.PI * 2;
    const d = rand() * r * 0.6;
    ctx.beginPath();
    ctx.arc(cx + Math.cos(a) * d, cy + Math.sin(a) * d, r * (0.08 + rand() * 0.16), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** 蓬鬆的雲:一團重疊的圓,上緣亮、下緣暗。 */
function drawCloud(
  ctx: Ctx,
  x: number,
  y: number,
  width: number,
  base: string,
  rim: string,
  seed: string,
): void {
  const rand = seededRandom(seed);
  const puffs: Array<[number, number, number]> = [];
  const n = 5 + Math.floor(rand() * 3);
  for (let i = 0; i < n; i += 1) {
    const px = x + (i / (n - 1)) * width;
    const pr = width * (0.16 + rand() * 0.14);
    const py = y - pr * (0.3 + rand() * 0.5);
    puffs.push([px, py, pr]);
  }
  ctx.save();
  // 本體
  ctx.beginPath();
  for (const [px, py, pr] of puffs) ctx.arc(px, py, pr, 0, Math.PI * 2);
  ctx.rect(x - width * 0.1, y - 4, width * 1.2, width * 0.5);
  ctx.closePath();
  ctx.fillStyle = base;
  ctx.fill();
  // 亮邊:同樣的圓往上縮一點,裁在本體裡
  ctx.clip();
  const g = ctx.createLinearGradient(0, y - width * 0.45, 0, y + width * 0.2);
  g.addColorStop(0, rim);
  g.addColorStop(1, rgba(rim, 0));
  ctx.fillStyle = g;
  ctx.globalAlpha = 0.55;
  ctx.beginPath();
  for (const [px, py, pr] of puffs) ctx.arc(px, py - pr * 0.12, pr * 0.92, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** 流星:一道由亮到透明的拖尾,頭上一顆閃光。 */
function drawShootingStar(
  ctx: Ctx,
  x: number,
  y: number,
  length: number,
  angle: number,
  color: string,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  const g = ctx.createLinearGradient(0, 0, -length, 0);
  g.addColorStop(0, rgba(color, 0.95));
  g.addColorStop(0.3, rgba(color, 0.45));
  g.addColorStop(1, rgba(color, 0));
  ctx.strokeStyle = g;
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  ctx.shadowColor = color;
  ctx.shadowBlur = 10;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(-length, 0);
  ctx.stroke();
  ctx.restore();
  drawSparkle(ctx, x, y, 9, color);
}

/** 散景:幾顆大小不一、很透明的光點。 */
function drawBokeh(ctx: Ctx, seed: string, count: number, color: string): void {
  const rand = seededRandom(`${seed}:bokeh`);
  ctx.save();
  for (let i = 0; i < count; i += 1) {
    const x = rand() * W;
    const y = rand() * H * 0.7;
    const r = 4 + rand() * 14;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, rgba(color, 0.35));
    g.addColorStop(0.7, rgba(color, 0.12));
    g.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function skyGradient(ctx: Ctx, stops: ReadonlyArray<readonly [number, string]>): void {
  const g = ctx.createLinearGradient(0, 0, 0, H);
  for (const [at, color] of stops) g.addColorStop(at, color);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
}

/** 封面 + 右側文字,三款共用的版面。 */
function drawContent(
  ctx: Ctx,
  input: CardInput,
  cover: Image | null,
  avatar: Image | null,
  colors: {
    readonly accent: string;
    readonly title: string;
    readonly sub: string;
    readonly track: string;
    readonly pillBg: string;
    readonly pillFg: string;
  },
): void {
  ctx.save();
  ctx.shadowColor = rgba(colors.accent, 0.65);
  ctx.shadowBlur = 44;
  roundRect(ctx, 70, 62, 296, 296, 26);
  ctx.fillStyle = PALETTE.sky900;
  ctx.fill();
  ctx.restore();
  drawCoverRounded(ctx, cover, 70, 62, 296, 296, 26);
  roundRect(ctx, 70, 62, 296, 296, 26);
  ctx.lineWidth = 2;
  ctx.strokeStyle = rgba(colors.accent, 0.85);
  ctx.stroke();

  const tx = 430;
  const tw = 710;
  drawLabel(ctx, stateLabel(input), tx, 76, colors.accent);
  // 標題欄比進度條窄一截,右上角留給月亮;字壓在雲上時靠陰影維持可讀
  ctx.save();
  ctx.shadowColor = 'rgba(10,5,30,0.55)';
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 2;
  drawTitleBlock(ctx, input, tx, 136, 600, {
    titleSize: 46,
    titleColor: colors.title,
    subColor: colors.sub,
  });
  ctx.restore();
  drawProgress(ctx, input, tx, 304, tw, 8, {
    track: colors.track,
    fill: colors.accent,
    knob: PALETTE.white,
    text: colors.sub,
    glow: colors.accent,
  });
  drawRequester(ctx, avatar, input, tx, 378, colors.title, colors.accent);
  drawPills(ctx, input, tx + tw, 378, colors.pillBg, colors.pillFg);
}

// ── moonlight:暗夜月光 ─────────────────────────────────────────────────

export function drawMoonlight(
  ctx: Ctx,
  input: CardInput,
  cover: Image | null,
  avatar: Image | null,
): void {
  const seed = input.track.id;
  const accent = input.paused ? '#B7A6D6' : '#F2D98A';
  skyGradient(ctx, [
    [0, '#120722'],
    [0.5, '#2A0F4D'],
    [1, '#1A0A33'],
  ]);
  drawStarfield(ctx, W, H, seed, 260, { sparkles: 0 });
  drawCrescent(ctx, 1010, 96, 58, '#FFE9A8', '#1E0B3A', '#FFD873');
  drawSparkles(ctx, seed, 9, '#FFF1C4', { x0: 400, y0: 20, x1: W - 20, y1: 250 });
  // 雲:左下、右下各一團,壓在內容後面
  drawCloud(ctx, -60, H + 30, 520, '#2F1657', '#7A4BBF', `${seed}:c1`);
  drawCloud(ctx, 700, H + 50, 620, '#2A1350', '#6E42B3', `${seed}:c2`);
  drawCloud(ctx, 980, 230, 300, '#3A1C66', '#8B5BD0', `${seed}:c3`);
  drawContent(ctx, input, cover, avatar, {
    accent,
    title: '#FFF6E6',
    sub: '#C9B6E8',
    track: 'rgba(255,255,255,0.18)',
    pillBg: 'rgba(255,255,255,0.12)',
    pillFg: '#FFF6E6',
  });
}

// ── dreamy:夢幻星空 ─────────────────────────────────────────────────────

export function drawDreamy(
  ctx: Ctx,
  input: CardInput,
  cover: Image | null,
  avatar: Image | null,
): void {
  const seed = input.track.id;
  const accent = input.paused ? '#C7CDF5' : '#FFFFFF';
  skyGradient(ctx, [
    [0, '#1D2B7A'],
    [0.55, '#4A5CC4'],
    [1, '#8C9AE8'],
  ]);
  drawStarfield(ctx, W, H, seed, 240, { sparkles: 0, dim: 0.9 });
  drawBokeh(ctx, seed, 28, '#DCE4FF');
  drawCrescent(ctx, 1040, 110, 70, '#FFFFFF', '#2E3F9E', '#CFE0FF');
  drawSparkles(ctx, seed, 7, '#FFFFFF', { x0: 420, y0: 20, x1: W - 40, y1: 240 });
  drawCloud(ctx, -80, H + 20, 560, '#8E9BE6', '#FFFFFF', `${seed}:d1`);
  drawCloud(ctx, 560, H + 60, 700, '#7F8DE0', '#F4F6FF', `${seed}:d2`);
  drawCloud(ctx, 950, 270, 320, '#95A3EC', '#FFFFFF', `${seed}:d3`);
  // 下半部再壓一層淡霧,讓文字浮在上面
  const haze = ctx.createLinearGradient(0, H * 0.55, 0, H);
  haze.addColorStop(0, 'rgba(29,43,122,0)');
  haze.addColorStop(1, 'rgba(29,43,122,0.45)');
  ctx.fillStyle = haze;
  ctx.fillRect(0, 0, W, H);
  drawContent(ctx, input, cover, avatar, {
    accent,
    title: '#FFFFFF',
    sub: '#DCE2FF',
    track: 'rgba(255,255,255,0.25)',
    pillBg: 'rgba(255,255,255,0.18)',
    pillFg: '#FFFFFF',
  });
}

// ── pinkmoon:粉月流星 ──────────────────────────────────────────────────

export function drawPinkMoon(
  ctx: Ctx,
  input: CardInput,
  cover: Image | null,
  avatar: Image | null,
): void {
  const seed = input.track.id;
  const accent = input.paused ? '#E9C6DD' : '#FFD98A';
  skyGradient(ctx, [
    [0, '#2A1246'],
    [0.5, '#6A2F86'],
    [1, '#D784B8'],
  ]);
  drawStarfield(ctx, W, H, seed, 220, { sparkles: 0, dim: 0.85 });
  drawFullMoon(ctx, 1030, 120, 74, '#FFF3CC', '#FFD9A8');
  const rand = seededRandom(`${seed}:meteor`);
  for (let i = 0; i < 3; i += 1) {
    const x = 450 + rand() * 650;
    const y = 30 + rand() * 170;
    drawShootingStar(ctx, x, y, 120 + rand() * 160, Math.PI * 0.12 + rand() * 0.1, '#FFE9B0');
  }
  drawSparkles(ctx, seed, 8, '#FFD98A', { x0: 420, y0: 20, x1: W - 40, y1: 250 });
  drawCloud(ctx, -70, H + 40, 540, '#9A4F9E', '#F6B8DF', `${seed}:p1`);
  drawCloud(ctx, 620, H + 60, 680, '#8E4794', '#F2ADD6', `${seed}:p2`);
  drawCloud(ctx, 940, 250, 340, '#A85AAE', '#FFC6E6', `${seed}:p3`);
  drawContent(ctx, input, cover, avatar, {
    accent,
    title: '#FFF8F2',
    sub: '#F4D3E8',
    track: 'rgba(255,255,255,0.22)',
    pillBg: 'rgba(255,255,255,0.16)',
    pillFg: '#FFF8F2',
  });
}
