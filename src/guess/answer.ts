// 比對答案。
//
// 玩家是用打字的,所以寬鬆比嚴格重要:大小寫、空白、間隔號、全形半形、
// 平假名片假名都不計較;「他是貝吉塔嗎?」這種整句也算猜中。

import { COMMON_NOUNS, type Person } from './pool.ts';

export function normalize(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .replace(/[^\p{L}\p{N}]/gu, '');
}

const isLatin = (text: string): boolean => /^[a-z0-9]+$/.test(text);

/** 「達斯·維達」只答維達也算。單字太短不收,不然 "Son"、「大」都會中。 */
function segments(text: string, latinMin: number): string[] {
  const parts = text.split(/[\s·・=＝]+/).map(normalize);
  if (parts.length < 2) return [];
  return parts.filter((p) => p.length >= (isLatin(p) ? latinMin : 2));
}

export function acceptedAnswers(person: Person): ReadonlySet<string> {
  const accepted = new Set<string>();
  for (const [index, text] of [person.name, ...person.aliases].entries()) {
    accepted.add(normalize(text));
    // 拆開是為了外國人名;「Nintendo Switch」只答 Nintendo 是在問廠牌。
    if (COMMON_NOUNS.has(person.group)) continue;
    for (const part of segments(text, index === 0 ? 3 : 4)) accepted.add(part);
  }
  accepted.delete('');
  return accepted;
}

/**
 * 整句話去掉「他是…嗎」之後要剛好等於答案才算,不是「句子裡有出現」就算:
 * 「他是一拳超人的角色嗎」在問作品,不是在猜埼玉的別名「一拳超人」。
 */
const LEAD = (
  '我猜 我覺得 我認為 答案 名字 人物 角色 應該 可能 難道 該不會 會不會 是不是 所以 還是 一定 肯定 大概 好像 那就 ' +
  '會 他 她 它 牠 祂 這 那 個 位 人 就 叫做 叫 是 isit ishe isshe itis its hes shes'
).split(' ');
const TAIL = '對不對 是不是 對吧 對嗎 沒錯 嗎 吗 吧 呢 啊 喔 哦 嘛 啦 了'.split(' ');

/** 物品的問法多了量詞:「是一顆蘋果嗎」「是隻牛嗎」。 */
const MEASURE = '個位隻種台把張條碗杯顆頭匹支枝雙輛本';
const NOUN_LEAD: readonly string[] = [
  // 「是人魚嗎」不是在猜魚、「會火嗎」不是在猜火。
  ...LEAD.filter((lead) => lead !== '人' && lead !== '會'),
  ...[...(MEASURE + '名道塊片朵根盒瓶罐包件座棟艘架部套盤盞棵粒份串面頂鍋籠捲壺排堆團')].map(
    (m) => `一${m}`,
  ),
  ...MEASURE,
  ...'會是 的工作是 的職業是 工作是 職業是'.split(' '),
];

/** 一層一層去掉前後的框,每一種去法都留著:「草東沒有派對嗎」不能只看去掉「對嗎」的結果。 */
function unframed(guess: string, leads: readonly string[]): ReadonlySet<string> {
  const bodies = new Set([guess]);
  for (const body of bodies) {
    for (const lead of leads) if (body.startsWith(lead)) bodies.add(body.slice(lead.length));
    for (const tail of TAIL) if (body.endsWith(tail)) bodies.add(body.slice(0, -tail.length));
  }
  bodies.delete('');
  return bodies;
}

/** 「七龍珠的孫悟空」「孫悟空（七龍珠）」:連作品一起講,公布答案時就是這樣寫的。 */
function withoutWork(person: Person, body: string): string[] {
  const works = [person.work, ...person.work.split(/[^\p{L}\p{N}]+/u)].map(normalize);
  return works
    .filter((work) => work.length >= 2)
    .flatMap((work) => [
      ...(body.startsWith(work)
        ? [body.slice(work.length).replace(/^(?:裡面的|裡的|的)/, '')]
        : []),
      ...(body.endsWith(work) ? [body.slice(0, -work.length)] : []),
    ]);
}

/**
 * 題庫裡有些名字或別名就是日常用詞(咒術迴戰的「真人」、武藤遊戲的「遊戲」)。
 * 「他是真人嗎?」是很常見的提問,所以這些詞只有單獨打出來、沒有問號才算猜中。
 */
const EVERYDAY: ReadonlySet<string> = new Set(
  (
    '真人 遊戲 公主 船長 外星人 眼鏡 天使 醫生 殭屍 英國 中國 中国 人偶 人形 亡靈 元首 先知 勇者 ' +
    '博士 園丁 團長 团长 大哥 大姐 大將 大公 女帝 學妹 學姐 学姐 小丑 幽靈 幽灵 廠長 巫女 座長 怪力 惡靈 ' +
    '戰神 軍神 军神 教主 教父 會長 会长 兵長 松鼠 地鼠 死神 殺神 毒蛇 法官 災害 火箭 火狐 火雞 熊貓 熱狗 牡丹 狂犬 ' +
    '狩人 狸猫 猴怪 獵人 番長 皇女 盲女 貓女 石頭 社長 章魚 老虎 老鼠 老爹 肥皂 蠻牛 西瓜 詩仙 詩聖 賭神 赤子 ' +
    '車神 頑童 飛魚 餃子 鯊魚 鷹眼 黑白 黑兔 黑猫 龍套 兔子 喪女 流浪 孤獨 傲慢 慈悲 永遠 無名 ' +
    '空軍 暗影 幻象 歌姬 黃昏 時計 巨神兵 調酒師 士官長 委員長 小天使 大小姐 睡美人 滅火器 女天狗 女神官 ' +
    'BOSS 史萊姆 少女 少年 人類 機器人 武士 忍者 王子 國王 皇帝 女王 魔王 惡魔 妖怪 吸血鬼 海賊 老師 學生 警察 偵探'
  )
    .split(' ')
    .map(normalize),
);

export function isCorrect(person: Person, text: string): boolean {
  const guess = normalize(text);
  if (guess === '') return false;
  const accepted = acceptedAnswers(person);
  const noun = COMMON_NOUNS.has(person.group);
  if (accepted.has(guess)) return noun || !(EVERYDAY.has(guess) && /[?？]\s*$/.test(text));
  const name = normalize(person.name);
  for (const body of unframed(guess, noun ? NOUN_LEAD : LEAD)) {
    if (withoutWork(person, body).some((rest) => accepted.has(rest))) return true;
    if (!accepted.has(body)) continue;
    if (noun) return true;
    if (EVERYDAY.has(body)) continue;
    // 英文藝名常常很短(IU、BTS),是本名就收;別名太短容易和一般的字撞在一起。
    if (body.length >= (isLatin(body) && body !== name ? 4 : 2)) return true;
  }
  return false;
}
