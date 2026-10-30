// 面板的按鈕與下拉選單,以及它們 custom_id 的編解碼。
//
// custom_id 格式:`music:btn:<動作>`、`music:jump`。第一段 `music` 不在路由表裡,
// gateway 看到就直接交給音樂模組(commands.ts 開頭有說明為什麼)。
//
// 按鈕的集合是 grill Q14 定的;排法在 panelComponents 的註解。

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
import { VOLUME_DEFAULT, VOLUME_MAX, VOLUME_MIN, VOLUME_STEP } from './types.ts';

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

export interface PlaylistComponent {
  readonly kind: 'playlist';
  readonly action: string;
  /** 動作後面的參數(例如要存的影片 id);沒有就是空字串。 */
  readonly arg: string;
}

export type ParsedComponent =
  | { readonly kind: 'button'; readonly action: ButtonAction }
  | { readonly kind: 'jump' }
  | { readonly kind: 'volume' }
  | PlaylistComponent;

export function buttonId(action: ButtonAction): string {
  return `${COMPONENT_PREFIX}btn:${action}`;
}

export const JUMP_SELECT_ID = `${COMPONENT_PREFIX}jump`;
export const VOLUME_SELECT_ID = `${COMPONENT_PREFIX}vol`;

export function parseComponentId(customId: string): ParsedComponent | null {
  if (customId === JUMP_SELECT_ID) return { kind: 'jump' };
  if (customId === VOLUME_SELECT_ID) return { kind: 'volume' };
  const pl = /^music:pl:([a-z]+)(?::(.*))?$/.exec(customId);
  if (pl) return { kind: 'playlist', action: pl[1] as string, arg: pl[2] ?? '' };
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
  const row = (components: APIButtonComponentWithCustomId[]): Row => ({
    type: ComponentType.ActionRow,
    components,
  });
  // 四排、每排不超過四顆(2026-10-31 使用者反映兩排各五顆太擠):
  // 播放控制 / 音量 / 播放模式 / 清單。
  return [
    row([
      button('prev', '⏮', '上一首', ButtonStyle.Secondary, session.history.length === 0),
      session.paused
        ? button('pause', '▶', '繼續', ButtonStyle.Success, !playing)
        : button('pause', '⏸', '暫停', ButtonStyle.Primary, !playing),
      button('skip', '⏭', '下一首', ButtonStyle.Secondary, !playing),
      button('stop', '⏹', '停止', ButtonStyle.Danger),
    ]),
    { type: ComponentType.ActionRow, components: [volumeSelect(session)] },
    row([
      button('shuffle', '🔀', '隨機', ButtonStyle.Secondary, session.queue.length < 2),
      button(
        'loop',
        '🔁',
        loopLabel,
        session.loop === 'off' ? ButtonStyle.Secondary : ButtonStyle.Success,
      ),
    ]),
    row([
      button('queue', '📋', `佇列 ${session.queue.length}`, ButtonStyle.Secondary),
      button('save', '❤️', '存歌單', ButtonStyle.Secondary, !playing),
    ]),
  ];
}

/** 音量下拉:0–200 每 10 一格(2026-10-31 使用者要求用下拉取代 +/− 按鈕)。 */
export function volumeSelect(session: GuildSession): APIStringSelectComponent {
  const options = [];
  for (let v = VOLUME_MIN; v <= VOLUME_MAX; v += VOLUME_STEP) {
    options.push({
      value: String(v),
      label: `${v === 0 ? '🔇' : v <= 60 ? '🔉' : '🔊'} 音量 ${v}${v === VOLUME_DEFAULT ? '(預設)' : ''}`,
      default: v === session.volume,
    });
  }
  return {
    type: ComponentType.StringSelect,
    custom_id: VOLUME_SELECT_ID,
    placeholder: `🔊 音量 ${session.volume}`,
    min_values: 1,
    max_values: 1,
    options,
  };
}

/** 解析音量選單的值。 */
export function parseVolumeValue(value: string): number | null {
  const n = Number.parseInt(value, 10);
  if (!Number.isInteger(n) || n < VOLUME_MIN || n > VOLUME_MAX) return null;
  return n;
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
