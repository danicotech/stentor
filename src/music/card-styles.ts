// 卡片樣板的版面。每款一個函式,吃同一組輸入(曲目、進度、封面、頭像)。
//
//   vinyl     唱片機・星空:黑膠唱片 + 星空極光底(2026-10-31 使用者指定配色)
//   moonlight 暗夜月光 / dreamy 夢幻星空 / pinkmoon 粉月流星:三款主題夜空(card-themes.ts)
//   ticket    名片票根:淺色紙卡、撕線、右側存根印著佇列與條碼
//   blur      極簡模糊:封面放大模糊當背景
//   cassette  卡帶:復古錄音帶,捲軸會隨播放轉
//   neon      霓虹:黑底、發光外框與文字
//   polaroid  拍立得:歪一點的白框相片,歌名用手寫字
//
// 想加一款:寫一個函式、加進 RENDERERS 與 CARD_STYLE_LABEL 就好,
// 指令層的選項是從 CARD_STYLES 生出來的。

import type { Image } from '@napi-rs/canvas';
import { GlobalFonts } from '@napi-rs/canvas';

import { drawDreamy, drawMoonlight, drawPinkMoon } from './card-themes.ts';

import {
  barcodeWidths,
  CARD_HEIGHT,
  CARD_WIDTH,
  drawCircleImage,
  drawCover,
  drawCoverArt,
  drawCoverRounded,
  drawLabel,
  drawPills,
  drawProgress,
  drawRequester,
  drawSkyBackground,
  drawStarfield,
  drawTitleBlock,
  fitText,
  FONT_BRUSH,
  FONT_MONO,
  FONT_TEXT,
  LOOP_TEXT,
  PALETTE,
  rgba,
  roundRect,
  stateLabel,
  wrapLines,
  type CardInput,
  type Ctx,
} from './card-draw.ts';

export const CARD_STYLES = [
  'vinyl',
  'moonlight',
  'dreamy',
  'pinkmoon',
  'ticket',
  'blur',
  'cassette',
  'neon',
  'polaroid',
] as const;
export type CardStyle = (typeof CARD_STYLES)[number];

export const CARD_STYLE_LABEL: Readonly<Record<CardStyle, string>> = {
  vinyl: '唱片機・星空',
  moonlight: '暗夜月光',
  dreamy: '夢幻星空',
  pinkmoon: '粉月流星',
  ticket: '名片票根',
  blur: '極簡模糊',
  cassette: '卡帶',
  neon: '霓虹',
  polaroid: '拍立得',
};

type Renderer = (ctx: Ctx, input: CardInput, cover: Image | null, avatar: Image | null) => void;

const W = CARD_WIDTH;
const H = CARD_HEIGHT;

// ── vinyl:唱片機・星空 ──────────────────────────────────────────────────

/** 沒在播:深暗星空 + 暗掉的唱片 + 一句大字。 */
export function drawIdleCard(ctx: Ctx, seed: string, lastAction?: string): void {
  const bg = ctx.createLinearGradient(0, H, W, 0);
  bg.addColorStop(0, '#04061A');
  bg.addColorStop(0.6, '#070C28');
  bg.addColorStop(1, '#0B1236');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  drawStarfield(ctx, W, H, seed, 160, { sparkles: 2, dim: 0.5 });

  // 左邊一張停下來的唱片,很暗,只是個記號
  const cx = 230;
  const cy = 210;
  const R = 150;
  ctx.save();
  ctx.globalAlpha = 0.55;
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.fillStyle = '#05081A';
  ctx.fill();
  ctx.lineWidth = 1;
  for (let r = 40; r < R; r += 9) {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = rgba(PALETTE.sky300, 0.12);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.arc(cx, cy, 44, 0, Math.PI * 2);
  ctx.fillStyle = PALETTE.sky700;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, 6, 0, Math.PI * 2);
  ctx.fillStyle = '#04061A';
  ctx.fill();
  ctx.restore();

  // 暫停符號蓋在唱片上
  ctx.fillStyle = rgba(PALETTE.sky300, 0.85);
  roundRect(ctx, cx - 34, cy - 40, 24, 80, 6);
  ctx.fill();
  roundRect(ctx, cx + 10, cy - 40, 24, 80, 6);
  ctx.fill();

  const x = 440;
  drawLabel(ctx, 'NOTHING PLAYING', x, 128, PALETTE.sky300);
  ctx.fillStyle = PALETTE.white;
  ctx.font = `bold 64px ${FONT_TEXT}`;
  ctx.fillText('沒有在播的歌', x, 212);
  ctx.fillStyle = PALETTE.sky300;
  ctx.font = `28px ${FONT_TEXT}`;
  ctx.fillText('用 /play 或 !p 關鍵字 點歌,或按「我的歌單」', x, 262);
  if (lastAction) {
    // canvas 沒有 emoji 字型,動作符號與暱稱裡的 emoji(含旗幟、膚色、鍵帽、ZWJ 組合)會變方框,畫圖時去掉
    const plain = lastAction
      .replace(
        /\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\u200D|\u20E3|\uFE0F|[\u{E0020}-\u{E007F}]/gu,
        '',
      )
      .replace(/\s+/g, ' ')
      .trim();
    ctx.fillStyle = rgba(PALETTE.sky300, 0.7);
    ctx.font = `22px ${FONT_TEXT}`;
    ctx.fillText(fitText(ctx, plain, W - x - 60), x, 330);
  }
}

function drawVinyl(ctx: Ctx, input: CardInput, cover: Image | null, avatar: Image | null): void {
  // 2026-10-31 使用者反映極光帶對比太強、眼睛痛:改成深暗星空——
  // 近黑的深靛藍底、星點調暗、沒有極光,只留一道很淡的銀河。
  const accent = input.paused ? PALETTE.sky300 : '#8FE3D6';
  const bg = ctx.createLinearGradient(0, H, W, 0);
  bg.addColorStop(0, '#04061A');
  bg.addColorStop(0.6, '#070C28');
  bg.addColorStop(1, '#0B1236');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  ctx.save();
  ctx.filter = 'blur(50px)';
  ctx.globalAlpha = 0.18;
  ctx.fillStyle = PALETTE.sky500;
  ctx.beginPath();
  ctx.moveTo(W * 0.25, -40);
  ctx.lineTo(W * 0.5, -40);
  ctx.lineTo(W * 1.05, H + 40);
  ctx.lineTo(W * 0.8, H + 40);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
  drawStarfield(ctx, W, H, input.track.id, 180, { sparkles: 4, dim: 0.6 });

  const cx = 230;
  const cy = 215;
  const R = 172;

  // 唱片後面一圈柔光
  const glow = ctx.createRadialGradient(cx, cy, R * 0.6, cx, cy, R * 1.7);
  glow.addColorStop(0, rgba(input.paused ? PALETTE.sky300 : PALETTE.teal, 0.12));
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  // 唱片本體與溝紋
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.fillStyle = '#05081A';
  ctx.fill();
  ctx.lineWidth = 1;
  for (let r = 84; r < R - 4; r += 5) {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = r % 15 === 4 ? 'rgba(127,245,227,0.14)' : 'rgba(255,255,255,0.045)';
    ctx.stroke();
  }
  // 反光:斜向一道,帶一點極光的顏色
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.clip();
  const sheen = ctx.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
  sheen.addColorStop(0.3, 'rgba(255,255,255,0)');
  sheen.addColorStop(0.5, rgba(PALETTE.aqua, 0.16));
  sheen.addColorStop(0.7, 'rgba(255,255,255,0)');
  ctx.fillStyle = sheen;
  ctx.fillRect(cx - R, cy - R, R * 2, R * 2);
  ctx.restore();

  // 標籤:封面裁圓,隨播放時間轉動(每次重畫角度不同,看起來像在轉)
  const spin = input.paused ? 0 : (input.elapsedMs / 1000) * 0.6;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(spin);
  drawCircleImage(ctx, cover, 0, 0, 74);
  ctx.restore();
  ctx.save();
  ctx.shadowColor = accent;
  ctx.shadowBlur = 18;
  ctx.beginPath();
  ctx.arc(cx, cy, 78, 0, Math.PI * 2);
  ctx.lineWidth = 3;
  ctx.strokeStyle = accent;
  ctx.stroke();
  ctx.restore();
  ctx.beginPath();
  ctx.arc(cx, cy, 7, 0, Math.PI * 2);
  ctx.fillStyle = PALETTE.sky900;
  ctx.fill();

  // 唱臂:支點在唱片右上方,臂往左下伸到唱片上;暫停時抬起一點
  const px = 430;
  const py = 62;
  const armLength = 190;
  const armAngle = input.paused ? 2.2 : 2.45;
  ctx.save();
  ctx.translate(px, py);
  ctx.beginPath();
  ctx.arc(0, 0, 24, 0, Math.PI * 2);
  ctx.fillStyle = PALETTE.sky700;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(0, 0, 11, 0, Math.PI * 2);
  ctx.fillStyle = PALETTE.sky300;
  ctx.fill();
  ctx.rotate(armAngle);
  roundRect(ctx, -62, -9, 44, 18, 9);
  ctx.fillStyle = PALETTE.sky500;
  ctx.fill();
  roundRect(ctx, 0, -5, armLength, 10, 5);
  ctx.fillStyle = PALETTE.sky300;
  ctx.fill();
  ctx.translate(armLength, 0);
  ctx.rotate(-0.35);
  roundRect(ctx, -8, -11, 40, 22, 6);
  ctx.fillStyle = '#E6F0FF';
  ctx.fill();
  ctx.fillStyle = accent;
  ctx.fillRect(26, -4, 6, 8);
  ctx.restore();

  const tx = 490;
  const tw = 660;
  drawLabel(ctx, stateLabel(input), tx, 70, accent);
  drawTitleBlock(ctx, input, tx, 128, tw, {
    titleSize: 44,
    titleColor: PALETTE.white,
    subColor: PALETTE.sky300,
  });
  drawProgress(ctx, input, tx, 300, tw, 10, {
    track: rgba(PALETTE.sky300, 0.22),
    fill: accent,
    knob: PALETTE.white,
    text: PALETTE.sky300,
    glow: accent,
  });
  drawRequester(ctx, avatar, input, tx, 378, '#E6F0FF', accent);
  drawPills(ctx, input, tx + tw, 378, rgba(PALETTE.sky300, 0.16), '#E6F0FF');
}

// ── ticket:名片票根 ────────────────────────────────────────────────────

function drawTicket(ctx: Ctx, input: CardInput, cover: Image | null, avatar: Image | null): void {
  ctx.fillStyle = PALETTE.plum900;
  ctx.fillRect(0, 0, W, H);

  const x0 = 24;
  const y0 = 24;
  const tw = W - 48;
  const th = H - 48;
  const tear = 892;
  const accent = input.paused ? PALETTE.plum500 : PALETTE.amber;

  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.5)';
  ctx.shadowBlur = 30;
  ctx.shadowOffsetY = 8;
  roundRect(ctx, x0, y0, tw, th, 22);
  ctx.fillStyle = PALETTE.plum050;
  ctx.fill();
  ctx.restore();
  ctx.save();
  roundRect(ctx, x0, y0, tw, th, 22);
  ctx.clip();
  ctx.strokeStyle = 'rgba(23,16,31,0.025)';
  ctx.lineWidth = 1;
  for (let x = -H; x < W + H; x += 14) {
    ctx.beginPath();
    ctx.moveTo(x, y0);
    ctx.lineTo(x + H, y0 + th);
    ctx.stroke();
  }
  ctx.restore();

  ctx.fillStyle = PALETTE.plum900;
  ctx.beginPath();
  ctx.arc(tear, y0, 18, 0, Math.PI * 2);
  ctx.arc(tear, y0 + th, 18, 0, Math.PI * 2);
  ctx.fill();
  ctx.save();
  ctx.setLineDash([10, 10]);
  ctx.strokeStyle = PALETTE.plum300;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(tear, y0 + 26);
  ctx.lineTo(tear, y0 + th - 26);
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.shadowColor = 'rgba(23,16,31,0.35)';
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 6;
  roundRect(ctx, 48, 48, 324, 324, 18);
  ctx.fillStyle = PALETTE.plum900;
  ctx.fill();
  ctx.restore();
  drawCoverRounded(ctx, cover, 48, 48, 324, 324, 18);
  ctx.fillStyle = accent;
  roundRect(ctx, 48 + 324 - 112, 48 + 324 - 44, 100, 32, 8);
  ctx.fill();
  ctx.fillStyle = PALETTE.plum900;
  ctx.font = `bold 15px ${FONT_MONO}`;
  ctx.letterSpacing = '2px';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(input.paused ? 'PAUSED' : 'PLAYING', 48 + 324 - 62, 48 + 324 - 27);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.letterSpacing = '0px';

  const tx = 410;
  const textW = tear - 36 - tx;
  drawLabel(ctx, 'ADMIT ONE  ·  NOW PLAYING', tx, 74, PALETTE.plum500);
  drawTitleBlock(ctx, input, tx, 128, textW, {
    titleSize: 40,
    titleColor: PALETTE.plum900,
    subColor: PALETTE.plum500,
  });
  ctx.strokeStyle = 'rgba(23,16,31,0.12)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(tx, 270);
  ctx.lineTo(tx + textW, 270);
  ctx.stroke();
  drawProgress(ctx, input, tx, 300, textW, 10, {
    track: '#DACFE3',
    fill: accent,
    knob: PALETTE.plum900,
    text: PALETTE.plum500,
  });
  drawRequester(ctx, avatar, input, tx, 376, PALETTE.plum900, accent);

  const sx = tear + 30;
  const sw = x0 + tw - 24 - sx;
  ctx.fillStyle = PALETTE.plum500;
  ctx.font = `bold 16px ${FONT_MONO}`;
  ctx.letterSpacing = '3px';
  ctx.fillText('QUEUE', sx, 74);
  ctx.letterSpacing = '0px';
  ctx.fillStyle = PALETTE.plum900;
  ctx.font = `bold 72px ${FONT_MONO}`;
  ctx.fillText(String(input.queueLength).padStart(2, '0'), sx, 150);
  ctx.fillStyle = PALETTE.plum500;
  ctx.font = `20px ${FONT_TEXT}`;
  ctx.fillText('首待播', sx + 100, 150);
  ctx.font = `18px ${FONT_MONO}`;
  ctx.fillStyle = PALETTE.plum900;
  ctx.fillText(`VOL ${String(input.volume).padStart(3, ' ')}`, sx, 196);
  ctx.font = `18px ${FONT_TEXT}`;
  ctx.fillText(LOOP_TEXT[input.loop], sx, 226);

  let bx = sx;
  const by = 262;
  const bh = 92;
  ctx.fillStyle = PALETTE.plum900;
  for (const [i, w] of barcodeWidths(input.track.id).entries()) {
    if (i % 2 === 0) ctx.fillRect(bx, by, w, bh);
    bx += w + 1;
    if (bx > sx + sw) break;
  }
  ctx.fillStyle = PALETTE.plum500;
  ctx.font = `14px ${FONT_MONO}`;
  ctx.letterSpacing = '3px';
  ctx.fillText(input.track.id.toUpperCase(), sx, by + bh + 22);
  ctx.letterSpacing = '0px';
}

// ── blur:極簡模糊 ──────────────────────────────────────────────────────

function drawBlur(ctx: Ctx, input: CardInput, cover: Image | null, avatar: Image | null): void {
  const accent = input.paused ? PALETTE.plum300 : PALETTE.amber;
  ctx.fillStyle = PALETTE.plum900;
  ctx.fillRect(0, 0, W, H);
  if (cover) {
    ctx.save();
    ctx.filter = 'blur(36px)';
    drawCover(ctx, cover, -60, -60, W + 120, H + 120);
    ctx.filter = 'none';
    ctx.restore();
  }
  const veil = ctx.createLinearGradient(0, 0, W, 0);
  veil.addColorStop(0, 'rgba(23,16,31,0.88)');
  veil.addColorStop(0.45, 'rgba(23,16,31,0.70)');
  veil.addColorStop(1, 'rgba(23,16,31,0.45)');
  ctx.fillStyle = veil;
  ctx.fillRect(0, 0, W, H);
  const bottom = ctx.createLinearGradient(0, H - 140, 0, H);
  bottom.addColorStop(0, 'rgba(23,16,31,0)');
  bottom.addColorStop(1, 'rgba(23,16,31,0.6)');
  ctx.fillStyle = bottom;
  ctx.fillRect(0, 0, W, H);

  drawCoverArt(ctx, cover, { x: 60, y: 60, size: 300 }, accent, input.track.id);

  const tx = 420;
  const tw = 720;
  drawLabel(ctx, stateLabel(input), tx, 78, accent);
  drawTitleBlock(ctx, input, tx, 140, tw, {
    titleSize: 48,
    titleColor: PALETTE.white,
    subColor: 'rgba(255,255,255,0.72)',
  });
  drawProgress(ctx, input, tx, 306, tw, 6, {
    track: 'rgba(255,255,255,0.22)',
    fill: accent,
    knob: PALETTE.white,
    text: 'rgba(255,255,255,0.72)',
  });
  drawRequester(ctx, avatar, input, tx, 378, PALETTE.white, accent);
  drawPills(ctx, input, tx + tw, 378, 'rgba(255,255,255,0.14)', PALETTE.white);
}

// ── cassette:卡帶 ──────────────────────────────────────────────────────

function drawReel(ctx: Ctx, cx: number, cy: number, angle: number, tapeRadius: number): void {
  // 捲在上面的磁帶
  ctx.beginPath();
  ctx.arc(cx, cy, tapeRadius, 0, Math.PI * 2);
  ctx.fillStyle = '#2A2328';
  ctx.fill();
  // 捲軸本體
  ctx.beginPath();
  ctx.arc(cx, cy, 34, 0, Math.PI * 2);
  ctx.fillStyle = '#F2EEE8';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, 26, 0, Math.PI * 2);
  ctx.fillStyle = '#1A1A1F';
  ctx.fill();
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  ctx.fillStyle = '#F2EEE8';
  for (let i = 0; i < 6; i += 1) {
    ctx.rotate(Math.PI / 3);
    roundRect(ctx, -4, -30, 8, 14, 3);
    ctx.fill();
  }
  ctx.restore();
}

function drawCassette(ctx: Ctx, input: CardInput, cover: Image | null, avatar: Image | null): void {
  const accent = input.paused ? '#C9B8A8' : '#FFB454';
  // 背景:暖一點的深色,像舊木桌
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#1E1512');
  bg.addColorStop(1, '#120C0A');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // 卡帶外殼
  const kx = 40;
  const ky = 40;
  const kw = 520;
  const kh = 340;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.6)';
  ctx.shadowBlur = 30;
  ctx.shadowOffsetY = 10;
  roundRect(ctx, kx, ky, kw, kh, 18);
  ctx.fillStyle = '#23232A';
  ctx.fill();
  ctx.restore();
  roundRect(ctx, kx, ky, kw, kh, 18);
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.stroke();
  // 四角螺絲
  for (const [sx, sy] of [
    [kx + 18, ky + 18],
    [kx + kw - 18, ky + 18],
    [kx + 18, ky + kh - 18],
    [kx + kw - 18, ky + kh - 18],
  ]) {
    ctx.beginPath();
    ctx.arc(sx as number, sy as number, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#111';
    ctx.fill();
  }

  // 標籤貼紙:封面當底,上面蓋一條色帶寫歌名
  const lx = kx + 36;
  const ly = ky + 30;
  const lw = kw - 72;
  const lh = 118;
  drawCoverRounded(ctx, cover, lx, ly, lw, lh, 10);
  ctx.save();
  roundRect(ctx, lx, ly, lw, lh, 10);
  ctx.clip();
  const tint = ctx.createLinearGradient(0, ly, 0, ly + lh);
  tint.addColorStop(0, 'rgba(20,16,14,0.15)');
  tint.addColorStop(1, 'rgba(20,16,14,0.75)');
  ctx.fillStyle = tint;
  ctx.fillRect(lx, ly, lw, lh);
  ctx.fillStyle = accent;
  ctx.fillRect(lx, ly + lh - 40, lw, 40);
  ctx.fillStyle = '#1A1410';
  ctx.font = `bold 20px ${FONT_TEXT}`;
  ctx.textBaseline = 'middle';
  ctx.fillText(fitText(ctx, input.track.title, lw - 28), lx + 14, ly + lh - 20);
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = 'rgba(255,255,255,0.9)';
  ctx.font = `bold 14px ${FONT_MONO}`;
  ctx.letterSpacing = '3px';
  ctx.fillText(input.paused ? 'SIDE A · PAUSED' : 'SIDE A · PLAYING', lx + 14, ly + 28);
  ctx.letterSpacing = '0px';
  ctx.restore();

  // 透明視窗與兩個捲軸:左邊的帶子隨播放變少、右邊變多
  const wy = ky + 228;
  roundRect(ctx, kx + 110, wy - 46, kw - 220, 92, 46);
  ctx.fillStyle = '#0E0E12';
  ctx.fill();
  const total = input.track.durationMs;
  const ratio = total > 0 ? Math.max(0, Math.min(1, input.elapsedMs / total)) : 0.5;
  const spin = (input.elapsedMs / 1000) * 1.1;
  drawReel(ctx, kx + 170, wy, spin, 40 + (1 - ratio) * 14);
  drawReel(ctx, kx + kw - 170, wy, spin, 40 + ratio * 14);
  ctx.fillStyle = '#2A2328';
  ctx.fillRect(kx + 214, wy - 2, kw - 428, 4);

  // 底部的磁頭缺口
  ctx.fillStyle = '#15151A';
  roundRect(ctx, kx + 140, ky + kh - 30, kw - 280, 30, 10);
  ctx.fill();

  // 右側文字
  const tx = 610;
  const tw = 550;
  drawLabel(ctx, stateLabel(input), tx, 76, accent);
  drawTitleBlock(ctx, input, tx, 136, tw, {
    titleSize: 40,
    titleColor: '#F6EFE6',
    subColor: '#B8A99A',
  });
  drawProgress(ctx, input, tx, 300, tw, 10, {
    track: 'rgba(255,255,255,0.14)',
    fill: accent,
    knob: '#F6EFE6',
    text: '#B8A99A',
  });
  drawRequester(ctx, avatar, input, tx, 378, '#F6EFE6', accent);
  drawPills(ctx, input, tx + tw, 378, 'rgba(255,255,255,0.1)', '#F6EFE6');
}

// ── neon:霓虹 ──────────────────────────────────────────────────────────

function neonText(ctx: Ctx, text: string, x: number, y: number, color: string, font: string): void {
  ctx.save();
  ctx.font = font;
  ctx.shadowColor = color;
  ctx.shadowBlur = 24;
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.shadowBlur = 8;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(text, x, y);
  ctx.restore();
}

function drawNeon(ctx: Ctx, input: CardInput, cover: Image | null, avatar: Image | null): void {
  const primary = input.paused ? '#8A8AA8' : PALETTE.aqua;
  const secondary = input.paused ? '#6E6E8C' : PALETTE.pink;
  ctx.fillStyle = '#06060F';
  ctx.fillRect(0, 0, W, H);

  // 地板的透視格線
  ctx.save();
  ctx.strokeStyle = rgba(primary, 0.16);
  ctx.lineWidth = 1;
  const horizon = 250;
  for (let i = 0; i <= 24; i += 1) {
    const x = (i / 24) * W;
    ctx.beginPath();
    ctx.moveTo(W / 2 + (x - W / 2) * 0.18, horizon);
    ctx.lineTo(x * 1.6 - W * 0.3, H);
    ctx.stroke();
  }
  for (let i = 1; i <= 7; i += 1) {
    const y = horizon + ((i * i) / 49) * (H - horizon);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
    ctx.stroke();
  }
  ctx.restore();
  // 地平線那條特別亮
  ctx.save();
  ctx.shadowColor = secondary;
  ctx.shadowBlur = 20;
  ctx.fillStyle = secondary;
  ctx.fillRect(0, horizon - 1, W, 2);
  ctx.restore();

  drawCoverArt(ctx, cover, { x: 64, y: 60, size: 300 }, primary, input.track.id);

  const tx = 430;
  const tw = 710;
  ctx.letterSpacing = '5px';
  neonText(ctx, stateLabel(input), tx, 76, secondary, `bold 18px ${FONT_MONO}`);
  ctx.letterSpacing = '0px';

  ctx.font = `bold 46px ${FONT_TEXT}`;
  const lines = wrapLines(ctx, input.track.title, tw, 2);
  lines.forEach((line, i) =>
    neonText(ctx, line, tx, 136 + i * 56, primary, `bold 46px ${FONT_TEXT}`),
  );
  ctx.fillStyle = rgba(PALETTE.white, 0.7);
  ctx.font = `26px ${FONT_TEXT}`;
  ctx.fillText(
    fitText(ctx, input.track.uploader || 'YouTube', tw),
    tx,
    136 + lines.length * 56 + 6,
  );

  drawProgress(ctx, input, tx, 304, tw, 6, {
    track: rgba(primary, 0.18),
    fill: primary,
    knob: PALETTE.white,
    text: rgba(PALETTE.white, 0.7),
    glow: primary,
  });
  drawRequester(ctx, avatar, input, tx, 378, PALETTE.white, secondary);
  drawPills(ctx, input, tx + tw, 378, rgba(primary, 0.14), PALETTE.white);
}

// ── polaroid:拍立得 ────────────────────────────────────────────────────

function drawPolaroid(ctx: Ctx, input: CardInput, cover: Image | null, avatar: Image | null): void {
  const accent = input.paused ? PALETTE.sky300 : PALETTE.aqua;
  drawSkyBackground(ctx, W, H);
  drawStarfield(ctx, W, H, input.track.id, 160, { sparkles: 5, dim: 0.8 });

  // 相片:歪一點,白框,底部留白寫字
  const px = 70;
  const py = 34;
  const pw = 330;
  const ph = 372;
  ctx.save();
  ctx.translate(px + pw / 2, py + ph / 2);
  ctx.rotate(-0.06);
  ctx.translate(-(px + pw / 2), -(py + ph / 2));
  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = 34;
  ctx.shadowOffsetY = 12;
  ctx.fillStyle = '#FBF8F2';
  ctx.fillRect(px, py, pw, ph);
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  const inner = 20;
  const side = pw - inner * 2;
  ctx.save();
  ctx.beginPath();
  ctx.rect(px + inner, py + inner, side, side);
  ctx.clip();
  if (cover) drawCover(ctx, cover, px + inner, py + inner, side, side);
  else {
    ctx.fillStyle = PALETTE.sky500;
    ctx.fillRect(px + inner, py + inner, side, side);
  }
  // 相紙的一點暖色與暗角
  const vignette = ctx.createRadialGradient(
    px + pw / 2,
    py + inner + side / 2,
    side * 0.3,
    px + pw / 2,
    py + inner + side / 2,
    side * 0.8,
  );
  vignette.addColorStop(0, 'rgba(255,230,180,0.06)');
  vignette.addColorStop(1, 'rgba(40,20,10,0.35)');
  ctx.fillStyle = vignette;
  ctx.fillRect(px + inner, py + inner, side, side);
  ctx.restore();
  // 手寫說明
  const brushReady = GlobalFonts.has(FONT_BRUSH);
  ctx.fillStyle = '#2B2340';
  ctx.font = brushReady ? `34px ${FONT_BRUSH}` : `bold 24px ${FONT_TEXT}`;
  ctx.textAlign = 'center';
  ctx.fillText(
    fitText(ctx, input.track.title.split(/[【[(（|]/)[0]?.trim() || input.track.title, side),
    px + pw / 2,
    py + inner + side + 48,
  );
  ctx.textAlign = 'left';
  // 膠帶
  ctx.save();
  ctx.translate(px + 40, py + 6);
  ctx.rotate(-0.5);
  ctx.fillStyle = rgba(accent, 0.45);
  ctx.fillRect(-40, -12, 90, 24);
  ctx.restore();
  ctx.restore();

  const tx = 460;
  const tw = 680;
  drawLabel(ctx, stateLabel(input), tx, 78, accent);
  drawTitleBlock(ctx, input, tx, 136, tw, {
    titleSize: 44,
    titleColor: PALETTE.white,
    subColor: PALETTE.sky300,
  });
  drawProgress(ctx, input, tx, 302, tw, 8, {
    track: rgba(PALETTE.white, 0.18),
    fill: accent,
    knob: PALETTE.white,
    text: PALETTE.sky300,
    glow: accent,
  });
  drawRequester(ctx, avatar, input, tx, 378, PALETTE.white, accent);
  drawPills(ctx, input, tx + tw, 378, rgba(PALETTE.white, 0.14), PALETTE.white);
}

export const RENDERERS: Readonly<Record<CardStyle, Renderer>> = {
  vinyl: drawVinyl,
  moonlight: drawMoonlight,
  dreamy: drawDreamy,
  pinkmoon: drawPinkMoon,
  ticket: drawTicket,
  blur: drawBlur,
  cassette: drawCassette,
  neon: drawNeon,
  polaroid: drawPolaroid,
};
