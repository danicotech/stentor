// 面板的按鈕與下拉選單,以及它們 custom_id 的編解碼。
//
// custom_id 格式:`music:btn:<動作>`、`music:jump`。第一段 `music` 不在路由表裡,
// gateway 看到就直接交給音樂模組(commands.ts 開頭有說明為什麼)。
//
// 兩排的配置是 grill Q14 定的:
//   第一排 ⏮ ⏯ ⏭ ⏹ 🔉
//   第二排 🔊 🔀 🔁 📋 ❤️
// 一排最多五顆是 Discord 的限制,所以音量加減被拆到兩排。

import { ButtonStyle, ComponentType } from 'discord.js';
import type {
  APIActionRowComponent,
  APIButtonComponentWithCustomId,
  APIComponentInMessageActionRow,
  APIStringSelectComponent,
} from 'discord.js';

import { clamp, LIMITS } from '../render/limits.ts';
import { formatDuration } from './embeds.ts';
import type { GuildSession } from './session.ts';
import { VOLUME_MAX, VOLUME_MIN } from './types.ts';

export const COMPONENT_PREFIX = 'music:';

export type ButtonAction =
  'prev' | 'pause' | 'skip' | 'stop' | 'voldown' | 'volup' | 'shuffle' | 'loop' | 'queue' | 'save';

const BUTTON_ACTIONS: ReadonlySet<string> = new Set<ButtonAction>([
  'prev',
  'pause',
  'skip',
  'stop',
  'voldown',
  'volup',
  'shuffle',
  'loop',
  'queue',
  'save',
]);

export type ParsedComponent =
  { readonly kind: 'button'; readonly action: ButtonAction } | { readonly kind: 'jump' };

export function buttonId(action: ButtonAction): string {
  return `${COMPONENT_PREFIX}btn:${action}`;
}

export const JUMP_SELECT_ID = `${COMPONENT_PREFIX}jump`;

export function parseComponentId(customId: string): ParsedComponent | null {
  if (customId === JUMP_SELECT_ID) return { kind: 'jump' };
  const match = /^music:btn:([a-z]+)$/.exec(customId);
  const action = match?.[1];
  if (action && BUTTON_ACTIONS.has(action))
    return { kind: 'button', action: action as ButtonAction };
  return null;
}

function button(
  action: ButtonAction,
  emoji: string,
  label: string,
  style: ButtonStyle.Primary | ButtonStyle.Secondary | ButtonStyle.Success | ButtonStyle.Danger,
  disabled = false,
): APIButtonComponentWithCustomId {
  return {
    type: ComponentType.Button,
    custom_id: buttonId(action),
    style,
    emoji: { name: emoji },
    label,
    disabled,
  };
}

type Row = APIActionRowComponent<APIComponentInMessageActionRow>;

export function panelComponents(session: GuildSession): Row[] {
  const playing = session.current !== null;
  const loopLabel = session.loop === 'one' ? '單曲' : session.loop === 'all' ? '全部' : '循環';
  return [
    {
      type: ComponentType.ActionRow,
      components: [
        button('prev', '⏮', '上一首', ButtonStyle.Secondary, session.history.length === 0),
        session.paused
          ? button('pause', '▶', '繼續', ButtonStyle.Success, !playing)
          : button('pause', '⏸', '暫停', ButtonStyle.Primary, !playing),
        button('skip', '⏭', '下一首', ButtonStyle.Secondary, !playing),
        button('stop', '⏹', '停止', ButtonStyle.Danger),
        button(
          'voldown',
          '🔉',
          `${session.volume}`,
          ButtonStyle.Secondary,
          session.volume <= VOLUME_MIN,
        ),
      ],
    },
    {
      type: ComponentType.ActionRow,
      components: [
        button('volup', '🔊', '音量 +', ButtonStyle.Secondary, session.volume >= VOLUME_MAX),
        button('shuffle', '🔀', '隨機', ButtonStyle.Secondary, session.queue.length < 2),
        button(
          'loop',
          '🔁',
          loopLabel,
          session.loop === 'off' ? ButtonStyle.Secondary : ButtonStyle.Success,
        ),
        button('queue', '📋', `佇列 ${session.queue.length}`, ButtonStyle.Secondary),
        // 歌單是第四階段(hestia 那一側)才有的東西,先擺著但不能按。
        button('save', '❤️', '存歌單', ButtonStyle.Secondary, true),
      ],
    },
  ];
}

/** 佇列清單底下的「跳到這一首」下拉選單。佇列空的話回空陣列。 */
export function queueComponents(session: GuildSession): Row[] {
  const shown = session.queue.slice(0, LIMITS.selectOptions);
  if (shown.length === 0) return [];
  const select: APIStringSelectComponent = {
    type: ComponentType.StringSelect,
    custom_id: JUMP_SELECT_ID,
    placeholder: '跳到佇列裡的某一首…',
    min_values: 1,
    max_values: 1,
    options: shown.map((track, i) => ({
      // value 帶著 id:選單是舊的、佇列已經變了的話,id 對不上就不跳。
      value: `${i + 1}:${track.id}`,
      label: clamp(`${i + 1}. ${track.title}`, LIMITS.selectOptionLabel),
      description: clamp(
        `${formatDuration(track.durationMs)} · ${track.requestedBy.name}`,
        LIMITS.selectOptionDescription,
      ),
    })),
  };
  return [{ type: ComponentType.ActionRow, components: [select] }];
}

/** 解析 jump 選單的值。對不上目前佇列就回 null。 */
export function parseJumpValue(session: GuildSession, value: string): number | null {
  const [pos, id] = value.split(':');
  const position = Number.parseInt(pos ?? '', 10);
  if (!Number.isInteger(position) || position < 1) return null;
  const track = session.queue[position - 1];
  if (!track || track.id !== id) return null;
  return position;
}
