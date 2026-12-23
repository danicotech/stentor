// 猜人名的按鈕、選單與輸入框。
//
// custom_id 一律是 `guess:<動作>:<場次>:<題號>[:<第幾問>]`。場次與題號讓舊訊息上的按鈕
// 失效得很明確:Bot 重啟、換題之後按到舊按鈕,只會得到「已經結束」,不會誤觸新題。

import {
  ButtonStyle,
  ComponentType,
  TextInputStyle,
  type APIActionRowComponent,
  type APIButtonComponentWithCustomId,
  type APIComponentInMessageActionRow,
  type APIModalInteractionResponseCallbackData,
  type APIStringSelectComponent,
  type APITextDisplayComponent,
} from 'discord.js';

import {
  groupsOf,
  limitLabel,
  MIN_PLAYERS,
  PASS_CHOICES,
  questionsFor,
  ROUND_CHOICES,
  TIME_CHOICES,
  TRY_CHOICES,
  type GuessGame,
  categoryLabel,
  type Limit,
  type Settings,
  type Turn,
} from './game.ts';
import {
  DEPTHS,
  GROUP_IDS,
  GROUP_LABEL,
  isGroupId,
  isPackId,
  PACKS,
  type Depth,
  type PackId,
  type Person,
} from './pool.ts';

export const GUESS_PREFIX = 'guess:';
export const ANSWER_FIELD = 'text';

export const ACTIONS = [
  'join',
  'leave',
  'start',
  'settings',
  'pack',
  'groups',
  'depth',
  'limit',
  'passes',
  'rounds',
  'input',
  'show',
  'kinds',
  'pass',
  'forfeit',
  'forfeit-yes',
  'yes',
  'no',
  'leave-yes',
  'skip',
  'next',
  'again',
  'end',
] as const;
export type Action = (typeof ACTIONS)[number];

export interface ParsedId {
  readonly action: Action;
  readonly game: string;
  readonly seq: number;
  /** 「是 / 不是」回答的是第幾問。 */
  readonly entry?: number;
}

export function customId(action: Action, game: string, seq = 0, entry?: number): string {
  return `${GUESS_PREFIX}${action}:${game}:${seq}${entry === undefined ? '' : `:${entry}`}`;
}

export function parseId(id: string): ParsedId | null {
  const [prefix, action, game, seq, entry] = id.split(':');
  if (`${prefix}:` !== GUESS_PREFIX || !game) return null;
  const known = ACTIONS.find((a) => a === action);
  if (!known) return null;
  const parsed = { action: known, game, seq: Number(seq ?? 0) };
  return entry === undefined ? parsed : { ...parsed, entry: Number(entry) };
}

export type Row = APIActionRowComponent<APIComponentInMessageActionRow>;

function button(
  id: string,
  label: string,
  style: APIButtonComponentWithCustomId['style'] = ButtonStyle.Secondary,
  disabled = false,
): APIButtonComponentWithCustomId {
  return { type: ComponentType.Button, custom_id: id, label, style, disabled };
}

const row = (...components: APIComponentInMessageActionRow[]): Row => ({
  type: ComponentType.ActionRow,
  components,
});

export function lobbyRows(id: string, game: GuessGame): Row[] {
  return [
    row(
      button(customId('join', id), '加入', ButtonStyle.Success),
      button(customId('start', id), '開始', ButtonStyle.Primary, game.players.length < MIN_PLAYERS),
      button(customId('settings', id), '遊戲設定'),
      button(customId('leave', id), '離開'),
    ),
  ];
}

export function turnRows(id: string, game: GuessGame, turn: Turn): Row[] {
  const { seq } = turn;
  const passes = game.player(turn.playerId)?.passesLeft ?? 0;
  const asked = turn.entries.at(-1)?.number;
  return [
    row(
      button(customId('input', id, seq), '輸入', ButtonStyle.Primary),
      button(
        customId('pass', id, seq),
        `PASS 換一題（剩 ${passes}）`,
        ButtonStyle.Secondary,
        passes === 0,
      ),
      button(customId('forfeit', id, seq), '棄權', ButtonStyle.Danger),
      button(customId('kinds', id, seq), '看類型'),
    ),
    row(
      button(customId('yes', id, seq, asked), '是', ButtonStyle.Success, !asked),
      button(customId('no', id, seq, asked), '不是', ButtonStyle.Danger, !asked),
      button(customId('show', id, seq), '看答案'),
      button(customId('skip', id, seq), `投票跳過（${turn.skips.size}/${game.skipsNeeded}）`),
      button(customId('leave', id, seq), '退出遊戲'),
    ),
  ];
}

export function revealRows(id: string, last: boolean): Row[] {
  return [
    row(
      button(customId('next', id), last ? '看排名' : '下一位', ButtonStyle.Primary),
      button(customId('leave', id), '退出遊戲'),
    ),
  ];
}

export function overRows(id: string): Row[] {
  return [row(button(customId('again', id), '再玩一場', ButtonStyle.Primary))];
}

export function confirmRow(action: 'forfeit-yes' | 'leave-yes' | 'end', id: string, seq = 0): Row {
  const label = { 'forfeit-yes': '確定棄權', 'leave-yes': '確定退出', end: '結束這場' }[action];
  return row(button(customId(action, id, seq), label, ButtonStyle.Danger));
}

// ── 設定選單(只有房主看得到)──────────────────────────────────────────────

const PACK_HINT: Readonly<Record<PackId, string>> = {
  all: '所有分類都有',
  real: 'YouTuber、實況主、明星、歷史與政商名人',
  fictional: '動漫、遊戲、寶可夢、影視、VTuber、物品、食物、動物',
  pokemon: '全國圖鑑全部的寶可夢',
  pal: '《幻獸帕魯》全部的帕魯',
  minecraft: 'Minecraft 的生物、物品、方塊與地形',
  object: '家具家電、生活用品、電玩器材',
  food: '台灣小吃、原住民料理、各國美食、蔬果飲料',
  animal: '寵物、野生動物、海洋生物、昆蟲、恐龍',
  job: '各行各業的職業',
  custom: '自己勾選分類',
};

const DEPTH_HINT: Readonly<Record<Depth, string>> = {
  1: '沒在接觸的人也認得：魯夫、周杰倫、珍珠奶茶',
  2: '加上多數年輕人認得的：五條悟、噴火龍',
  3: '加上有在看、有在玩的人認得的：安室透、芙莉蓮',
  4: '加上粉絲才認得的：京極真、兔田佩克拉',
  5: '全部的題目，很冷門的也會出',
};

function select(
  id: string,
  placeholder: string,
  options: APIStringSelectComponent['options'],
  max = 1,
): Row {
  return row({
    type: ComponentType.StringSelect,
    custom_id: id,
    placeholder,
    options,
    min_values: 1,
    max_values: max,
  });
}

const limitValue = (limit: Limit): string =>
  limit.kind === 'time' ? `time-${limit.seconds}` : `tries-${limit.count}`;

const LIMITS: readonly Limit[] = [
  ...TIME_CHOICES.map((seconds) => ({ kind: 'time', seconds }) as const),
  ...TRY_CHOICES.map((count) => ({ kind: 'tries', count }) as const),
];

function settingsRows(id: string, settings: Settings): Row[] {
  const rows = [
    select(
      customId('pack', id),
      '題目',
      Object.entries(PACKS).map(([value, pack]) => ({
        label: `題目：${pack.label}`,
        value,
        description: PACK_HINT[value as PackId],
        default: value === settings.pack,
      })),
    ),
  ];
  if (settings.pack === 'custom') {
    rows.push(
      select(
        customId('groups', id),
        '要哪些分類（可複選）',
        GROUP_IDS.map((g) => ({
          label: GROUP_LABEL[g],
          value: g,
          default: settings.groups.includes(g),
        })),
        GROUP_IDS.length,
      ),
    );
  }
  rows.push(
    select(
      customId('depth', id),
      '深度',
      DEPTHS.map((n) => ({
        label: `深度：${n}`,
        value: String(n),
        description: DEPTH_HINT[n],
        default: n === settings.depth,
      })),
    ),
    select(
      customId('limit', id),
      '每題限制',
      LIMITS.map((limit) => ({
        label: `每題：${limitLabel(limit)}`,
        value: limitValue(limit),
        default: limitValue(limit) === limitValue(settings.limit),
      })),
    ),
    select(
      customId('passes', id),
      '免費 PASS',
      PASS_CHOICES.map((n) => ({
        label: n === 0 ? '免費 PASS：不能用' : `免費 PASS：每人 ${n} 次`,
        value: String(n),
        default: n === settings.passes,
      })),
    ),
    select(
      customId('rounds', id),
      '回合',
      ROUND_CHOICES.map((n) => ({
        label: `回合：每人輪 ${n} 次`,
        value: String(n),
        default: n === settings.rounds,
      })),
    ),
  );
  return rows;
}

/** 設定選單上面那句話:這樣選有幾題,哪些分類在這個深度沒有題目。 */
export function settingsNote(people: readonly Person[], settings: Settings): string {
  const questions = questionsFor(people, settings);
  if (questions.length === 0) return nothingToDraw(people, settings);
  const found = new Set(questions.map((p) => p.group));
  const absent = groupsOf(settings).filter((g) => !found.has(g));
  const count = `改了就會生效。現在會出 ${questions.length.toLocaleString('en-US')} 題。`;
  return absent.length === 0
    ? count
    : `${count}\n這個深度沒有題目的分類：${absent.map((g) => GROUP_LABEL[g]).join('、')}`;
}

/** 「看類型」:這場可能出哪些分類。只列範圍,不說這題是哪一類,所以猜的人也能看。 */
export function kindsNote(people: readonly Person[], settings: Settings): string {
  const found = new Set(questionsFor(people, settings).map((p) => p.group));
  const kinds = groupsOf(settings).filter((g) => found.has(g));
  return [
    `這場的題目是「${categoryLabel(settings)}」，深度 ${settings.depth}，會從這些類型抽：`,
    ...kinds.map((g) => `- ${GROUP_LABEL[g]}`),
  ].join('\n');
}

/** 抽不到題時跟房主說什麼。太淺的話直接說要調到幾。 */
export function nothingToDraw(people: readonly Person[], settings: Settings): string {
  const depth = DEPTHS.find((d) => questionsFor(people, { ...settings, depth: d }).length > 0);
  return depth === undefined || depth <= settings.depth
    ? '這個題目目前抽不到東西，換一個題目再開始。'
    : `這個題目在深度 ${settings.depth} 沒有題目，把深度調到 ${depth} 以上再開始。`;
}

/** 選自訂時有六個選單,一般訊息最多五列,所以用 Components V2(文字也是元件)。 */
export function settingsPanel(
  id: string,
  settings: Settings,
  people: readonly Person[],
): readonly (APITextDisplayComponent | Row)[] {
  return [
    { type: ComponentType.TextDisplay, content: settingsNote(people, settings) },
    ...settingsRows(id, settings),
  ];
}

/** 選單的值 → 新設定。值不認得就原樣退回(舊訊息、被竄改的 payload)。 */
export function applySetting(
  settings: Settings,
  action: Action,
  values: readonly string[],
): Settings {
  const [value = ''] = values;
  switch (action) {
    case 'pack':
      return isPackId(value) ? { ...settings, pack: value } : settings;
    case 'groups': {
      const groups = values.filter(isGroupId);
      return groups.length > 0 ? { ...settings, groups } : settings;
    }
    case 'depth': {
      const depth = DEPTHS.find((n) => String(n) === value);
      return depth === undefined ? settings : { ...settings, depth };
    }
    case 'limit': {
      const limit = LIMITS.find((l) => limitValue(l) === value);
      return limit ? { ...settings, limit } : settings;
    }
    case 'passes': {
      const passes = PASS_CHOICES.find((n) => String(n) === value);
      return passes === undefined ? settings : { ...settings, passes };
    }
    case 'rounds': {
      const rounds = ROUND_CHOICES.find((n) => String(n) === value);
      return rounds === undefined ? settings : { ...settings, rounds };
    }
    default:
      return settings;
  }
}

export function answerModal(id: string, seq: number): APIModalInteractionResponseCallbackData {
  return {
    custom_id: customId('input', id, seq),
    title: '猜人名',
    components: [
      {
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.TextInput,
            custom_id: ANSWER_FIELD,
            label: '發問，或直接輸入你猜的名字',
            style: TextInputStyle.Short,
            placeholder: '是活的嗎？（猜答案只打名字最準）',
            required: true,
            max_length: 60,
          },
        ],
      },
    ],
  };
}
