// `/help` 的內容:全部指令,依用途分組。
//
// 名稱與說明直接取自註冊到 Discord 的定義,這裡只決定「歸在哪一組、排第幾」。
// 沒被歸組的指令(活動服務自己交出來的)會落在最後一組,不會漏掉。

import { ApplicationCommandOptionType } from 'discord.js';
import type {
  APIEmbed,
  RESTPostAPIApplicationCommandsJSONBody,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';

export interface HelpCatalog {
  readonly commands: readonly RESTPostAPIApplicationCommandsJSONBody[];
  /** 指令名 → Discord 給的 id。有 id 才能做成點了就用的指令連結。 */
  readonly ids: ReadonlyMap<string, string>;
  /** 有沒有開 `!` 打字指令(MUSIC_PREFIX_ENABLED)。沒開就不列那些寫法。 */
  readonly typing: boolean;
}

interface Group {
  readonly title: string;
  readonly names: readonly string[];
  readonly note?: string;
  /** 打字寫法的補充,沒開打字指令時不顯示。 */
  readonly typing?: string;
}

const GROUPS: readonly Group[] = [
  { title: '🪙 點數與獎品', names: ['daily', 'balance', 'shop', 'box', 'giveaway'] },
  {
    title: '🎮 遊戲',
    names: ['guess', 'game'],
    note: '猜人名至少 2 人。房主可以選題目分類、深度 1～5（越小越有名）、倒數或次數、PASS 次數和回合數。',
  },
  { title: '👤 個人', names: ['profile', 'leaderboard', 'pet', 'bind', 'privacy', 'help'] },
  {
    title: '🎵 音樂',
    names: [
      'play',
      'pause',
      'skip',
      'prev',
      'restart',
      'stop',
      'np',
      'queue',
      'clear',
      'shuffle',
      'loop',
      'volume',
      'card',
    ],
    typing: '`!` 開頭的是直接打字的寫法,參數接在後面:`!p 晴天`、`!vol 80`、`!vol +`、`!loop one`。',
  },
  {
    title: '📁 個人歌單',
    names: ['playlist'],
    typing: '打字也可以:`!pl list`、`!pl add 名稱`、`!pl play 名稱`(管理面板只能用 `/` 開)。',
  },
];
const OTHERS = '🏆 活動';
/** 子指令超過這個數量就只介紹第一個,其餘列名字。 */
const MAX_SUBCOMMANDS = 3;

/** 指令底下能直接用的每一條子指令;有群組的寫成「群組 子指令」。 */
function subcommandsOf(
  options: NonNullable<RESTPostAPIChatInputApplicationCommandsJSONBody['options']>,
): readonly { readonly path: string; readonly description: string }[] {
  return options.flatMap((o) => {
    if (o.type === ApplicationCommandOptionType.Subcommand) {
      return [{ path: o.name, description: o.description }];
    }
    if (o.type !== ApplicationCommandOptionType.SubcommandGroup) return [];
    return subcommandsOf(o.options ?? []).map((s) => ({ ...s, path: `${o.name} ${s.path}` }));
  });
}

export function helpEmbed(
  { commands, ids, typing }: HelpCatalog,
  aliasesOf: (name: string) => readonly string[],
): APIEmbed {
  const byName = new Map(commands.map((c) => [c.name, c]));
  const grouped = new Set(GROUPS.flatMap((g) => g.names));
  const others = commands.map((c) => c.name).filter((name) => !grouped.has(name));

  const link = (name: string, path: string): string => {
    const id = ids.get(name);
    return id === undefined ? `**/${path}**` : `</${path}:${id}>`;
  };
  const describe = (name: string): readonly string[] => {
    const command = byName.get(name);
    if (!command) return [];
    const subs = subcommandsOf('options' in command ? (command.options ?? []) : []);
    if (subs.length === 0) {
      const aliases = typing ? aliasesOf(name) : [];
      const typed = aliases.length > 0 ? ` \`${aliases.join(' ')}\`` : '';
      return [`${link(name, name)} ${'description' in command ? command.description : ''}${typed}`];
    }
    // 打字寫法是整個指令的,不等於其中某一條子指令,所以不列在這裡(歌單的寫在 typing)。
    const shown = subs.length > MAX_SUBCOMMANDS ? subs.slice(0, 1) : subs;
    const rest = subs.slice(shown.length).map((s) => `\`/${name} ${s.path}\``);
    return [
      ...shown.map((s) => `${link(name, `${name} ${s.path}`)} ${s.description}`),
      ...(rest.length > 0 ? [`其他:${rest.join(' ')}`] : []),
    ];
  };

  const sections = [...GROUPS, { title: OTHERS, names: others }].flatMap((g: Group) => {
    const lines = g.names.flatMap(describe);
    if (lines.length === 0) return [];
    const notes = [g.note, typing ? g.typing : undefined].filter((n) => n !== undefined);
    return [[`### ${g.title}`, ...lines, ...notes.map((n) => `-# ${n}`)].join('\n')];
  });
  return { title: '指令一覽', description: sections.join('\n') };
}
