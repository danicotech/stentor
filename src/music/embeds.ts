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

export function queueEmbed(session: GuildSession): APIEmbed {
  const lines: string[] = [];
  if (session.current) {
    lines.push(
      `**正在播放** ${trackLink(session.current)} · ${formatDuration(session.elapsedMs)} / ${formatDuration(session.current.durationMs)} · <@${session.current.requestedBy.id}>`,
    );
  }
  const shown = session.queue.slice(0, 10);
  if (shown.length === 0) {
    lines.push(session.current ? '\n佇列是空的,播完這首就休息。' : '什麼都沒在播。');
  } else {
    lines.push('');
    shown.forEach((t, i) => {
      lines.push(
        `\`${String(i + 1).padStart(2, ' ')}\` ${trackLink(t)} · ${formatDuration(t.durationMs)} · <@${t.requestedBy.id}>`,
      );
    });
    if (session.queue.length > shown.length) {
      lines.push(`…還有 ${session.queue.length - shown.length} 首`);
    }
  }
  return {
    color: session.paused ? COLOR.paused : COLOR.playing,
    title: '佇列',
    description: lines.join('\n'),
    footer: {
      text: `${session.queue.length} 首待播 · 總長 ${formatDuration(session.queueDurationMs)} · 音量 ${session.volume} · ${loopLabel(session.loop)}`,
    },
  };
}

export function infoEmbed(text: string, color: number = COLOR.neutral): APIEmbed {
  return { color, description: text };
}

export function errorEmbed(text: string): APIEmbed {
  return { color: COLOR.error, description: `⚠️ ${text}` };
}
