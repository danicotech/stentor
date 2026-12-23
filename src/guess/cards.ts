// 猜人名的五張畫面:等人、作答中、秘密答案、公布、排名。
//
// 沿用音樂卡片的星空底與畫圖工具(music/card-draw.ts),不另外發明一套風格。
// 輸入是純資料,輸出是 WebP;不認識 Discord,也不知道誰能看哪一張。

import { readFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';

import { createCanvas, loadImage, type Canvas, type Image } from '@napi-rs/canvas';

import {
  drawAurora,
  drawCircleImage,
  drawSkyBackground,
  drawStarfield,
  fitText,
  FONT_MONO,
  FONT_TEXT,
  PALETTE,
  rgba,
  roundRect,
  seededRandom,
  wrapLines,
  type Ctx,
} from '../music/card-draw.ts';
import { avatarFor, ensureFonts } from '../music/card.ts';
import {
  categoryLabel,
  groupsOf,
  limitLabel,
  MAX_PLAYERS,
  verdictOf,
  type EndReason,
  type GuessGame,
  type Outcome,
  type Player,
  type Turn,
  type Verdict,
} from './game.ts';
import { GROUP_IDS, GROUP_LABEL, PACKS, type GroupId, type PackId } from './pool.ts';

const W = 1200;
const H = 675;
const COLORS = [
  PALETTE.amber,
  PALETTE.teal,
  PALETTE.violet,
  PALETTE.pink,
  PALETTE.rose,
  PALETTE.aqua,
  PALETTE.mint,
  PALETTE.sky300,
] as const;

// ── 圖片 ────────────────────────────────────────────────────────────────

const IMAGE_TIMEOUT_MS = 6000;
const IMAGE_MAX_W = 1200;
const IMAGE_MAX_H = 900;

/**
 * 圖檔有沒有缺一截。解碼器讀到寫一半的圖會讓整個 process 段錯誤,try/catch 接不到,
 * 所以要在解碼前擋下來。認不出的格式放行。
 */
export function isWhole(bytes: Buffer): boolean {
  const size = bytes.length;
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    let at = 8;
    while (at + 12 <= size) {
      const end = at + 8 + bytes.readUInt32BE(at);
      if (end + 4 > size) return false;
      if (crc32(bytes.subarray(at + 4, end)) !== bytes.readUInt32BE(end)) return false;
      if (bytes.toString('latin1', at + 4, at + 8) === 'IEND') return true;
      at = end + 4;
    }
    return false;
  }
  const head = bytes.toString('latin1', 0, 4);
  if (head === 'RIFF') return size >= 12 && bytes.readUInt32LE(4) + 8 <= size;
  if (head === 'GIF8') return isWholeGif(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return isWholeJpeg(bytes);
  return size >= 4 && !'\x89PNG'.startsWith(head);
}

/** 一段一段走到影像資料才找結尾記號:EXIF 縮圖也是 JPEG,自己就有一個。 */
function isWholeJpeg(bytes: Buffer): boolean {
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return false;
    const marker = bytes[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    at += 2 + bytes.readUInt16BE(at + 2);
    if (marker === 0xda) return bytes.indexOf(Buffer.from([0xff, 0xd9]), at) >= 0;
  }
  return false;
}

function isWholeGif(bytes: Buffer): boolean {
  const palette = (flags = 0): number => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  let at = 13 + palette(bytes[10]);
  while (at < bytes.length) {
    const kind = bytes[at];
    if (kind === 0x3b) return true;
    if (kind === 0x21) at += 2;
    else if (kind === 0x2c) at += 11 + palette(bytes[at + 9]);
    else return false;
    // 後面接一串「長度＋資料」,長度 0 表示結束。
    while (at < bytes.length && bytes[at] !== 0) at += 1 + (bytes[at] as number);
    at += 1;
  }
  return false;
}

async function download(url: string): Promise<Buffer | null> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    headers: { 'user-agent': 'stentor' },
  });
  return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
}

/**
 * 抓題目的圖並縮小。題庫裡有兩千多像素的立繪,原尺寸留在記憶體裡沒有意義。
 * 抓不到回 null,由呼叫端換一題。
 */
export async function loadArt(url: string): Promise<Canvas | null> {
  try {
    const bytes = url.startsWith('file:') ? await readFile(new URL(url)) : await download(url);
    if (!bytes || !isWhole(bytes)) return null;
    const image = await loadImage(bytes);
    if (image.width < 60 || image.height < 60) return null;
    const scale = Math.min(1, IMAGE_MAX_W / image.width, IMAGE_MAX_H / image.height);
    const canvas = createCanvas(Math.round(image.width * scale), Math.round(image.height * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } catch {
    return null;
  }
}

type Art = Canvas | null;

interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/**
 * 橫圖填滿;直圖與方圖整張放進 `inner`,底下墊同一張圖的模糊版。
 * 立繪裁成橫的會只剩胸口,所以不能一律填滿。
 */
function drawArt(ctx: Ctx, art: Art, box: Box, radius: number, inner: Box = box): void {
  const { x, y, w, h } = box;
  ctx.save();
  roundRect(ctx, x, y, w, h, radius);
  ctx.clip();
  const g = ctx.createLinearGradient(x, y, x + w, y + h);
  g.addColorStop(0, PALETTE.sky700);
  g.addColorStop(1, PALETTE.sky500);
  ctx.fillStyle = g;
  ctx.fillRect(x, y, w, h);
  if (!art) {
    text(ctx, '？', x + w / 2, y + h / 2, h * 0.4, PALETTE.sky300, { align: 'center' });
    ctx.restore();
    return;
  }
  const cover = Math.max(w / art.width, h / art.height);
  const cw = art.width * cover;
  const ch = art.height * cover;
  if (art.width / art.height >= 1.3) {
    ctx.drawImage(art, x + (w - cw) / 2, y + (h - ch) / 2, cw, ch);
  } else {
    // 在小畫布上模糊再放大:原尺寸做 blur 慢很多,看起來沒有差別。
    const small = createCanvas(160, 90);
    const sctx = small.getContext('2d');
    sctx.filter = 'blur(7px)';
    const sw = 160 * (cw / w);
    const sh = 90 * (ch / h);
    sctx.drawImage(art, (160 - sw) / 2, 0, sw, sh);
    ctx.globalAlpha = 0.55;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(small, x, y, w, h);
    ctx.globalAlpha = 1;
    const fit = Math.min(inner.w / art.width, inner.h / art.height);
    const fw = art.width * fit;
    const fh = art.height * fit;
    ctx.drawImage(art, inner.x + (inner.w - fw) / 2, inner.y + (inner.h - fh) / 2, fw, fh);
  }
  ctx.restore();
}

// ── 小元件 ───────────────────────────────────────────────────────────────

interface TextOptions {
  readonly align?: 'left' | 'center' | 'right';
  readonly light?: boolean;
  readonly mono?: boolean;
  readonly max?: number;
}

function text(
  ctx: Ctx,
  value: string,
  x: number,
  y: number,
  size: number,
  color: string,
  options: TextOptions = {},
): void {
  ctx.font = `${options.light ? '' : 'bold '}${size}px ${options.mono ? FONT_MONO : FONT_TEXT}`;
  ctx.fillStyle = color;
  ctx.textAlign = options.align ?? 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(options.max ? fitText(ctx, value, options.max) : value, x, y);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

/** 字太長就縮小,縮到底還是放不下才截斷。名字被切掉比字小一點更糟。 */
function shrinkText(
  ctx: Ctx,
  value: string,
  x: number,
  y: number,
  size: number,
  max: number,
  min = 30,
): void {
  let current = size;
  for (; current > min; current -= 4) {
    ctx.font = `bold ${current}px ${FONT_TEXT}`;
    if (ctx.measureText(value).width <= max) break;
  }
  text(ctx, value, x, y, current, PALETTE.white, { max });
}

function panel(ctx: Ctx, x: number, y: number, w: number, h: number): void {
  roundRect(ctx, x, y, w, h, 24);
  ctx.fillStyle = rgba(PALETTE.sky900, 0.62);
  ctx.fill();
  ctx.strokeStyle = rgba(PALETTE.sky300, 0.25);
  ctx.lineWidth = 1.5;
  ctx.stroke();
}

function pillWidth(ctx: Ctx, value: string, size: number): number {
  ctx.font = `bold ${size}px ${FONT_TEXT}`;
  return ctx.measureText(value).width + 32;
}

/** 畫一顆膠囊,回傳寬度。 */
function pill(
  ctx: Ctx,
  value: string,
  x: number,
  y: number,
  color: string,
  size = 22,
  max = 420,
): number {
  ctx.font = `bold ${size}px ${FONT_TEXT}`;
  const label = fitText(ctx, value, max);
  const w = pillWidth(ctx, label, size);
  const h = size + 20;
  roundRect(ctx, x, y, w, h, h / 2);
  ctx.fillStyle = rgba(color, 0.18);
  ctx.fill();
  ctx.strokeStyle = rgba(color, 0.7);
  ctx.lineWidth = 1.5;
  ctx.stroke();
  text(ctx, label, x + 16, y + h / 2 + 1, size, color);
  return w;
}

type Avatars = ReadonlyMap<string, Image | null>;

async function avatarsOf(players: readonly Player[]): Promise<Avatars> {
  return new Map(
    await Promise.all(players.map(async (p) => [p.id, await avatarFor(p.avatarUrl)] as const)),
  );
}

function colorOf(game: GuessGame, id: string): string {
  const index = game.players.findIndex((p) => p.id === id);
  return COLORS[Math.max(0, index) % COLORS.length] as string;
}

function avatar(
  ctx: Ctx,
  game: GuessGame,
  player: Player,
  avatars: Avatars,
  cx: number,
  cy: number,
  r: number,
  glow = false,
): void {
  const color = colorOf(game, player.id);
  ctx.save();
  if (glow) {
    ctx.shadowColor = color;
    ctx.shadowBlur = 30;
  }
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
  const image = avatars.get(player.id) ?? null;
  const inner = r - Math.max(3, r * 0.05);
  if (image) {
    drawCircleImage(ctx, image, cx, cy, inner);
    return;
  }
  ctx.beginPath();
  ctx.arc(cx, cy, inner, 0, Math.PI * 2);
  ctx.fillStyle = PALETTE.sky800;
  ctx.fill();
  const initial = Array.from(player.name).at(-1) ?? '?';
  text(ctx, initial, cx, cy + 2, r * 0.9, color, { align: 'center' });
}

// 底圖每張都一樣,畫一次就好:極光與星空佔掉大半的繪製時間。
let backdrop: Canvas | null = null;

function begin(): { canvas: Canvas; ctx: Ctx } {
  ensureFonts();
  if (!backdrop) {
    backdrop = createCanvas(W, H);
    const bg = backdrop.getContext('2d');
    drawSkyBackground(bg, W, H);
    drawAurora(bg, W, H);
    drawStarfield(bg, W, H, 'guess', 260);
  }
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(backdrop, 0, 0);
  return { canvas, ctx };
}

const encode = (canvas: Canvas): Promise<Buffer> => canvas.encode('webp', 88);

function clock(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

// ── 等人 ────────────────────────────────────────────────────────────────

export async function lobbyCard(game: GuessGame): Promise<Buffer> {
  const avatars = await avatarsOf(game.players);
  const { canvas, ctx } = begin();
  const { settings } = game;

  panel(ctx, 40, 40, 460, 595);
  text(ctx, '猜人名', 80, 112, 68, PALETTE.white);
  text(ctx, '一個人猜，其他人只回答是或不是', 80, 172, 22, PALETTE.sky300, { light: true });

  const rows: readonly (readonly [string, string])[] = [
    ['題目', PACKS[settings.pack].label],
    ['每題', limitLabel(settings.limit)],
    ['免費 PASS', settings.passes === 0 ? '不能用' : `每人 ${settings.passes} 次`],
    ['回合', `每人輪 ${settings.rounds} 次`],
  ];
  rows.forEach(([label, value], i) => {
    const y = 232 + i * 62;
    roundRect(ctx, 66, y - 26, 408, 52, 14);
    ctx.fillStyle = rgba(PALETTE.sky500, 0.28);
    ctx.fill();
    text(ctx, label, 86, y, 22, PALETTE.sky300, { light: true });
    text(ctx, value, 454, y, 26, PALETTE.white, { align: 'right' });
  });
  ctx.font = `20px ${FONT_TEXT}`;
  const chosen = groupsOf(settings);
  // 全部列出來會超過三行。
  const names = (list: readonly GroupId[]) => list.map((g) => GROUP_LABEL[g]).join('、');
  const left = GROUP_IDS.filter((g) => !chosen.includes(g));
  const groups =
    left.length === 0
      ? `全部 ${chosen.length} 種分類`
      : left.length < 6
        ? `${chosen.length} 種分類，不含：${names(left)}`
        : names(chosen);
  wrapLines(ctx, groups, 400, 3).forEach((line, i) => {
    text(ctx, line, 80, 494 + i * 30, 20, PALETTE.aqua, { light: true });
  });
  text(ctx, '越快猜中分數越高：3、2、1 分', 80, 604, 20, PALETTE.amber);

  panel(ctx, 530, 40, 630, 595);
  text(ctx, `玩家 ${game.players.length} / ${MAX_PLAYERS}`, 566, 88, 30, PALETTE.white);
  game.players.forEach((p, i) => {
    const cx = 625 + (i % 4) * 147;
    const cy = 186 + Math.floor(i / 4) * 150;
    avatar(ctx, game, p, avatars, cx, cy, 44, p.id === game.hostId);
    text(ctx, p.name, cx, cy + 66, 21, PALETTE.white, { align: 'center', max: 136 });
    if (p.id === game.hostId) {
      text(ctx, '房主', cx, cy + 90, 17, PALETTE.amber, { align: 'center' });
    }
  });
  if (game.players.length < 2) {
    text(ctx, '至少再一個人就能開始', 845, 420, 28, PALETTE.sky300, { align: 'center' });
    text(ctx, '按下面的「加入」', 845, 462, 22, PALETTE.sky300, { align: 'center', light: true });
  }
  return encode(canvas);
}

// ── 作答中 ───────────────────────────────────────────────────────────────

const VERDICTS: Readonly<Record<Verdict, readonly [string, string]>> = {
  pending: ['等大家回答…', PALETTE.sky300],
  yes: ['是', PALETTE.mint],
  no: ['不是', PALETTE.rose],
  split: ['意見不同', PALETTE.amber],
};
const VISIBLE_ENTRIES = 4;

/** 還沒人發問時的示範。跟著房主選的大類走,不能跟著這題抽到的分類走。 */
const EXAMPLES: Readonly<Record<PackId, string>> = {
  all: '例如「是活的嗎？」「真的存在嗎？」',
  real: '例如「他是男生嗎？」「他是台灣人嗎？」',
  fictional: '例如「是活的嗎？」「是動畫角色嗎？」',
  pokemon: '例如「是火屬性嗎？」「會進化嗎？」',
  pal: '例如「可以騎嗎？」「是火屬性嗎？」',
  minecraft: '例如「是生物嗎？」「可以合成嗎？」',
  object: '例如「家裡會有嗎？」「要插電嗎？」',
  food: '例如「是甜的嗎？」「是台灣的嗎？」',
  animal: '例如「會飛嗎？」「比人大嗎？」',
  job: '例如「要穿制服嗎？」「在戶外工作嗎？」',
  custom: '例如「是活的嗎？」「真的存在嗎？」',
};

function scoreboard(ctx: Ctx, game: GuessGame, avatars: Avatars, currentId: string): void {
  panel(ctx, 470, 490, 690, 145);
  const players = game.active;
  // 七人以上排成兩列,否則名字會疊在一起。
  const columns = players.length > 6 ? Math.ceil(players.length / 2) : players.length;
  const cell = 670 / columns;
  players.forEach((p, i) => {
    const cx = 480 + cell * ((i % columns) + 0.5);
    const color = p.id === currentId ? PALETTE.amber : PALETTE.white;
    if (players.length > 6) {
      const cy = 528 + Math.floor(i / columns) * 68;
      avatar(ctx, game, p, avatars, cx - cell / 2 + 26, cy, 20, p.id === currentId);
      text(ctx, p.name, cx - cell / 2 + 52, cy - 10, 16, color, { max: cell - 58 });
      text(ctx, `${p.score} 分`, cx - cell / 2 + 52, cy + 12, 15, PALETTE.sky300, { light: true });
      return;
    }
    avatar(ctx, game, p, avatars, cx, 535, 30, p.id === currentId);
    text(ctx, p.name, cx, 585, 20, color, { align: 'center', max: cell - 12 });
    text(ctx, `${p.score} 分`, cx, 611, 18, PALETTE.sky300, { align: 'center', light: true });
  });
}

export async function turnCard(game: GuessGame, turn: Turn, now: number): Promise<Buffer> {
  const player = game.players.find((p) => p.id === turn.playerId) as Player;
  const avatars = await avatarsOf(game.active);
  const { canvas, ctx } = begin();
  const { limit } = game.settings;

  panel(ctx, 40, 40, 400, 595);
  const g = ctx.createRadialGradient(240, 210, 20, 240, 210, 190);
  g.addColorStop(0, rgba(PALETTE.amber, 0.32));
  g.addColorStop(1, rgba(PALETTE.amber, 0));
  ctx.fillStyle = g;
  ctx.fillRect(42, 42, 396, 380);
  text(ctx, `第 ${game.round} / ${game.settings.rounds} 回合・輪到`, 240, 84, 24, PALETTE.sky300, {
    align: 'center',
    light: true,
  });
  avatar(ctx, game, player, avatars, 240, 200, 80, true);
  text(ctx, player.name, 240, 326, 44, PALETTE.white, { align: 'center', max: 340 });
  text(ctx, '只有這位不知道答案', 240, 372, 22, PALETTE.sky300, { align: 'center', light: true });

  const category = categoryLabel(game.settings);
  const passes = `PASS ${player.passesLeft}`;
  const width = pillWidth(ctx, category, 22) + 10 + pillWidth(ctx, passes, 22);
  const left = 240 - width / 2;
  const used = pill(ctx, category, left, 410, PALETTE.aqua);
  pill(ctx, passes, left + used + 10, 410, player.passesLeft > 0 ? PALETTE.amber : PALETTE.sky300);

  const timed = limit.kind === 'time';
  const total = timed ? limit.seconds * 1000 : limit.count;
  const remaining = timed ? Math.max(0, turn.dueAt - now) : limit.count - turn.entries.length;
  const share = Math.min(1, Math.max(0, remaining / total));
  text(ctx, timed ? '剩餘時間' : '剩餘次數', 74, 494, 20, PALETTE.sky300, { light: true });
  text(ctx, timed ? clock(remaining) : `${remaining} / ${total}`, 406, 494, 26, PALETTE.white, {
    align: 'right',
    mono: true,
  });
  roundRect(ctx, 74, 516, 332, 14, 7);
  ctx.fillStyle = rgba(PALETTE.sky300, 0.2);
  ctx.fill();
  if (share > 0) {
    roundRect(ctx, 74, 516, Math.max(14, 332 * share), 14, 7);
    ctx.fillStyle = share > 1 / 3 ? PALETTE.amber : PALETTE.rose;
    ctx.fill();
  }
  text(ctx, '按「輸入」發問或直接猜名字', 240, 588, 22, PALETTE.amber, { align: 'center' });

  panel(ctx, 470, 40, 690, 425);
  text(ctx, '猜題紀錄', 500, 80, 28, PALETTE.white);
  text(ctx, `已猜 ${turn.entries.length} 次`, 1130, 80, 22, PALETTE.sky300, {
    align: 'right',
    light: true,
  });
  if (turn.entries.length === 0) {
    text(ctx, '還沒有人發問', 815, 240, 32, PALETTE.sky300, { align: 'center' });
    text(ctx, EXAMPLES[game.settings.pack], 815, 290, 22, PALETTE.sky300, {
      align: 'center',
      light: true,
    });
  }
  turn.entries.slice(-VISIBLE_ENTRIES).forEach((entry, i, shown) => {
    const latest = i === shown.length - 1;
    const y = 112 + i * 84;
    roundRect(ctx, 494, y, 642, 70, 16);
    ctx.fillStyle = latest ? rgba(PALETTE.amber, 0.16) : rgba(PALETTE.sky500, 0.28);
    ctx.fill();
    text(ctx, String(entry.number), 526, y + 36, 24, PALETTE.sky300, {
      mono: true,
      align: 'center',
    });
    const verdict = verdictOf(entry);
    // 只有最新一題還能回答;舊的沒人理就標「沒人回答」,不要永遠顯示在等。
    const [label, color] =
      verdict === 'pending' && !latest ? ['沒人回答', PALETTE.sky300] : VERDICTS[verdict];
    const w = pillWidth(ctx, label, 22);
    pill(ctx, label, 1118 - w, y + 14, color);
    text(ctx, entry.text, 560, y + 36, 28, PALETTE.white, { max: 1118 - w - 20 - 560 });
  });

  scoreboard(ctx, game, avatars, player.id);
  return encode(canvas);
}

// ── 秘密答案 ─────────────────────────────────────────────────────────────

export async function secretCard(game: GuessGame, turn: Turn, art: Art): Promise<Buffer> {
  const player = game.players.find((p) => p.id === turn.playerId) as Player;
  const avatars = await avatarsOf([player]);
  const { canvas, ctx } = begin();
  const { person } = turn;

  text(ctx, '秘密答案・只有你看得到', 40, 68, 28, PALETTE.amber);
  drawArt(ctx, art, { x: 40, y: 110, w: 680, h: 383 }, 24);

  panel(ctx, 750, 110, 410, 383);
  text(ctx, `${player.name} 要猜的是`, 786, 160, 24, PALETTE.sky300, { light: true, max: 340 });
  shrinkText(ctx, person.name, 786, 226, 64, 340, 24);
  pill(ctx, person.work || GROUP_LABEL[person.group], 786, 278, PALETTE.aqua, 22, 300);
  if (person.aliases.length > 0) {
    text(ctx, '這些也算對', 786, 366, 20, PALETTE.sky300, { light: true });
    ctx.font = `bold 24px ${FONT_TEXT}`;
    wrapLines(ctx, person.aliases.slice(0, 4).join('、'), 340, 2).forEach((line, i) => {
      text(ctx, line, 786, 402 + i * 36, 24, PALETTE.white);
    });
  }

  panel(ctx, 40, 523, 1120, 112);
  avatar(ctx, game, player, avatars, 104, 579, 36);
  text(ctx, '別說出名字！被問到時，回答「是」或「不是」就好', 164, 579, 30, PALETTE.white, {
    max: 960,
  });
  return encode(canvas);
}

// ── 公布 ────────────────────────────────────────────────────────────────

const HEADLINE: Readonly<Record<EndReason, (name: string) => string>> = {
  solved: (name) => `${name} 猜中了！`,
  time: (name) => `時間到，${name} 沒猜出來`,
  tries: (name) => `次數用完，${name} 沒猜出來`,
  idle: (name) => `${name} 太久沒動作，先跳過`,
  forfeit: (name) => `${name} 棄權`,
  voted: (name) => `大家投票跳過 ${name}`,
  left: (name) => `${name} 這一輪結束`,
  passed: (name) => `${name} 用了 PASS`,
};

export async function revealCard(game: GuessGame, outcome: Outcome, art: Art): Promise<Buffer> {
  const player = game.players.find((p) => p.id === outcome.playerId) as Player;
  const avatars = await avatarsOf([player]);
  const { canvas, ctx } = begin();
  const won = outcome.reason === 'solved';
  const { person } = outcome;

  drawArt(ctx, art, { x: 0, y: 0, w: W, h: H }, 0, { x: 40, y: 16, w: W - 80, h: 410 });
  const g = ctx.createLinearGradient(0, 150, 0, H);
  g.addColorStop(0, rgba(PALETTE.sky900, 0));
  g.addColorStop(0.5, rgba(PALETTE.sky900, 0.55));
  g.addColorStop(0.66, rgba(PALETTE.sky900, 0.9));
  g.addColorStop(1, rgba(PALETTE.sky900, 0.98));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  if (won) {
    const random = seededRandom(person.name);
    const colors = [PALETTE.amber, PALETTE.teal, PALETTE.pink, PALETTE.violet];
    for (let i = 0; i < 90; i += 1) {
      ctx.save();
      ctx.translate(random() * W, random() * 330);
      ctx.rotate(random() * 6);
      ctx.fillStyle = colors[i % 4] as string;
      ctx.fillRect(-7, -3, 14, 6);
      ctx.restore();
    }
  }

  avatar(ctx, game, player, avatars, 122, 500, 62, won);
  text(
    ctx,
    HEADLINE[outcome.reason](player.name),
    214,
    452,
    32,
    won ? PALETTE.amber : PALETTE.rose,
    {
      max: 700,
    },
  );
  shrinkText(ctx, person.name, 214, 522, 76, 640);

  let x = 60;
  x += pill(ctx, person.work || GROUP_LABEL[person.group], x, 596, PALETTE.aqua, 22, 360) + 12;
  if (outcome.tries > 0) x += pill(ctx, `猜了 ${outcome.tries} 次`, x, 596, PALETTE.sky300) + 12;
  if (outcome.reason === 'passed') {
    // 還是同一個人的回合:沒有得分,也還沒輪到下一位。
    text(ctx, '換一題，繼續猜', 1140, 617, 26, PALETTE.white, { align: 'right', max: 330 });
    return encode(canvas);
  }
  pill(ctx, `花了 ${duration(outcome.elapsedMs)}`, x, 596, PALETTE.sky300);

  text(ctx, `+${outcome.points}`, 1140, 500, 104, won ? PALETTE.amber : PALETTE.sky300, {
    align: 'right',
    mono: true,
  });
  const next = game.upcoming();
  text(ctx, next ? `下一位：${next.name}` : '最後一題，準備看排名', 1140, 617, 26, PALETTE.white, {
    align: 'right',
    max: 330,
  });
  return encode(canvas);
}

// ── 排名 ────────────────────────────────────────────────────────────────

export async function resultCard(game: GuessGame): Promise<Buffer> {
  const ranking = game.ranking();
  const avatars = await avatarsOf(ranking);
  const { canvas, ctx } = begin();
  const best = ranking[0]?.score ?? 0;
  const winners = best > 0 ? ranking.filter((p) => p.score === best) : [];

  panel(ctx, 40, 40, 400, 595);
  const g = ctx.createRadialGradient(240, 260, 20, 240, 260, 210);
  g.addColorStop(0, rgba(PALETTE.amber, 0.4));
  g.addColorStop(1, rgba(PALETTE.amber, 0));
  ctx.fillStyle = g;
  ctx.fillRect(42, 42, 396, 460);
  const title = winners.length === 0 ? '沒有人得分' : winners.length > 1 ? '並列第一' : '冠軍';
  text(ctx, title, 240, 104, 44, PALETTE.amber, { align: 'center' });
  const shown = winners.slice(0, 3);
  shown.forEach((p, i) => {
    const r = shown.length === 1 ? 100 : 56;
    const cx = 240 + (i - (shown.length - 1) / 2) * 122;
    avatar(ctx, game, p, avatars, cx, 270, r, true);
  });
  const names = winners.map((p) => p.name).join('、');
  if (names) {
    text(ctx, names, 240, 430, 40, PALETTE.white, { align: 'center', max: 350 });
    text(ctx, `${best} 分`, 240, 500, 48, PALETTE.amber, { align: 'center' });
  }
  text(ctx, `共 ${game.players.length} 位玩家`, 240, 590, 22, PALETTE.sky300, {
    align: 'center',
    light: true,
  });

  panel(ctx, 470, 40, 690, 595);
  text(ctx, '最終排名', 500, 84, 30, PALETTE.white);
  const columns = ranking.length > 6 ? 2 : 1;
  const width = columns === 1 ? 642 : 315;
  ranking.forEach((p, i) => {
    const x = 494 + Math.floor(i / 6) * (width + 12);
    const y = 122 + (i % 6) * 84;
    // 同分同名次。
    const place = ranking.findIndex((q) => q.score === p.score) + 1;
    roundRect(ctx, x, y, width, 72, 16);
    ctx.fillStyle =
      place === 1 && best > 0 ? rgba(PALETTE.amber, 0.18) : rgba(PALETTE.sky500, 0.28);
    ctx.fill();
    text(ctx, String(place), x + 28, y + 37, 26, PALETTE.sky300, { mono: true, align: 'center' });
    avatar(ctx, game, p, avatars, x + 78, y + 36, 26);
    text(ctx, `${p.score} 分`, x + width - 18, y + 37, 26, PALETTE.amber, { align: 'right' });
    const detail = columns === 1 ? `猜中 ${p.solved} 題` : '';
    if (detail) {
      text(ctx, detail, x + width - 118, y + 38, 20, PALETTE.sky300, {
        align: 'right',
        light: true,
      });
    }
    text(ctx, p.name, x + 118, y + 37, columns === 1 ? 28 : 22, PALETTE.white, {
      max: columns === 1 ? 270 : 108,
    });
  });
  return encode(canvas);
}
