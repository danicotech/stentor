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

import { LIMITS } from '../render/limits.ts';
import { QUEUE_PAGE_SIZE, queuePageCount } from './embeds.ts';
import type { GuildSession } from './session.ts';
import { VOLUME_DEFAULT, VOLUME_MAX, VOLUME_MIN, VOLUME_STEP } from './types.ts';

export const COMPONENT_PREFIX = 'music:';

export type ButtonAction =
  | 'prev'
  | 'pause'
  | 'skip'
  | 'stop'
  | 'restart'
  | 'voldown'
  | 'volup'
  | 'shuffle'
  | 'loop'
  | 'queue'
  | 'clear'
  | 'save'
  | 'mylist';

const BUTTON_ACTIONS: ReadonlySet<string> = new Set<ButtonAction>([
  'prev',
  'pause',
  'skip',
  'stop',
  'restart',
  'voldown',
  'volup',
  'shuffle',
  'loop',
  'queue',
  'clear',
  'save',
  'mylist',
]);

export interface PlaylistComponent {
  readonly kind: 'playlist';
  readonly action: string;
  /** 動作後面的參數(例如要存的影片 id);沒有就是空字串。 */
  readonly arg: string;
}

export interface QueueComponent {
  readonly kind: 'queue';
  readonly action: 'prev' | 'next' | 'page' | 'clear' | 'save';
  /** prev / next / save 帶著目前頁數;其他為 0。 */
  readonly page: number;
}

export type ParsedComponent =
  | { readonly kind: 'button'; readonly action: ButtonAction }
  | QueueComponent
  | { readonly kind: 'volume' }
  | PlaylistComponent;

export function buttonId(action: ButtonAction): string {
  return `${COMPONENT_PREFIX}btn:${action}`;
}

export const VOLUME_SELECT_ID = `${COMPONENT_PREFIX}vol`;
/** 佇列檢視的元件都以這個開頭:`music:q:prev:3`、`music:q:page`、`music:q:clear`。 */
export const QUEUE_PREFIX = `${COMPONENT_PREFIX}q:`;

export function parseComponentId(customId: string): ParsedComponent | null {
  if (customId === VOLUME_SELECT_ID) return { kind: 'volume' };
  const q = /^music:q:(prev|next|page|clear|save)(?::(\d+))?$/.exec(customId);
  if (q) {
    return {
      kind: 'queue',
      action: q[1] as QueueComponent['action'],
      page: Number.parseInt(q[2] ?? '0', 10) || 0,
    };
  }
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
      button('restart', '🔄', '重新播放', ButtonStyle.Secondary, !playing),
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
      button('queue', '📋', '歌曲清單', ButtonStyle.Secondary),
      button('clear', '🧹', '清空歌單', ButtonStyle.Secondary, session.queue.length === 0),
      button('save', '❤️', '存歌單', ButtonStyle.Secondary, !playing),
      // 歌單(收藏)與佇列(現在排著的)是兩回事:這顆是歌單的入口,選一個排進佇列
      button('mylist', '📂', '我的歌單', ButtonStyle.Secondary),
    ]),
  ];
}

/** 音量下拉:0–200 每 10 一格(2026-10-31 使用者要求用下拉取代 +/− 按鈕)。 */
export function volumeSelect(session: GuildSession): APIStringSelectComponent {
  // Discord 一個下拉最多 25 個選項:0–100 每 5%(21 格)+ 125 / 150 / 175 / 200。
  // 超過 100 是刻意放大,粗一點的格就夠。
  const levels: number[] = [];
  for (let v = VOLUME_MIN; v <= 100; v += VOLUME_STEP) levels.push(v);
  for (let v = 125; v <= VOLUME_MAX; v += 25) levels.push(v);
  if (!levels.includes(session.volume)) {
    // 用指令設了不在格子上的值(例如 !vol 63):把它插進去,選單才不會顯示錯的預設
    levels.push(session.volume);
    levels.sort((a, b) => a - b);
  }
  const options = [];
  for (const v of levels.slice(0, LIMITS.selectOptions)) {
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

/**
 * 佇列檢視的元件(2026-10-31 使用者規格):
 *   第一排  ◀ 上一頁 | 下一頁 ▶ | 🧹 清除佇列 | ❤️ 存進歌單(勾這一頁的歌,grill Q8)
 *   第二排  頁數下拉(Discord 的下拉必須獨佔一排,所以放不進第一排中間)
 * 只有一頁時不放第二排;佇列空時只剩清除(disabled)。
 */
export function queueComponents(session: GuildSession, page: number): Row[] {
  const pages = queuePageCount(session);
  const current = Math.min(Math.max(1, page), pages);
  const rows: Row[] = [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          custom_id: `${QUEUE_PREFIX}prev:${current}`,
          emoji: { name: '◀' },
          label: '上一頁',
          disabled: current <= 1,
        },
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          custom_id: `${QUEUE_PREFIX}next:${current}`,
          emoji: { name: '▶' },
          label: '下一頁',
          disabled: current >= pages,
        },
        {
          type: ComponentType.Button,
          style: ButtonStyle.Danger,
          custom_id: `${QUEUE_PREFIX}clear`,
          emoji: { name: '🧹' },
          label: '清除佇列',
          disabled: session.queue.length === 0,
        },
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          custom_id: `${QUEUE_PREFIX}save:${current}`,
          emoji: { name: '❤️' },
          label: '存進歌單',
          disabled: session.queue.length === 0,
        },
      ],
    },
  ];
  if (pages > 1) {
    // 下拉最多 25 個選項:頁數多時以目前頁為中心取一段
    const half = Math.floor(LIMITS.selectOptions / 2);
    let from = Math.max(1, current - half);
    const to = Math.min(pages, from + LIMITS.selectOptions - 1);
    from = Math.max(1, to - LIMITS.selectOptions + 1);
    const options = [];
    for (let n = from; n <= to; n += 1) {
      const first = (n - 1) * QUEUE_PAGE_SIZE + 1;
      const last = Math.min(session.queue.length, n * QUEUE_PAGE_SIZE);
      options.push({
        value: String(n),
        label: `第 ${n} 頁`,
        description: `第 ${first}–${last} 首`,
        default: n === current,
      });
    }
    rows.push({
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.StringSelect,
          custom_id: `${QUEUE_PREFIX}page`,
          placeholder: `第 ${current} / ${pages} 頁`,
          min_values: 1,
          max_values: 1,
          options,
        },
      ],
    });
  }
  return rows;
}
