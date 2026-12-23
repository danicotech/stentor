// 猜人名卡片的六款樣式。每一款決定配色、底圖、面板的材質、圖片的框、猜中時撒什麼,
// 以及版面走哪一種(左右對調、答案卡怎麼排)。畫什麼內容在 cards.ts。
//
//   sky      星空極光   moon   暗夜月光   pink  粉月流星
//   neon     霓虹       ticket 票根       chalk 黑板
//
// 天空、月亮、雲與霓虹地板沿用音樂卡片的畫法(music/card-*.ts),不另外再寫一份。
//
// 想加一款:在 LOOKS 多寫一筆就好,五個情境都會跟著多一款。

import { createCanvas, type Canvas } from '@napi-rs/canvas';

import {
  drawAurora,
  drawPaper,
  drawPhotoPaper,
  drawSkyBackground,
  drawStarfield,
  PALETTE,
  rgba,
  rotateAbout,
  roundRect,
  seededRandom,
  type Ctx,
} from '../music/card-draw.ts';
import { drawNeonFloor } from '../music/card-styles.ts';
import {
  drawCloud,
  drawCrescent,
  drawFullMoon,
  drawShootingStar,
  drawSparkle,
  drawSparkles,
  skyGradient,
} from '../music/card-themes.ts';
import type { EndReason } from './game.ts';

export const W = 1200;
export const H = 675;

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** 顏色一律 #RRGGBB,用的地方自己加透明度。 */
export interface Look {
  /** 主要文字、次要文字。 */
  readonly ink: string;
  readonly dim: string;
  /** 強調、好、壞、說明。 */
  readonly accent: string;
  readonly good: string;
  readonly bad: string;
  readonly info: string;
  /** 頭像沒有圖時的底色,也是滿版答案卡蓋在圖上的那層。 */
  readonly deep: string;
  /** 面板裡一列一列的底色。 */
  readonly row: string;
  /** 左右兩塊對調。 */
  readonly flip: boolean;
  /** 答案卡:滿版靠左、滿版置中、圖片加框放一邊。 */
  readonly reveal: 'full' | 'center' | 'frame';
  /** 遊戲名稱用手寫字。 */
  readonly brush: boolean;
  readonly backdrop: (ctx: Ctx) => void;
  readonly panel: (ctx: Ctx, box: Box) => void;
  /** 畫圖片的框;`paint` 會把圖填滿給它的範圍。 */
  readonly frame: (ctx: Ctx, box: Box, paint: (inner: Box, radius: number) => void) => void;
  readonly party: Party;
}

export const LOOK_IDS = ['sky', 'moon', 'pink', 'neon', 'ticket', 'chalk'] as const;
export type LookId = (typeof LOOK_IDS)[number];

/**
 * 這場的第幾個畫面用哪一款。同一題重畫不會變,下一題一定換一款。
 * 只看場次與題號:跟著題目的內容變的話,猜的人會多一個線索。
 */
export function lookFor(gameId: string, step: number): LookId {
  const start = Math.floor(seededRandom(gameId)() * LOOK_IDS.length);
  return LOOK_IDS[(start + step) % LOOK_IDS.length] as LookId;
}

// ── 面板與框 ─────────────────────────────────────────────────────────────

const glass =
  (fill: string, edge: string, radius: number, alpha = 0.62): Look['panel'] =>
  (ctx, { x, y, w, h }) => {
    roundRect(ctx, x, y, w, h, radius);
    ctx.fillStyle = rgba(fill, alpha);
    ctx.fill();
    ctx.strokeStyle = rgba(edge, 0.3);
    ctx.lineWidth = 1.5;
    ctx.stroke();
  };

function glowRect(ctx: Ctx, { x, y, w, h }: Box, radius: number, color: string): void {
  ctx.save();
  roundRect(ctx, x, y, w, h, radius);
  ctx.shadowColor = color;
  ctx.shadowBlur = 18;
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.restore();
}

/** 紙卡,左右各一個打孔的缺口。缺口透出底色,所以要連底色一起給。 */
function paper(ctx: Ctx, { x, y, w, h }: Box, fill: string, behind: string): void {
  drawPaper(ctx, x, y, w, h, 16, fill);
  ctx.save();
  roundRect(ctx, x, y, w, h, 16);
  ctx.clip();
  ctx.fillStyle = behind;
  for (const edge of [x, x + w]) {
    ctx.beginPath();
    ctx.arc(edge, y + h / 2, 13, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** 粉筆線:同一個框描兩次,各自抖一點。 */
function chalkRect(ctx: Ctx, { x, y, w, h }: Box): void {
  const random = seededRandom(`${x},${y},${w},${h}`);
  const jitter = (): number => (random() - 0.5) * 5;
  ctx.save();
  ctx.lineCap = 'round';
  for (const alpha of [0.7, 0.3]) {
    ctx.strokeStyle = `rgba(240,240,228,${alpha})`;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(x + jitter(), y + jitter());
    ctx.lineTo(x + w + jitter(), y + jitter());
    ctx.lineTo(x + w + jitter(), y + h + jitter());
    ctx.lineTo(x + jitter(), y + h + jitter());
    ctx.closePath();
    ctx.stroke();
  }
  ctx.restore();
}

/** 繞著中心轉一點再畫。 */
function tilted(ctx: Ctx, { x, y, w, h }: Box, angle: number, draw: () => void): void {
  ctx.save();
  rotateAbout(ctx, x + w / 2, y + h / 2, angle);
  draw();
  ctx.restore();
}

function inset({ x, y, w, h }: Box, side: number, bottom = side): Box {
  return { x: x + side, y: y + side, w: w - side * 2, h: h - side - bottom };
}

const plainFrame =
  (edge: string, radius: number): Look['frame'] =>
  (ctx, box, paint) => {
    paint(box, radius);
    roundRect(ctx, box.x, box.y, box.w, box.h, radius);
    ctx.strokeStyle = rgba(edge, 0.45);
    ctx.lineWidth = 2;
    ctx.stroke();
  };

// ── 慶祝 ────────────────────────────────────────────────────────────────

/** 猜中時撒的東西。 */
export type Party = 'confetti' | 'stars' | 'petals' | 'rays' | 'dots' | 'chalk';

function star(ctx: Ctx, r: number): void {
  ctx.beginPath();
  for (let i = 0; i < 10; i += 1) {
    const a = (i * Math.PI) / 5 - Math.PI / 2;
    const d = i % 2 === 0 ? r : r * 0.45;
    ctx.lineTo(Math.cos(a) * d, Math.sin(a) * d);
  }
  ctx.closePath();
}

const PIECES: Readonly<
  Record<Exclude<Party, 'rays'>, (ctx: Ctx, size: number, color: string) => void>
> = {
  confetti: (ctx) => ctx.fillRect(-7, -3, 14, 6),
  stars: (ctx, size, color) => drawSparkle(ctx, 0, 0, 6 + size * 9, color),
  petals: (ctx, size) => {
    ctx.beginPath();
    ctx.ellipse(0, 0, 6 + size * 5, 3 + size * 3, 0, 0, Math.PI * 2);
    ctx.fill();
  },
  dots: (ctx, size) => {
    ctx.beginPath();
    ctx.arc(0, 0, 3 + size * 5, 0, Math.PI * 2);
    ctx.fill();
  },
  chalk: (ctx, size) => {
    star(ctx, 8 + size * 10);
    ctx.lineWidth = 2;
    ctx.stroke();
  },
};

export function drawParty(ctx: Ctx, look: Look, seed: string, { x, y, w, h }: Box): void {
  const random = seededRandom(seed);
  const colors = [look.accent, look.good, look.info, look.ink];
  if (look.party === 'rays') {
    // 三朵霓虹煙火。
    for (let n = 0; n < 3; n += 1) {
      const color = colors[n] as string;
      ctx.save();
      ctx.translate(x + w * (0.18 + n * 0.32), y + h * (0.25 + random() * 0.4));
      ctx.strokeStyle = color;
      ctx.shadowColor = color;
      ctx.shadowBlur = 14;
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      const r = 46 + random() * 34;
      for (let i = 0; i < 14; i += 1) {
        ctx.rotate(Math.PI / 7);
        ctx.beginPath();
        ctx.moveTo(r * 0.45, 0);
        ctx.lineTo(r * (i % 2 === 0 ? 1 : 0.75), 0);
        ctx.stroke();
      }
      ctx.restore();
    }
    return;
  }
  const piece = PIECES[look.party];
  const count = Math.round((w * h) / 4400);
  for (let i = 0; i < count; i += 1) {
    ctx.save();
    ctx.translate(x + random() * w, y + random() * h);
    ctx.rotate(random() * 6);
    const color = colors[i % 4] as string;
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    piece(ctx, random(), color);
    ctx.restore();
  }
}

// ── 六款 ────────────────────────────────────────────────────────────────

export const LOOKS: Readonly<Record<LookId, Look>> = {
  sky: {
    ink: PALETTE.white,
    dim: PALETTE.sky300,
    accent: PALETTE.amber,
    good: PALETTE.mint,
    bad: PALETTE.rose,
    info: PALETTE.aqua,
    deep: PALETTE.sky900,
    row: rgba(PALETTE.sky500, 0.28),
    flip: false,
    reveal: 'full',
    brush: false,
    backdrop: (ctx) => {
      drawSkyBackground(ctx, W, H);
      drawAurora(ctx, W, H);
      drawStarfield(ctx, W, H, 'guess', 260);
    },
    panel: glass(PALETTE.sky900, PALETTE.sky300, 24),
    frame: plainFrame(PALETTE.sky300, 24),
    party: 'confetti',
  },

  moon: {
    ink: '#FFF6E6',
    dim: '#C9B6E8',
    accent: '#F2D98A',
    good: '#8FE8B8',
    bad: '#FF8A9E',
    info: '#C7B0FF',
    deep: '#160A2C',
    row: 'rgba(139,91,208,0.24)',
    flip: true,
    reveal: 'center',
    brush: false,
    backdrop: (ctx) => {
      skyGradient(
        ctx,
        [
          [0, '#120722'],
          [0.5, '#2A0F4D'],
          [1, '#1A0A33'],
        ],
        W,
        H,
      );
      drawStarfield(ctx, W, H, 'guess-moon', 320, { sparkles: 0 });
      // 月亮只從角落探出來:面板幾乎蓋滿整張,放中間會壓在字後面。
      drawCrescent(ctx, 1150, 38, 46, '#FFE9A8', '#1E0B3A', '#FFD873');
      drawSparkles(ctx, 'guess-moon', 14, '#FFF1C4', { x0: 20, y0: 14, x1: W - 20, y1: H - 40 });
      drawCloud(ctx, -60, H + 110, 640, '#2F1657', '#7A4BBF', 'guess-m1');
      drawCloud(ctx, 600, H + 120, 720, '#2A1350', '#6E42B3', 'guess-m2');
    },
    panel: glass('#160A2C', '#C9B6E8', 32, 0.66),
    frame: plainFrame('#F2D98A', 32),
    party: 'stars',
  },

  pink: {
    ink: '#FFF8F2',
    dim: '#F4D3E8',
    accent: '#FFD98A',
    good: '#A6F0C6',
    bad: '#FFB0BE',
    info: '#FFC6E6',
    deep: '#2A1246',
    row: 'rgba(255,198,230,0.16)',
    flip: false,
    reveal: 'frame',
    brush: false,
    backdrop: (ctx) => {
      skyGradient(
        ctx,
        [
          [0, '#2A1246'],
          [0.5, '#6A2F86'],
          [1, '#D784B8'],
        ],
        W,
        H,
      );
      drawStarfield(ctx, W, H, 'guess-pink', 240, { sparkles: 0, dim: 0.85 });
      drawFullMoon(ctx, 1160, 16, 62, '#FFF3CC', '#FFD9A8');
      drawShootingStar(ctx, 330, 60, 240, Math.PI * 0.14, '#FFE9B0');
      drawShootingStar(ctx, 760, 34, 180, Math.PI * 0.14, '#FFE9B0');
      drawShootingStar(ctx, 470, 500, 200, Math.PI * 0.14, '#FFE9B0');
      drawCloud(ctx, -70, H + 120, 660, '#9A4F9E', '#F6B8DF', 'guess-p1');
      drawCloud(ctx, 560, H + 130, 780, '#8E4794', '#F2ADD6', 'guess-p2');
    },
    panel: glass('#3A1758', '#FFC6E6', 32, 0.74),
    // 拍立得:白邊、下緣留白、歪一點。
    frame: (ctx, box, paint) =>
      tilted(ctx, box, -0.03, () => {
        drawPhotoPaper(ctx, box.x, box.y, box.w, box.h, '#FBF8F2');
        paint(inset(box, 16, 44), 0);
      }),
    party: 'petals',
  },

  neon: {
    ink: PALETTE.white,
    dim: '#A9B4D6',
    accent: PALETTE.pink,
    good: PALETTE.mint,
    bad: '#FF6B85',
    info: PALETTE.aqua,
    deep: '#06060F',
    row: rgba(PALETTE.aqua, 0.1),
    flip: true,
    reveal: 'frame',
    brush: false,
    backdrop: (ctx) => drawNeonFloor(ctx, W, H, 400, PALETTE.aqua, PALETTE.pink),
    panel: (ctx, box) => {
      roundRect(ctx, box.x, box.y, box.w, box.h, 8);
      ctx.fillStyle = 'rgba(8,8,22,0.86)';
      ctx.fill();
      glowRect(ctx, box, 8, PALETTE.aqua);
    },
    frame: (ctx, box, paint) => {
      paint(inset(box, 10), 4);
      glowRect(ctx, box, 8, PALETTE.pink);
    },
    party: 'rays',
  },

  ticket: {
    ink: PALETTE.plum900,
    dim: '#66557B',
    accent: '#A8480F',
    good: '#075E3F',
    bad: '#B4183C',
    info: '#4B3FB0',
    deep: '#DACFE3',
    row: 'rgba(74,58,94,0.1)',
    flip: false,
    reveal: 'frame',
    brush: false,
    backdrop: (ctx) => {
      ctx.fillStyle = PALETTE.plum900;
      ctx.fillRect(0, 0, W, H);
      const glow = ctx.createRadialGradient(W / 2, 0, 40, W / 2, 0, 760);
      glow.addColorStop(0, rgba(PALETTE.amber, 0.22));
      glow.addColorStop(1, rgba(PALETTE.amber, 0));
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, W, H);
      // 上下各一排跑馬燈燈泡,像戲院門口。
      ctx.save();
      ctx.shadowColor = PALETTE.amber;
      ctx.shadowBlur = 14;
      for (let x = 24; x < W; x += 48) {
        for (const y of [18, H - 18]) {
          ctx.beginPath();
          ctx.arc(x, y, 5, 0, Math.PI * 2);
          ctx.fillStyle = (x / 24) % 4 === 1 ? '#FFE3A3' : '#8A6424';
          ctx.fill();
        }
      }
      ctx.restore();
    },
    panel: (ctx, box) => paper(ctx, box, PALETTE.plum050, PALETTE.plum900),
    frame: (ctx, box, paint) => {
      paper(ctx, box, PALETTE.plum050, PALETTE.plum900);
      paint(inset(box, 18), 8);
    },
    party: 'dots',
  },

  chalk: {
    ink: '#F6F4E8',
    dim: '#B9CDBF',
    accent: '#FFE08A',
    good: '#A8F0B8',
    bad: '#FFA8A0',
    info: '#A8DCFF',
    deep: '#17302A',
    row: 'rgba(240,240,228,0.08)',
    flip: true,
    reveal: 'frame',
    brush: true,
    backdrop: (ctx) => {
      ctx.fillStyle = '#6B4526';
      ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = 'rgba(0,0,0,0.14)';
      ctx.lineWidth = 2;
      for (let y = 4; y < H; y += 7) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(W, y + 3);
        ctx.stroke();
      }
      roundRect(ctx, 16, 16, W - 32, H - 32, 6);
      const board = ctx.createLinearGradient(0, 0, W, H);
      board.addColorStop(0, '#24463C');
      board.addColorStop(1, '#17302A');
      ctx.fillStyle = board;
      ctx.fill();
      ctx.save();
      ctx.clip();
      // 沒擦乾淨的粉筆灰。
      const random = seededRandom('guess-chalk');
      ctx.filter = 'blur(18px)';
      ctx.lineCap = 'round';
      for (let i = 0; i < 9; i += 1) {
        const x = random() * W;
        const y = random() * H;
        ctx.strokeStyle = 'rgba(240,240,228,0.05)';
        ctx.lineWidth = 50 + random() * 50;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + 260, y - 60 + random() * 120);
        ctx.stroke();
      }
      ctx.restore();
    },
    panel: (ctx, box) => {
      ctx.fillStyle = 'rgba(12,28,23,0.42)';
      ctx.fillRect(box.x, box.y, box.w, box.h);
      chalkRect(ctx, box);
    },
    // 用兩段膠帶貼在黑板上的相片。
    frame: (ctx, box, paint) =>
      tilted(ctx, box, 0.022, () => {
        drawPhotoPaper(ctx, box.x, box.y, box.w, box.h, '#F3EFE2');
        paint(inset(box, 14), 0);
        ctx.fillStyle = 'rgba(255,224,138,0.62)';
        for (const [cx, angle] of [
          [box.x + 30, -0.6],
          [box.x + box.w - 30, 0.6],
        ] as const) {
          ctx.save();
          ctx.translate(cx, box.y + 6);
          ctx.rotate(angle);
          ctx.fillRect(-48, -14, 96, 28);
          ctx.restore();
        }
      }),
    party: 'chalk',
  },
};

// 底圖不會變,一款畫一次就好:天空與模糊佔掉大半的繪製時間。
const backdrops = new Map<LookId, Canvas>();

export function backdropOf(id: LookId): Canvas {
  let canvas = backdrops.get(id);
  if (!canvas) {
    canvas = createCanvas(W, H);
    LOOKS[id].backdrop(canvas.getContext('2d'));
    backdrops.set(id, canvas);
  }
  return canvas;
}

// ── 圖示 ────────────────────────────────────────────────────────────────

/** 為什麼結束:一題的八種,加上整場提前收掉的三種。 */
export type Motif = EndReason | 'crown' | 'tie' | 'empty' | 'stopped' | 'expired' | 'deserted';

function line(ctx: Ctx, ...points: readonly (readonly [number, number])[]): void {
  ctx.beginPath();
  for (const [x, y] of points) ctx.lineTo(x, y);
  ctx.stroke();
}

/** 都畫在 -1 到 1 的方格裡,線寬與顏色由 drawMotif 設好。 */
const MOTIFS: Readonly<Record<Motif, (ctx: Ctx) => void>> = {
  solved: (ctx) => {
    star(ctx, 1);
    ctx.fill();
  },
  time: (ctx) => {
    ctx.beginPath();
    ctx.arc(0, 0.08, 0.78, 0, Math.PI * 2);
    ctx.stroke();
    line(ctx, [0, -0.4], [0, 0.08], [0.34, 0.28]);
    line(ctx, [-0.78, -0.62], [-0.5, -0.86]);
    line(ctx, [0.78, -0.62], [0.5, -0.86]);
  },
  // 正字記號用完:四豎一斜。
  tries: (ctx) => {
    for (const x of [-0.6, -0.2, 0.2, 0.6]) line(ctx, [x, -0.7], [x, 0.7]);
    line(ctx, [-0.9, 0.45], [0.9, -0.45]);
  },
  // 睡著了。
  idle: (ctx) => {
    for (const [x, y, s] of [
      [-0.55, 0.45, 0.62],
      [0.15, -0.05, 0.48],
      [0.7, -0.5, 0.34],
    ] as const) {
      line(ctx, [x - s / 2, y - s / 2], [x + s / 2, y - s / 2], [x - s / 2, y + s / 2]);
      line(ctx, [x - s / 2, y + s / 2], [x + s / 2, y + s / 2]);
    }
  },
  // 白旗。
  forfeit: (ctx) => {
    line(ctx, [-0.6, -0.9], [-0.6, 0.95]);
    ctx.beginPath();
    ctx.moveTo(-0.6, -0.8);
    ctx.quadraticCurveTo(-0.15, -1.05, 0.2, -0.75);
    ctx.quadraticCurveTo(0.5, -0.5, 0.85, -0.7);
    ctx.lineTo(0.85, 0.1);
    ctx.quadraticCurveTo(0.5, 0.3, 0.2, 0.05);
    ctx.quadraticCurveTo(-0.15, -0.25, -0.6, 0);
    ctx.closePath();
    ctx.fill();
  },
  // 投進票箱的票。
  voted: (ctx) => {
    ctx.strokeRect(-0.85, 0.05, 1.7, 0.8);
    line(ctx, [-0.45, 0.05], [-0.45, -0.85], [0.45, -0.85], [0.45, 0.05]);
    line(ctx, [-0.22, -0.42], [-0.04, -0.22], [0.26, -0.6]);
  },
  // 走出門口。
  left: (ctx) => {
    line(ctx, [0.05, -0.85], [-0.75, -0.85], [-0.75, 0.85], [0.05, 0.85]);
    line(ctx, [-0.25, 0], [0.85, 0]);
    line(ctx, [0.5, -0.38], [0.88, 0], [0.5, 0.38]);
  },
  // 下一題。
  passed: (ctx) => {
    for (const x of [-0.75, 0]) {
      ctx.beginPath();
      ctx.moveTo(x, -0.62);
      ctx.lineTo(x + 0.72, 0);
      ctx.lineTo(x, 0.62);
      ctx.closePath();
      ctx.fill();
    }
    line(ctx, [0.85, -0.62], [0.85, 0.62]);
  },
  crown: (ctx) => {
    ctx.beginPath();
    for (const [x, y] of [
      [-0.8, 0.6],
      [-0.95, -0.4],
      [-0.42, 0.05],
      [0, -0.75],
      [0.42, 0.05],
      [0.95, -0.4],
      [0.8, 0.6],
    ] as const) {
      ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();
  },
  // 平手:等號。
  tie: (ctx) => {
    ctx.fillRect(-0.7, -0.45, 1.4, 0.3);
    ctx.fillRect(-0.7, 0.15, 1.4, 0.3);
  },
  // 空的獎盃。
  empty: (ctx) => {
    ctx.beginPath();
    ctx.moveTo(-0.55, -0.8);
    ctx.lineTo(0.55, -0.8);
    ctx.quadraticCurveTo(0.55, 0.25, 0, 0.3);
    ctx.quadraticCurveTo(-0.55, 0.25, -0.55, -0.8);
    ctx.stroke();
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(side * 0.55, -0.6);
      ctx.quadraticCurveTo(side * 1.05, -0.55, side * 0.42, -0.02);
      ctx.stroke();
    }
    line(ctx, [0, 0.3], [0, 0.8]);
    line(ctx, [-0.45, 0.82], [0.45, 0.82]);
  },
  stopped: (ctx) => {
    ctx.beginPath();
    ctx.arc(0, 0, 0.85, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillRect(-0.34, -0.34, 0.68, 0.68);
  },
  // 沙漏漏完了。
  expired: (ctx) => {
    line(ctx, [-0.6, -0.85], [0.6, -0.85]);
    line(ctx, [-0.6, 0.85], [0.6, 0.85]);
    line(ctx, [-0.48, -0.85], [-0.48, -0.5], [0.48, 0.5], [0.48, 0.85]);
    line(ctx, [0.48, -0.85], [0.48, -0.5], [-0.48, 0.5], [-0.48, 0.85]);
    ctx.beginPath();
    ctx.moveTo(-0.4, 0.8);
    ctx.lineTo(0, 0.35);
    ctx.lineTo(0.4, 0.8);
    ctx.closePath();
    ctx.fill();
  },
  // 空椅子。
  deserted: (ctx) => {
    line(ctx, [-0.5, -0.9], [-0.5, 0.9]);
    line(ctx, [-0.5, 0.15], [0.55, 0.15], [0.55, 0.9]);
    line(ctx, [-0.5, -0.8], [-0.1, -0.8], [-0.1, 0.1]);
  },
};

export function drawMotif(
  ctx: Ctx,
  motif: Motif,
  cx: number,
  cy: number,
  r: number,
  color: string,
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(r, r);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 0.17;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  MOTIFS[motif](ctx);
  ctx.restore();
}
