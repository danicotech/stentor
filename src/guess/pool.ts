// 猜人名的題庫:讀 CSV、分類、抽題。
//
// 唯一權威名單是 notes/猜人名題庫/題庫.csv(容器裡唯讀掛進來,位置由 GUESS_POOL_PATH 給)。
// 這裡不複製一份:增刪人物只改那個檔,下一場遊戲就會讀到新的。

import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export type GroupId =
  | 'creator'
  | 'vtuber'
  | 'star'
  | 'history'
  | 'fiction'
  | 'anime'
  | 'game'
  | 'pokemon'
  | 'pal'
  | 'minecraft'
  | 'furniture'
  | 'object'
  | 'gaming'
  | 'food'
  | 'animal'
  | 'job';

export const GROUP_IDS: readonly GroupId[] = [
  'creator',
  'star',
  'history',
  'vtuber',
  'fiction',
  'anime',
  'game',
  'pokemon',
  'pal',
  'minecraft',
  'furniture',
  'object',
  'gaming',
  'food',
  'animal',
  'job',
];

export const GROUP_LABEL: Readonly<Record<GroupId, string>> = {
  creator: 'YouTuber・實況主',
  vtuber: 'VTuber',
  star: '歌手藝人運動員',
  history: '古今名人',
  fiction: '小說神話影視',
  anime: '動漫人物',
  game: '遊戲角色',
  pokemon: '寶可夢',
  pal: '帕魯',
  minecraft: '當個創世神',
  furniture: '家具家電',
  object: '生活用品',
  gaming: '電玩器材',
  food: '食物',
  animal: '動物',
  job: '工作',
};

/**
 * 混合包裡各類出現的比例,加起來是 100。
 * 平均抽的話,日常物品、食物、動物、工作合起來會佔一半,不像在猜人名。
 */
export const GROUP_SHARE: Readonly<Record<GroupId, number>> = {
  anime: 18,
  game: 14,
  star: 11,
  fiction: 11,
  history: 10,
  creator: 7,
  pokemon: 6,
  food: 4,
  animal: 4,
  vtuber: 3,
  job: 3,
  minecraft: 3,
  pal: 2,
  object: 2,
  furniture: 1,
  gaming: 1,
};

/** 答案是普通名詞的分類:「是警察嗎？」「是豬嗎？」就是在猜答案,不是在問特徵。 */
export const COMMON_NOUNS: ReadonlySet<GroupId> = new Set([
  'minecraft',
  'furniture',
  'object',
  'gaming',
  'food',
  'animal',
  'job',
]);

/** 混合包。custom 的內容由房主勾選,其餘固定。 */
export type PackId =
  | 'all'
  | 'real'
  | 'fictional'
  | 'pokemon'
  | 'pal'
  | 'minecraft'
  | 'object'
  | 'food'
  | 'animal'
  | 'job'
  | 'custom';

export const PACKS: Readonly<
  Record<PackId, { readonly label: string; readonly groups: readonly GroupId[] }>
> = {
  all: { label: '大混合', groups: GROUP_IDS },
  real: { label: '真人', groups: ['creator', 'star', 'history'] },
  fictional: {
    label: '非人類',
    groups: [
      'vtuber',
      'fiction',
      'anime',
      'game',
      'pokemon',
      'pal',
      'minecraft',
      'furniture',
      'object',
      'gaming',
      'food',
      'animal',
    ],
  },
  pokemon: { label: '寶可夢', groups: ['pokemon'] },
  pal: { label: '帕魯', groups: ['pal'] },
  minecraft: { label: '當個創世神', groups: ['minecraft'] },
  object: { label: '物品', groups: ['furniture', 'object', 'gaming'] },
  food: { label: '食物', groups: ['food'] },
  animal: { label: '動物', groups: ['animal'] },
  job: { label: '工作', groups: ['job'] },
  custom: { label: '自訂', groups: GROUP_IDS },
};

export function isPackId(value: string): value is PackId {
  return Object.hasOwn(PACKS, value);
}

export function isGroupId(value: string): value is GroupId {
  return Object.hasOwn(GROUP_LABEL, value);
}

/**
 * 要多熟才認得:1 是沒在接觸的人也認得,5 是要翻圖鑑才知道。
 * 每一級的界線寫在題庫的 README,程式只負責比大小。
 */
export const DEPTHS = [1, 2, 3, 4, 5] as const;
export type Depth = (typeof DEPTHS)[number];

export interface Person {
  /** 顯示用的名字:題庫裡用來區分同名者的括號已經拿掉(作品會另外顯示)。 */
  readonly name: string;
  readonly aliases: readonly string[];
  readonly work: string;
  /** http(s) 網址;題庫資料夾裡的圖由 PoolFile 換成 file: 網址。 */
  readonly imageUrl: string;
  readonly group: GroupId;
  readonly depth: Depth;
}

/** 「貝吉塔（七龍珠）」。同名的人很多,公布時一定要帶作品。 */
export function personLabel(person: Person): string {
  return `${person.name}（${person.work || GROUP_LABEL[person.group]}）`;
}

/** 最小的 CSV 解析:雙引號包欄位、內部引號重複一次。題庫只用到這些。 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] as string;
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (source[i + 1] === '"') {
        field += '"';
        i += 1;
      } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') field += ch;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const CATEGORY_GROUP: Readonly<Record<string, GroupId>> = {
  網紅明星: 'creator',
  歌手藝人運動員: 'star',
  歷史人物: 'history',
  小說神話影視: 'fiction',
  動漫人物: 'anime',
  遊戲角色: 'game',
  寶可夢: 'pokemon',
  帕魯: 'pal',
  當個創世神: 'minecraft',
  家具家電: 'furniture',
  生活用品: 'object',
  電玩器材: 'gaming',
  食物: 'food',
  動物: 'animal',
  工作: 'job',
};

export function toPeople(text: string): Person[] {
  const [header, ...rows] = parseCsv(text);
  if (!header) return [];
  const column = (name: string): number => {
    const index = header.indexOf(name);
    if (index < 0) throw new Error(`題庫缺少欄位「${name}」`);
    return index;
  };
  const category = column('類別');
  const name = column('名字');
  const alias = column('別名');
  const work = column('作品或類型');
  const image = column('圖片網址');
  const depth = column('深度');

  const people: Person[] = [];
  for (const row of rows) {
    const base = CATEGORY_GROUP[row[category] ?? ''];
    const display = (row[name] ?? '').replace(/\s*[(（].*[)）]\s*$/, '').trim();
    if (!base || display === '') continue;
    const label = row[work] ?? '';
    people.push({
      name: display,
      aliases: (row[alias] ?? '')
        .split('、')
        .map((a) => a.trim())
        .filter((a) => a !== '' && a !== display),
      work: label,
      imageUrl: row[image] ?? '',
      // 題庫把 VTuber 收在「網紅明星」;遊戲要分得開真人與虛擬角色。
      group: base === 'creator' && label.includes('VTuber') ? 'vtuber' : base,
      // 忘了標的當作最冷門:寧可少出現,也不要混進「大家都認得」。
      depth: DEPTHS.find((d) => String(d) === row[depth]) ?? 5,
    });
  }
  return people;
}

export function defaultPoolPath(): string {
  return (
    process.env['GUESS_POOL_PATH'] ||
    fileURLToPath(new URL('../../../notes/猜人名題庫/題庫.csv', import.meta.url))
  );
}

/** 檔案沒變就用上次讀的;改了題庫不必重啟。 */
export class PoolFile {
  readonly #path: string;
  #stamp = -1;
  #people: readonly Person[] = [];

  constructor(path = defaultPoolPath()) {
    this.#path = path;
  }

  load(): readonly Person[] {
    const stamp = statSync(this.#path).mtimeMs;
    if (stamp !== this.#stamp) {
      const folder = dirname(this.#path);
      this.#people = toPeople(readFileSync(this.#path, 'utf8')).map((person) =>
        person.imageUrl === '' || /^[a-z][a-z0-9+.-]+:/i.test(person.imageUrl)
          ? person
          : { ...person, imageUrl: pathToFileURL(resolve(folder, person.imageUrl)).href },
      );
      this.#stamp = stamp;
    }
    return this.#people;
  }
}

export type Random = () => number;

/** 題數到這裡才會用足該分類的比例。 */
const FULL_WEIGHT = 40;

/**
 * 一場遊戲的牌堆。
 *
 * 先抽分類、再抽人:動漫與遊戲佔了題庫七成,直接對全部人物隨機的話,
 * 大混合幾乎抽不到其他類。沒給 shares 就各類平均。同一場不重複,全部抽完才重新洗。
 *
 * 題目太少的分類(調淺時可能只剩一兩題)按題數降低機率,不然每一場都會抽到同一題。
 */
export class Deck {
  readonly #groups: ReadonlyMap<GroupId, readonly Person[]>;
  readonly #random: Random;
  readonly #shares: Readonly<Record<GroupId, number>> | null;
  #left = new Map<GroupId, Person[]>();

  constructor(
    people: readonly Person[],
    groups: readonly GroupId[],
    shares: Readonly<Record<GroupId, number>> | null = null,
    random: Random = Math.random,
  ) {
    this.#groups = new Map(
      [...new Set(groups)]
        .map((g) => [g, people.filter((p) => p.group === g)] as const)
        .filter(([, list]) => list.length > 0),
    );
    this.#shares = shares;
    this.#random = random;
  }

  draw(): Person | null {
    if (this.#groups.size === 0) return null;
    if (this.#left.size === 0) {
      this.#left = new Map([...this.#groups].map(([g, list]) => [g, [...list]]));
    }
    const group = this.#pickGroup();
    const list = this.#left.get(group) as Person[];
    const [person] = list.splice(Math.floor(this.#random() * list.length), 1);
    if (list.length === 0) this.#left.delete(group);
    return person ?? null;
  }

  #pickGroup(): GroupId {
    const weights = [...this.#left.keys()].map((g) => {
      const size = Math.min(this.#groups.get(g)?.length ?? 0, FULL_WEIGHT);
      return [g, size * (this.#shares?.[g] ?? 1)] as const;
    });
    let at = this.#random() * weights.reduce((sum, [, w]) => sum + w, 0);
    for (const [group, weight] of weights) {
      at -= weight;
      if (at < 0) return group;
    }
    return (weights.at(-1) as (typeof weights)[number])[0];
  }
}
