// 猜人名的六張畫面:等人、作答中、秘密答案、公布、排名、提前收場。
//
// 這裡決定畫什麼內容;長什麼樣子(配色、底圖、材質、版面走向)由 looks.ts 的樣式決定,
// 所以每一張都吃一個 LookId,而且不寫死任何顏色。
// 輸入是純資料,輸出是 WebP;不認識 Discord,也不知道誰能看哪一張。

import { readFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';

import { createCanvas, GlobalFonts, loadImage, type Canvas, type Image } from '@napi-rs/canvas';

import {
  drawCircleImage,
  fitText,
  FONT_BRUSH,
  FONT_MONO,
  FONT_TEXT,
  PALETTE,
  rgba,
  roundRect,
  wrapLines,
  type Ctx,
} from '../music/card-draw.ts';
import { avatarFor, ensureFonts } from '../music/card.ts';
import {
  categoryLabel,
  groupsOf,
  limitLabel,
  MAX_PLAYERS,
  MIN_PLAYERS,
  verdictOf,
  type EndReason,
  type GuessGame,
  type Outcome,
  type Player,
  type Turn,
  type Verdict,
} from './game.ts';
import {
  backdropOf,
  drawMotif,
  drawParty,
  H,
  LOOKS,
  W,
  type Box,
  type Look,
  type LookId,
} from './looks.ts';
import { GROUP_IDS, GROUP_LABEL, PACKS, type GroupId, type PackId } from './pool.ts';

/** 玩家頭像的外框,一人一色。 */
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

/**
 * 橫圖填滿;直圖與方圖整張放進 `inner`,底下墊同一張圖的模糊版。
 * 立繪裁成橫的會只剩胸口,所以不能一律填滿。
 */
function drawArt(ctx: Ctx, look: Look, art: Art, box: Box, radius: number, inner: Box = box): void {
  const { x, y, w, h } = box;
  ctx.save();
  roundRect(ctx, x, y, w, h, radius);
  ctx.clip();
  ctx.fillStyle = look.deep;
  ctx.fillRect(x, y, w, h);
  if (!art) {
    text(ctx, '？', inner.x + inner.w / 2, inner.y + inner.h / 2, inner.h * 0.4, look.dim, {
      align: 'center',
    });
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

type Align = 'left' | 'center' | 'right';

interface TextOptions {
  readonly align?: Align;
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
  color: string,
  max: number,
  align: Align = 'left',
): void {
  let current = size;
  for (; current > 24; current -= 4) {
    ctx.font = `bold ${current}px ${FONT_TEXT}`;
    if (ctx.measureText(value).width <= max) break;
  }
  text(ctx, value, x, y, current, color, { max, align });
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

/** 一整排膠囊;`x` 是左緣,置中時是中線。 */
function pills(
  ctx: Ctx,
  items: readonly (readonly [string, string])[],
  x: number,
  y: number,
  align: 'left' | 'center' = 'left',
  max = 360,
): void {
  ctx.font = `bold 22px ${FONT_TEXT}`;
  const labels = items.map(([label, color]) => [fitText(ctx, label, max), color] as const);
  const total = labels.reduce((sum, [label]) => sum + pillWidth(ctx, label, 22) + 12, -12);
  let at = align === 'center' ? x - total / 2 : x;
  for (const [label, color] of labels) at += pill(ctx, label, at, y, color) + 12;
}

/** 面板裡的一列。 */
function row(ctx: Ctx, look: Look, box: Box, hot = false): void {
  roundRect(ctx, box.x, box.y, box.w, box.h, 14);
  ctx.fillStyle = hot ? rgba(look.accent, 0.18) : look.row;
  ctx.fill();
}

/** 面板中央一圈柔光。 */
function glow(ctx: Ctx, color: string, cx: number, cy: number, r: number): void {
  const g = ctx.createRadialGradient(cx, cy, 20, cx, cy, r);
  g.addColorStop(0, rgba(color, 0.34));
  g.addColorStop(1, rgba(color, 0));
  ctx.fillStyle = g;
  ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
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
  lit = false,
): void {
  const color = colorOf(game, player.id);
  ctx.save();
  if (lit) {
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

/** 一排四個、最多三排的頭像。等人與提前收場都用這個。 */
function seats(
  ctx: Ctx,
  look: Look,
  game: GuessGame,
  avatars: Avatars,
  x: number,
  below: (player: Player) => string,
  capacity: number,
): void {
  for (let i = 0; i < capacity; i += 1) {
    const cx = x + 95 + (i % 4) * 147;
    const cy = 176 + Math.floor(i / 4) * 145;
    const player = game.players[i];
    if (!player) {
      ctx.save();
      ctx.setLineDash([7, 7]);
      ctx.strokeStyle = rgba(look.dim, 0.4);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, 40, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      continue;
    }
    avatar(ctx, game, player, avatars, cx, cy, 44, player.id === game.hostId);
    text(ctx, player.name, cx, cy + 64, 21, look.ink, { align: 'center', max: 136 });
    text(ctx, below(player), cx, cy + 88, 17, look.accent, { align: 'center' });
  }
}

function begin(id: LookId): { canvas: Canvas; ctx: Ctx; look: Look } {
  ensureFonts();
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(backdropOf(id), 0, 0);
  return { canvas, ctx, look: LOOKS[id] };
}

/** 左右兩塊並排時各自的左緣。`first` 是主要那塊的寬度。 */
function columns(look: Look, first: number): { a: number; b: number; second: number } {
  const second = W - 110 - first;
  return look.flip ? { a: 70 + second, b: 40, second } : { a: 40, b: 70 + first, second };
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

export async function lobbyCard(game: GuessGame, id: LookId): Promise<Buffer> {
  const avatars = await avatarsOf(game.players);
  const { canvas, ctx, look } = begin(id);
  const { settings } = game;
  const { a, b } = columns(look, 460);

  look.panel(ctx, { x: a, y: 40, w: 460, h: 595 });
  if (look.brush && GlobalFonts.has(FONT_BRUSH)) {
    ctx.font = `84px ${FONT_BRUSH}`;
    ctx.fillStyle = look.ink;
    ctx.fillText('猜人名', a + 40, 136);
  } else {
    text(ctx, '猜人名', a + 40, 112, 68, look.ink);
  }
  text(ctx, '一個人猜，其他人只回答是或不是', a + 40, 172, 22, look.dim, { light: true });

  const rows: readonly (readonly [string, string])[] = [
    ['題目', PACKS[settings.pack].label],
    ['深度', settings.depth === 5 ? '5（全部）' : `${settings.depth}（最深 5）`],
    ['每題', limitLabel(settings.limit)],
    ['免費 PASS', settings.passes === 0 ? '不能用' : `每人 ${settings.passes} 次`],
    ['回合', `每人輪 ${settings.rounds} 次`],
  ];
  rows.forEach(([label, value], i) => {
    const y = 218 + i * 55;
    row(ctx, look, { x: a + 26, y: y - 24, w: 408, h: 48 });
    text(ctx, label, a + 46, y, 22, look.dim, { light: true });
    text(ctx, value, a + 414, y, 26, look.ink, { align: 'right' });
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
    text(ctx, line, a + 40, 494 + i * 30, 20, look.info, { light: true });
  });
  text(ctx, '越快猜中分數越高：3、2、1 分', a + 40, 604, 20, look.accent);

  look.panel(ctx, { x: b, y: 40, w: 630, h: 595 });
  const count = game.players.length;
  text(ctx, `玩家 ${count} / ${MAX_PLAYERS}`, b + 36, 88, 30, look.ink);
  seats(ctx, look, game, avatars, b, (p) => (p.id === game.hostId ? '房主' : ''), MAX_PLAYERS);
  const [status, color] =
    count < MIN_PLAYERS
      ? ['至少再一個人就能開始，按下面的「加入」', look.dim]
      : count < MAX_PLAYERS
        ? ['可以開始了，也還能再加入', look.good]
        : ['滿了，等房主按「開始」', look.accent];
  text(ctx, status, b + 315, 604, 22, color, { align: 'center' });
  return encode(canvas);
}

// ── 作答中 ───────────────────────────────────────────────────────────────

const VERDICTS: Readonly<Record<Verdict, readonly [string, 'dim' | 'good' | 'bad' | 'accent']>> = {
  pending: ['等大家回答…', 'dim'],
  yes: ['是', 'good'],
  no: ['不是', 'bad'],
  split: ['意見不同', 'accent'],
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

function scoreboard(
  ctx: Ctx,
  look: Look,
  game: GuessGame,
  avatars: Avatars,
  currentId: string,
  x: number,
): void {
  look.panel(ctx, { x, y: 490, w: 690, h: 145 });
  const players = game.active;
  // 七人以上排成兩列,否則名字會疊在一起。
  const perRow = players.length > 6 ? Math.ceil(players.length / 2) : players.length;
  const cell = 670 / perRow;
  players.forEach((p, i) => {
    const cx = x + 10 + cell * ((i % perRow) + 0.5);
    const color = p.id === currentId ? look.accent : look.ink;
    if (players.length > 6) {
      const cy = 528 + Math.floor(i / perRow) * 68;
      avatar(ctx, game, p, avatars, cx - cell / 2 + 26, cy, 20, p.id === currentId);
      text(ctx, p.name, cx - cell / 2 + 52, cy - 10, 16, color, { max: cell - 58 });
      text(ctx, `${p.score} 分`, cx - cell / 2 + 52, cy + 12, 15, look.dim, { light: true });
      return;
    }
    avatar(ctx, game, p, avatars, cx, 535, 30, p.id === currentId);
    text(ctx, p.name, cx, 585, 20, color, { align: 'center', max: cell - 12 });
    text(ctx, `${p.score} 分`, cx, 611, 18, look.dim, { align: 'center', light: true });
  });
}

export async function turnCard(
  game: GuessGame,
  turn: Turn,
  now: number,
  id: LookId,
): Promise<Buffer> {
  const player = game.players.find((p) => p.id === turn.playerId) as Player;
  const avatars = await avatarsOf(game.active);
  const { canvas, ctx, look } = begin(id);
  const { limit } = game.settings;
  const { a, b } = columns(look, 400);
  const mid = a + 200;

  look.panel(ctx, { x: a, y: 40, w: 400, h: 595 });
  glow(ctx, look.accent, mid, 210, 168);
  text(ctx, `第 ${game.round} / ${game.settings.rounds} 回合・輪到`, mid, 84, 24, look.dim, {
    align: 'center',
    light: true,
  });
  avatar(ctx, game, player, avatars, mid, 200, 80, true);
  text(ctx, player.name, mid, 326, 44, look.ink, { align: 'center', max: 340 });
  text(ctx, '只有這位不知道答案', mid, 372, 22, look.dim, { align: 'center', light: true });
  pills(
    ctx,
    [
      [categoryLabel(game.settings), look.info],
      [`PASS ${player.passesLeft}`, player.passesLeft > 0 ? look.accent : look.dim],
    ],
    mid,
    410,
    'center',
  );

  const timed = limit.kind === 'time';
  const total = timed ? limit.seconds * 1000 : limit.count;
  const remaining = timed ? Math.max(0, turn.dueAt - now) : limit.count - turn.entries.length;
  const share = Math.min(1, Math.max(0, remaining / total));
  const low = share <= 1 / 3;
  text(ctx, timed ? '剩餘時間' : '剩餘次數', a + 34, 494, 20, look.dim, { light: true });
  text(
    ctx,
    timed ? clock(remaining) : `${remaining} / ${total}`,
    a + 366,
    494,
    26,
    low ? look.bad : look.ink,
    { align: 'right', mono: true },
  );
  roundRect(ctx, a + 34, 516, 332, 14, 7);
  ctx.fillStyle = rgba(look.dim, 0.25);
  ctx.fill();
  if (share > 0) {
    roundRect(ctx, a + 34, 516, Math.max(14, 332 * share), 14, 7);
    ctx.fillStyle = low ? look.bad : look.accent;
    ctx.fill();
  }
  const hint =
    !timed && remaining === 1
      ? '最後一次，直接猜名字吧'
      : timed && low
        ? '快沒時間了，直接猜名字吧'
        : '按「輸入」發問或直接猜名字';
  text(ctx, hint, mid, 588, 22, look.accent, { align: 'center' });

  look.panel(ctx, { x: b, y: 40, w: 690, h: 425 });
  text(ctx, '猜題紀錄', b + 30, 80, 28, look.ink);
  text(ctx, `已猜 ${turn.entries.length} 次`, b + 660, 80, 22, look.dim, {
    align: 'right',
    light: true,
  });
  if (turn.entries.length === 0) {
    text(ctx, '還沒有人發問', b + 345, 240, 32, look.dim, { align: 'center' });
    text(ctx, EXAMPLES[game.settings.pack], b + 345, 290, 22, look.dim, {
      align: 'center',
      light: true,
    });
  }
  turn.entries.slice(-VISIBLE_ENTRIES).forEach((entry, i, shown) => {
    const latest = i === shown.length - 1;
    const y = 112 + i * 84;
    row(ctx, look, { x: b + 24, y, w: 642, h: 70 }, latest);
    text(ctx, String(entry.number), b + 56, y + 36, 24, look.dim, { mono: true, align: 'center' });
    const verdict = verdictOf(entry);
    // 只有最新一題還能回答;舊的沒人理就標「沒人回答」,不要永遠顯示在等。
    const [label, tone] =
      verdict === 'pending' && !latest ? (['沒人回答', 'dim'] as const) : VERDICTS[verdict];
    const w = pillWidth(ctx, label, 22);
    pill(ctx, label, b + 648 - w, y + 14, look[tone]);
    text(ctx, entry.text, b + 90, y + 36, 28, look.ink, { max: 648 - w - 20 - 90 });
  });

  scoreboard(ctx, look, game, avatars, player.id, b);
  return encode(canvas);
}

// ── 秘密答案 ─────────────────────────────────────────────────────────────

export async function secretCard(
  game: GuessGame,
  turn: Turn,
  art: Art,
  id: LookId,
): Promise<Buffer> {
  const player = game.players.find((p) => p.id === turn.playerId) as Player;
  const avatars = await avatarsOf([player]);
  const { canvas, ctx, look } = begin(id);
  const { person } = turn;
  const { a, b } = columns(look, 680);

  look.panel(ctx, { x: 40, y: 34, w: 1120, h: 62 });
  text(ctx, '秘密答案・只有你看得到', 600, 66, 28, look.accent, { align: 'center' });
  look.frame(ctx, { x: a, y: 116, w: 680, h: 387 }, (box, radius) =>
    drawArt(ctx, look, art, box, radius),
  );

  look.panel(ctx, { x: b, y: 116, w: 410, h: 387 });
  text(ctx, `${player.name} 要猜的是`, b + 36, 166, 24, look.dim, { light: true, max: 340 });
  shrinkText(ctx, person.name, b + 36, 232, 64, look.ink, 340);
  pill(ctx, person.work || GROUP_LABEL[person.group], b + 36, 284, look.info, 22, 300);
  if (person.aliases.length > 0) {
    text(ctx, '這些也算對', b + 36, 372, 20, look.dim, { light: true });
    ctx.font = `bold 24px ${FONT_TEXT}`;
    wrapLines(ctx, person.aliases.slice(0, 4).join('、'), 340, 2).forEach((line, i) => {
      text(ctx, line, b + 36, 408 + i * 36, 24, look.ink);
    });
  }

  look.panel(ctx, { x: 40, y: 523, w: 1120, h: 112 });
  avatar(ctx, game, player, avatars, 114, 579, 36);
  text(ctx, '別說出名字！被問到時，回答「是」或「不是」就好', 174, 579, 30, look.ink, {
    max: 950,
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

/** 猜中是強調色,沒猜出來是紅色;自己或大家決定跳過的不算失敗。 */
const TONE: Readonly<Record<EndReason, 'accent' | 'bad' | 'info' | 'dim'>> = {
  solved: 'accent',
  time: 'bad',
  tries: 'bad',
  idle: 'dim',
  forfeit: 'dim',
  voted: 'info',
  left: 'dim',
  passed: 'info',
};

export async function revealCard(
  game: GuessGame,
  outcome: Outcome,
  art: Art,
  id: LookId,
): Promise<Buffer> {
  const player = game.players.find((p) => p.id === outcome.playerId) as Player;
  const avatars = await avatarsOf([player]);
  const { canvas, ctx, look } = begin(id);
  const { person, reason } = outcome;
  const won = reason === 'solved';
  const tone = look[TONE[reason]];
  const headline = HEADLINE[reason](player.name);

  const facts: (readonly [string, string])[] = [
    [person.work || GROUP_LABEL[person.group], look.info],
  ];
  if (outcome.tries > 0) facts.push([`猜了 ${outcome.tries} 次`, look.dim]);
  // PASS 之後還是同一個人的回合:沒有得分,也還沒輪到下一位。
  const passed = reason === 'passed';
  if (!passed) facts.push([`花了 ${duration(outcome.elapsedMs)}`, look.dim]);
  const next = game.upcoming();
  const footer = passed ? '換一題，繼續猜' : next ? `下一位：${next.name}` : '最後一題，準備看排名';
  const points = passed ? '' : `+${outcome.points}`;

  if (look.reveal === 'frame') {
    const { a, b } = columns(look, 650);
    const box = { x: a + 6, y: 48, w: 638, h: 430 };
    look.frame(ctx, box, (inner, radius) => drawArt(ctx, look, art, inner, radius));
    look.panel(ctx, { x: b, y: 40, w: 440, h: 446 });
    if (won) drawParty(ctx, look, person.name, { x: b + 16, y: 56, w: 408, h: 170 });
    glow(ctx, tone, b + 220, 146, 100);
    drawMotif(ctx, reason, b + 220, 142, 58, tone);
    ctx.font = `bold 28px ${FONT_TEXT}`;
    const lines = wrapLines(ctx, headline, 384, 2);
    lines.forEach((line, i) => {
      const y = 262 + (i - (lines.length - 1) / 2) * 36;
      text(ctx, line, b + 220, y, 28, tone, { align: 'center' });
    });
    text(ctx, '答案是', b + 220, 328, 20, look.dim, { align: 'center', light: true });
    shrinkText(ctx, person.name, b + 220, 386, 62, look.ink, 392, 'center');
    pills(ctx, facts.slice(0, 1), b + 220, 430, 'center', 350);

    look.panel(ctx, { x: 40, y: 512, w: 1120, h: 123 });
    avatar(ctx, game, player, avatars, 122, 573, 44, won);
    pills(ctx, facts.slice(1), 196, 553);
    const edge = points ? 1000 : 1120;
    text(ctx, footer, edge, 574, 26, look.ink, { align: 'right', max: 380 });
    if (points) {
      const color = won ? look.accent : look.dim;
      text(ctx, points, 1124, 575, 66, color, { align: 'right', mono: true });
    }
    return encode(canvas);
  }

  drawArt(ctx, look, art, { x: 0, y: 0, w: W, h: H }, 0, { x: 40, y: 16, w: W - 80, h: 410 });
  const veil = ctx.createLinearGradient(0, 150, 0, H);
  veil.addColorStop(0, rgba(look.deep, 0));
  veil.addColorStop(0.5, rgba(look.deep, 0.55));
  veil.addColorStop(0.6, rgba(look.deep, 0.9));
  veil.addColorStop(1, rgba(look.deep, 0.98));
  ctx.fillStyle = veil;
  ctx.fillRect(0, 0, W, H);
  if (won) drawParty(ctx, look, person.name, { x: 0, y: 0, w: W, h: 330 });

  // 右上角一枚徽章,一眼看出這題怎麼結束的。
  ctx.beginPath();
  ctx.arc(1110, 90, 62, 0, Math.PI * 2);
  ctx.fillStyle = rgba(look.deep, 0.82);
  ctx.fill();
  ctx.strokeStyle = tone;
  ctx.lineWidth = 3;
  ctx.stroke();
  drawMotif(ctx, reason, 1110, 90, 34, tone);

  if (look.reveal === 'center') {
    text(ctx, headline, 600, 448, 32, tone, { align: 'center', max: 760 });
    shrinkText(ctx, person.name, 600, 514, 72, look.ink, 720, 'center');
    pills(ctx, facts, 600, 576, 'center');
    avatar(ctx, game, player, avatars, 122, 520, 62, won);
  } else {
    text(ctx, headline, 214, 452, 32, tone, { max: 700 });
    shrinkText(ctx, person.name, 214, 522, 76, look.ink, 640);
    pills(ctx, facts, 60, 596);
    avatar(ctx, game, player, avatars, 122, 500, 62, won);
  }
  if (points) {
    const color = won ? look.accent : look.dim;
    text(ctx, points, 1140, 500, 104, color, { align: 'right', mono: true });
  }
  const centered = look.reveal === 'center';
  text(ctx, footer, centered ? 600 : 1140, centered ? 648 : 617, 26, look.ink, {
    align: centered ? 'center' : 'right',
    max: 330,
  });
  return encode(canvas);
}

// ── 排名 ────────────────────────────────────────────────────────────────

export async function resultCard(game: GuessGame, id: LookId): Promise<Buffer> {
  const ranking = game.ranking();
  const avatars = await avatarsOf(ranking);
  const { canvas, ctx, look } = begin(id);
  const best = ranking[0]?.score ?? 0;
  const winners = best > 0 ? ranking.filter((p) => p.score === best) : [];
  const { a, b } = columns(look, 400);
  const mid = a + 200;

  look.panel(ctx, { x: a, y: 40, w: 400, h: 595 });
  if (winners.length > 0) {
    drawParty(ctx, look, game.hostId, { x: a + 20, y: 130, w: 360, h: 260 });
  }
  glow(ctx, winners.length > 0 ? look.accent : look.dim, mid, 270, 190);
  const title = winners.length === 0 ? '沒有人得分' : winners.length > 1 ? '並列第一' : '冠軍';
  text(ctx, title, mid, 92, 44, look.accent, { align: 'center' });
  if (winners.length === 0) {
    drawMotif(ctx, 'empty', mid, 280, 92, look.dim);
    text(ctx, '這次的題目太難了', mid, 440, 28, look.ink, { align: 'center' });
  } else {
    const shown = winners.slice(0, 3);
    const r = shown.length === 1 ? 92 : 54;
    shown.forEach((p, i) => {
      const cx = mid + (i - (shown.length - 1) / 2) * 120;
      avatar(ctx, game, p, avatars, cx, 288, r, true);
    });
    const motif = shown.length === 1 ? 'crown' : 'tie';
    drawMotif(ctx, motif, mid, shown.length === 1 ? 164 : 186, 34, look.accent);
    const names = winners.map((p) => p.name).join('、');
    text(ctx, names, mid, 430, 40, look.ink, { align: 'center', max: 350 });
    text(ctx, `${best} 分`, mid, 500, 48, look.accent, { align: 'center' });
  }
  text(ctx, `共 ${game.players.length} 位玩家`, mid, 590, 22, look.dim, {
    align: 'center',
    light: true,
  });

  look.panel(ctx, { x: b, y: 40, w: 690, h: 595 });
  text(ctx, '最終排名', b + 30, 84, 30, look.ink);
  const single = ranking.length <= 6;
  const width = single ? 642 : 315;
  ranking.forEach((p, i) => {
    const x = b + 24 + Math.floor(i / 6) * (width + 12);
    const y = 122 + (i % 6) * 84;
    // 同分同名次。
    const place = ranking.findIndex((q) => q.score === p.score) + 1;
    row(ctx, look, { x, y, w: width, h: 72 }, place === 1 && best > 0);
    text(ctx, String(place), x + 28, y + 37, 26, look.dim, { mono: true, align: 'center' });
    avatar(ctx, game, p, avatars, x + 78, y + 36, 26);
    text(ctx, `${p.score} 分`, x + width - 18, y + 37, 26, look.accent, { align: 'right' });
    if (single) {
      text(ctx, `猜中 ${p.solved} 題`, x + width - 118, y + 38, 20, look.dim, {
        align: 'right',
        light: true,
      });
    }
    text(ctx, p.name, x + 118, y + 37, single ? 28 : 22, look.ink, { max: single ? 270 : 108 });
  });
  return encode(canvas);
}

// ── 提前收場 ─────────────────────────────────────────────────────────────

export type ClosedWhy = 'stopped' | 'expired' | 'deserted';

const CLOSED: Readonly<Record<ClosedWhy, string>> = {
  stopped: '提前結束',
  expired: '太久沒開始',
  deserted: '大家都離開了',
};

/** 沒有走到排名就收掉的場。玩到一半的話,把目前的分數留在上面。 */
export async function closedCard(game: GuessGame, why: ClosedWhy, id: LookId): Promise<Buffer> {
  const avatars = await avatarsOf(game.players);
  const { canvas, ctx, look } = begin(id);
  const { a, b } = columns(look, 460);
  const mid = a + 230;

  look.panel(ctx, { x: a, y: 40, w: 460, h: 595 });
  glow(ctx, look.dim, mid, 240, 180);
  drawMotif(ctx, why, mid, 240, 96, look.info);
  text(ctx, CLOSED[why], mid, 430, 52, look.ink, { align: 'center', max: 400 });
  text(ctx, '這場猜人名收掉了', mid, 494, 24, look.dim, { align: 'center', light: true });
  text(ctx, '用 /guess 可以再開一場', mid, 590, 22, look.accent, { align: 'center' });

  look.panel(ctx, { x: b, y: 40, w: 630, h: 595 });
  const { length } = game.players;
  text(ctx, `這場的玩家 ${length} 位`, b + 36, 88, 30, look.ink);
  // 沒開始過就沒有分數可說。
  const score = (p: Player): string => (game.round > 0 ? `${p.score} 分` : '');
  seats(ctx, look, game, avatars, b, score, length);
  if (length === 0) {
    text(ctx, '座位都空了', b + 315, 330, 32, look.dim, { align: 'center' });
  }
  return encode(canvas);
}
