// 比對答案。
//
// 玩家是用打字的,所以寬鬆比嚴格重要:大小寫、空白、間隔號、全形半形、
// 平假名片假名都不計較;「他是貝吉塔嗎?」這種整句也算猜中。

import type { Person } from './pool.ts';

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
    for (const part of segments(text, index === 0 ? 3 : 4)) accepted.add(part);
  }
  accepted.delete('');
  return accepted;
}

/** 整句裡最多允許比答案多幾個字;不設上限的話,一次貼一長串名字就能過關。 */
const SENTENCE_SLACK = 6;

export function isCorrect(person: Person, text: string): boolean {
  const guess = normalize(text);
  if (guess === '') return false;
  const accepted = acceptedAnswers(person);
  if (accepted.has(guess)) return true;
  for (const answer of [person.name, ...person.aliases].map(normalize)) {
    if (answer.length < (isLatin(answer) ? 4 : 2)) continue;
    if (guess.length <= answer.length + SENTENCE_SLACK && guess.includes(answer)) return true;
  }
  return false;
}
