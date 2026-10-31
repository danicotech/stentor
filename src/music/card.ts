// 「正在播放」卡片:用 canvas 先把圖畫好,再當附件塞進 embed。
//
// 每個伺服器選一款樣板(grill Q9),樣板清單與版面在 card-styles.ts,
// 畫元素的工具在 card-draw.ts。這支檔案負責字型、圖片快取與入口。
// 這裡不認識 Discord:輸入是純資料,輸出是 WebP 的 Buffer。

import { createCanvas, GlobalFonts, loadImage, type Image } from '@napi-rs/canvas';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { Logger } from '../shared/log.ts';
import { CARD_HEIGHT, CARD_WIDTH, FONT_BRUSH, FONT_MONO, FONT_TEXT } from './card-draw.ts';
import type { CardInput } from './card-draw.ts';
import { CARD_STYLE_LABEL, CARD_STYLES, RENDERERS, type CardStyle } from './card-styles.ts';
import type { Track } from './types.ts';

export { CARD_STYLE_LABEL, CARD_STYLES, type CardStyle } from './card-styles.ts';
export { CARD_HEIGHT, CARD_WIDTH, type CardInput } from './card-draw.ts';
import { drawIdleCard } from './card-styles.ts';

/** 伺服器可以選一款固定的,或 'random':每首歌換一款(2026-10-31 使用者要求,預設)。 */
export type CardChoice = CardStyle | 'random';
export const DEFAULT_CARD_CHOICE: CardChoice = 'random';
export const CARD_CHOICES: readonly CardChoice[] = ['random', ...CARD_STYLES];

export function cardChoiceLabel(choice: CardChoice): string {
  return choice === 'random' ? '每首隨機' : CARD_STYLE_LABEL[choice];
}

export function isCardChoice(value: string): value is CardChoice {
  return value === 'random' || isCardStyle(value);
}

/**
 * 'random' 用曲目 id 決定樣板:同一首重畫(進度條更新)時不會跳來跳去,
 * 下一首才換。
 */
export function resolveCardStyle(choice: CardChoice, seed: string): CardStyle {
  if (choice !== 'random') return choice;
  let h = 2166136261;
  for (const ch of seed) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return CARD_STYLES[h % CARD_STYLES.length] as CardStyle;
}
/** 附件檔名;embed 用 attachment://<這個> 引用。 */
export const CARD_FILENAME = 'now-playing.webp';

export function isCardStyle(value: string): value is CardStyle {
  return (CARD_STYLES as readonly string[]).includes(value);
}

export function cardStyleLabel(style: CardStyle): string {
  return CARD_STYLE_LABEL[style];
}

// ── 字型 ────────────────────────────────────────────────────────────────

let fontsReady = false;

/** 註冊一次就好;失敗只警告,canvas 會退回內建字型(中文會變方塊,但不會炸)。 */
export function ensureFonts(log?: Logger): void {
  if (fontsReady) return;
  fontsReady = true;
  // 拍立得的手寫歌名用 theatron 素材裡的王漢宗中行書(完整字集)。
  // web/public/fonts/guanju-brush.ttf 是它的子集,只有「觀局雅集」四個字,不能拿來寫歌名。
  // 容器裡那個相對路徑不存在,改由 CARD_BRUSH_FONT 指向掛進來的檔案。
  const brushFromRepo = fileURLToPath(
    new URL('../../../theatron/sources/lunjian/lab/font/王漢宗中行書繁.ttf', import.meta.url),
  );
  const brush = process.env['CARD_BRUSH_FONT'] || brushFromRepo;
  const candidates: ReadonlyArray<readonly [string, string]> = [
    // Windows
    ['C:/Windows/Fonts/msjh.ttc', FONT_TEXT],
    ['C:/Windows/Fonts/msjhbd.ttc', FONT_TEXT],
    ['C:/Windows/Fonts/consola.ttf', FONT_MONO],
    ['C:/Windows/Fonts/consolab.ttf', FONT_MONO],
    // Debian 容器(fonts-noto-cjk、fonts-dejavu-core)
    ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', FONT_TEXT],
    ['/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc', FONT_TEXT],
    ['/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf', FONT_MONO],
    ['/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf', FONT_MONO],
    [brush, FONT_BRUSH],
  ];
  let loaded = 0;
  for (const [path, alias] of candidates) {
    try {
      if (existsSync(path) && GlobalFonts.registerFromPath(path, alias)) loaded += 1;
    } catch {
      // 壞掉的字型檔就跳過。
    }
  }
  if (loaded === 0) log?.warn('卡片字型一個都沒載到,中文會變方塊');
}

// ── 圖片快取 ─────────────────────────────────────────────────────────────

const imageCache = new Map<string, Image | null>();
const IMAGE_CACHE_MAX = 128;

function remember(key: string, image: Image | null): void {
  if (imageCache.size >= IMAGE_CACHE_MAX) {
    const oldest = imageCache.keys().next().value;
    if (oldest !== undefined) imageCache.delete(oldest);
  }
  imageCache.set(key, image);
}

async function fetchImage(url: string, minWidth = 0): Promise<Image | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const image = await loadImage(Buffer.from(await res.arrayBuffer()));
    // YouTube 對不存在的 maxres 會回 404 + 120×90 的佔位圖,有時甚至是 200。
    if (image.width < minWidth) return null;
    return image;
  } catch {
    return null;
  }
}

/** 封面:maxres → sd → hq。全失敗回 null,呼叫端畫佔位。 */
export async function coverFor(track: Track): Promise<Image | null> {
  const key = `cover:${track.id}`;
  const cached = imageCache.get(key);
  if (cached !== undefined) return cached;
  const base = `https://i.ytimg.com/vi/${track.id}`;
  const image =
    (await fetchImage(`${base}/maxresdefault.jpg`, 640)) ??
    (await fetchImage(`${base}/sddefault.jpg`, 400)) ??
    (await fetchImage(`${base}/hqdefault.jpg`, 200)) ??
    (await fetchImage(track.thumbnailUrl, 100));
  remember(key, image);
  return image;
}

export async function avatarFor(url: string): Promise<Image | null> {
  if (!url) return null;
  const key = `avatar:${url}`;
  const cached = imageCache.get(key);
  if (cached !== undefined) return cached;
  const image = await fetchImage(url);
  remember(key, image);
  return image;
}

// ── 入口 ────────────────────────────────────────────────────────────────

export const IDLE_FILENAME = 'idle.webp';

/**
 * 沒在播的時候放在面板上的圖:同樣 1200×420,深暗星空上一句大字。
 * 2026-10-31 使用者反映純文字的「沒有在播的歌」太不明顯;面板有圖才站得住。
 */
export async function renderIdleCard(
  seed: string,
  lastAction?: string,
  log?: Logger,
): Promise<Buffer> {
  ensureFonts(log);
  const canvas = createCanvas(CARD_WIDTH, CARD_HEIGHT);
  const ctx = canvas.getContext('2d');
  drawIdleCard(ctx, seed, lastAction);
  return canvas.encode('webp', 88);
}

/** 畫一張卡片,回 WebP。封面 / 頭像抓不到就畫佔位,不會丟例外。 */
export async function renderCard(
  style: CardStyle,
  input: CardInput,
  log?: Logger,
): Promise<Buffer> {
  ensureFonts(log);
  const [cover, avatar] = await Promise.all([
    coverFor(input.track),
    avatarFor(input.track.requestedBy.avatarUrl),
  ]);
  const canvas = createCanvas(CARD_WIDTH, CARD_HEIGHT);
  const ctx = canvas.getContext('2d');
  RENDERERS[style](ctx, input, cover, avatar);
  return canvas.encode('webp', 88);
}
