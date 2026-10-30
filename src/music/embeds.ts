// 音樂指令的回覆樣式。
//
// 顏色取自 theatron 視覺規範的 token(tokens.md),不是隨手挑的:
//   播放中 amber-400、加入佇列 mint-400、暫停 plum-300、錯誤 rose-400。
// 這些是 embed 左側那條色帶;真正的「正在播放」面板是 panel.ts 用 canvas 畫的卡片。

import type { APIEmbed } from 'discord.js';

import type { GuildSession } from './session.ts';
import type { LoopMode, Track } from './types.ts';

export const COLOR = {
  playing: 0xffc145,
  queued: 0x3de0a8,
  paused: 0xa292b5,
  error: 0xff4d6d,
  neutral: 0x4a3a5e,
} as const;

export function formatDuration(ms: number): string {
  if (ms <= 0) return '直播';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}

/** 標題裡的方括號會打斷 markdown 連結,換成全形。 */
function safeTitle(title: string): string {
  return title.replace(/\[/g, '［').replace(/\]/g, '］');
}

export function trackLink(track: Track): string {
  return `[${safeTitle(track.title)}](${track.url})`;
}

export function loopLabel(mode: LoopMode): string {
  return mode === 'one' ? '單曲循環' : mode === 'all' ? '全部循環' : '不循環';
}

export function queuedEmbed(
  tracks: readonly Track[],
  position: number,
  playlistTitle: string | null,
): APIEmbed {
  const first = tracks[0];
  if (!first) return infoEmbed('沒有加入任何曲目');
  const who = `<@${first.requestedBy.id}>`;

  if (tracks.length > 1) {
    const total = tracks.reduce((sum, t) => sum + t.durationMs, 0);
    return {
      color: COLOR.queued,
      title: playlistTitle ? `已加入播放清單:${playlistTitle}` : `已加入 ${tracks.length} 首`,
      description: [
        `${who} 加了 ${tracks.length} 首,總長 ${formatDuration(total)}`,
        position === 0 ? '現在就開始播。' : `從佇列第 ${position} 位開始排。`,
      ].join('\n'),
    };
  }

  return {
    color: COLOR.queued,
    description:
      position === 0
        ? `▶ ${who} 點了 ${trackLink(first)},現在開始播。`
        : `➕ ${who} 把 ${trackLink(first)} 排進佇列 **#${position}**(${formatDuration(first.durationMs)})`,
    thumbnail: { url: first.thumbnailUrl },
  };
}

/**
 * 佇列一頁幾首(2026-10-31 使用者要求一頁盡量多、一行一首)。
 * 每行帶 YouTube 超連結(2026-10-31 使用者要求),連結本身吃掉約 45 字,
 * 所以一行約 120 字、30 行落在 embed 4096 字的上限內。
 */
export const QUEUE_PAGE_SIZE = 30;

export function queuePageCount(session: GuildSession): number {
  return Math.max(1, Math.ceil(session.queue.length / QUEUE_PAGE_SIZE));
}

function shortTitle(title: string): string {
  return title.length > 48 ? `${title.slice(0, 47)}…` : title;
}

export function queueEmbed(session: GuildSession, page = 1): APIEmbed {
  const pages = queuePageCount(session);
  const current = Math.min(Math.max(1, page), pages);
  const lines: string[] = [];
  if (session.current) {
    lines.push(
      `**正在播放** ${trackLink(session.current)} · ${formatDuration(session.elapsedMs)} / ${formatDuration(session.current.durationMs)} · ${session.current.requestedBy.name}`,
    );
  }
  const start = (current - 1) * QUEUE_PAGE_SIZE;
  // 依輪流規則算出來的實際順序,不是點歌的先後
  const shown = session.playOrder().slice(start, start + QUEUE_PAGE_SIZE);
  if (shown.length === 0) {
    lines.push(session.current ? '佇列是空的,播完這首就休息。' : '什麼都沒在播。');
  } else {
    const width = String(session.queue.length).length;
    // 整頁都是同一個人點的歌時,名字寫一次就好,每行才不會因為太長而換行
    const requesters = new Set(shown.map((t) => t.requestedBy.id));
    const sameRequester = requesters.size === 1 ? (shown[0] as Track).requestedBy.name : null;
    if (sameRequester) lines.push(`-# 以下都是 ${sameRequester} 點的`);
    shown.forEach((t, i) => {
      lines.push(
        `\`${String(start + i + 1).padStart(width, ' ')}\` [${safeTitle(shortTitle(t.title))}](${t.url}) · ${formatDuration(t.durationMs)}${sameRequester ? '' : ` · ${t.requestedBy.name}`}`,
      );
    });
  }
  return {
    color: session.paused ? COLOR.paused : COLOR.playing,
    title: pages > 1 ? `佇列(第 ${current} / ${pages} 頁)` : '佇列',
    description: lines.join('\n'),
    footer: {
      text: `${session.queue.length} 首待播 · 總長 ${formatDuration(session.queueDurationMs)} · 音量 ${session.volume} · ${loopLabel(session.loop)}`,
    },
  };
}

/** bot 不在線時的清單:上次沒播完、`!p` 會接著播的那些歌。 */
export function leftoverEmbed(tracks: readonly Track[]): APIEmbed {
  const shown = tracks.slice(0, QUEUE_PAGE_SIZE);
  const width = String(tracks.length).length;
  const lines = shown.map(
    (t, i) =>
      `\`${String(i + 1).padStart(width, ' ')}\` [${safeTitle(shortTitle(t.title))}](${t.url}) · ${formatDuration(t.durationMs)} · ${t.requestedBy.name}`,
  );
  if (tracks.length > shown.length) lines.push(`…還有 ${tracks.length - shown.length} 首`);
  return {
    color: COLOR.neutral,
    title: `上次沒播完的歌(${tracks.length} 首)`,
    description: lines.join('\n'),
    footer: { text: '進語音頻道後用 !p 或 /play(不帶參數)接著播' },
  };
}

export function infoEmbed(text: string, color: number = COLOR.neutral): APIEmbed {
  return { color, description: text };
}

export function errorEmbed(text: string): APIEmbed {
  return { color: COLOR.error, description: `⚠️ ${text}` };
}
