// 猜人名的規則。純狀態機:不認識 Discord,也不碰計時器與圖片。
//
// 時間一律由呼叫端傳進來,所以整場遊戲可以在測試裡瞬間跑完。
//
// 流程:等人 → 作答中 →(猜中 / 時間到 / 次數用完 / 棄權)→ 公布 → 下一位 … → 結束

import { isCorrect } from './answer.ts';
import {
  Deck,
  GROUP_LABEL,
  GROUP_SHARE,
  PACKS,
  type Depth,
  type GroupId,
  type PackId,
  type Person,
} from './pool.ts';

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 12;
export const TIME_CHOICES = [60, 180, 300] as const;
export const TRY_CHOICES = [5, 10, 20] as const;
export const PASS_CHOICES = [0, 1, 2, 3, 4, 5] as const;
export const ROUND_CHOICES = [1, 2, 3, 4, 5] as const;
/** 次數模式沒有倒數,但人不見了不能讓整場卡住。 */
export const IDLE_SKIP_MS = 3 * 60 * 1000;
/** 公布答案的畫面停多久才自動換下一位。 */
export const REVEAL_MS = 9000;

export type Limit =
  | { readonly kind: 'time'; readonly seconds: number }
  | { readonly kind: 'tries'; readonly count: number };

export interface Settings {
  readonly pack: PackId;
  /** 只有 pack 是 custom 時才用;固定的混合包看 PACKS。 */
  readonly groups: readonly GroupId[];
  /** 最深出到哪一級;比它淺的都會出。 */
  readonly depth: Depth;
  readonly limit: Limit;
  /** 每個人整場可以免費換題幾次。 */
  readonly passes: number;
  /** 每人輪幾次。 */
  readonly rounds: number;
}

export const DEFAULT_SETTINGS: Settings = {
  pack: 'all',
  groups: PACKS.all.groups,
  depth: 2,
  limit: { kind: 'time', seconds: 180 },
  passes: 1,
  rounds: 2,
};

export function groupsOf(settings: Settings): readonly GroupId[] {
  return settings.pack === 'custom' ? settings.groups : PACKS[settings.pack].groups;
}

/** 這樣設定會出的題目。 */
export function questionsFor(people: readonly Person[], settings: Settings): readonly Person[] {
  const groups = new Set(groupsOf(settings));
  return people.filter((p) => groups.has(p.group) && p.depth <= settings.depth);
}

/** 這場的題目堆。自訂是房主親手勾的,每個勾選都該一樣常出現;其他包照比例。 */
export function deckFor(
  people: readonly Person[],
  settings: Settings,
  random: () => number = Math.random,
): Deck {
  const shares = settings.pack === 'custom' ? null : GROUP_SHARE;
  return new Deck(questionsFor(people, settings), groupsOf(settings), shares, random);
}

/**
 * 給猜的人看的分類:只說房主選了什麼,不說這題抽到哪一類。
 * 混合題顯示「食物」等於直接給提示;只有一類時大家本來就知道。
 */
export function categoryLabel(settings: Settings): string {
  const [only, ...rest] = groupsOf(settings);
  return settings.pack === 'custom' && only && rest.length === 0
    ? GROUP_LABEL[only]
    : PACKS[settings.pack].label;
}

export function limitLabel(limit: Limit): string {
  return limit.kind === 'time' ? `倒數 ${limit.seconds / 60} 分鐘` : `最多猜 ${limit.count} 次`;
}

export interface Profile {
  readonly id: string;
  readonly name: string;
  readonly avatarUrl: string;
}

export interface Player extends Profile {
  score: number;
  solved: number;
  passesLeft: number;
  left: boolean;
}

export type Verdict = 'pending' | 'yes' | 'no' | 'split';

export interface Entry {
  readonly number: number;
  readonly text: string;
  readonly votes: Map<string, boolean>;
}

export function verdictOf(entry: Entry): Verdict {
  let yes = 0;
  for (const vote of entry.votes.values()) if (vote) yes += 1;
  const no = entry.votes.size - yes;
  if (yes === 0 && no === 0) return 'pending';
  if (yes === no) return 'split';
  return yes > no ? 'yes' : 'no';
}

export interface Turn {
  /** 每換一題加一。按鈕帶著它,舊題的按鈕與輸入框才不會作用到新題。 */
  readonly seq: number;
  readonly playerId: string;
  readonly person: Person;
  readonly startedAt: number;
  readonly entries: Entry[];
  /** 投票要跳過這位玩家的人。PASS 換題後還算數:投的是這一輪,不是這一題。 */
  readonly skips: Set<string>;
  dueAt: number;
}

export type EndReason =
  'solved' | 'time' | 'tries' | 'idle' | 'forfeit' | 'voted' | 'left' | 'passed';

export interface Outcome {
  readonly reason: EndReason;
  readonly playerId: string;
  readonly person: Person;
  readonly points: number;
  readonly tries: number;
  readonly elapsedMs: number;
}

export type Stage = 'lobby' | 'asking' | 'reveal' | 'over';

/** 用掉越少越高分:前三分之一 3 分、中間 2 分、最後 1 分。 */
export function pointsFor(limit: Limit, tries: number, elapsedMs: number): number {
  const used = limit.kind === 'time' ? elapsedMs / (limit.seconds * 1000) : tries / limit.count;
  if (used <= 1 / 3) return 3;
  return used <= 2 / 3 ? 2 : 1;
}

export type JoinResult = 'ok' | 'already' | 'full' | 'started';
export type SubmitResult = 'correct' | 'wrong' | 'closed' | 'not-you';

export class GuessGame {
  readonly players: Player[] = [];
  settings: Settings;
  hostId: string;
  stage: Stage = 'lobby';
  turn: Turn | null = null;
  outcome: Outcome | null = null;
  round = 0;
  #seat = -1;
  #seq = 0;
  /** 連續幾輪完全沒有動靜;大家都離開時用來收場。 */
  #silent = 0;
  /** 這一輪有沒有人按過按鈕或說過話。 */
  #stirred = false;

  constructor(host: Profile, settings: Settings = DEFAULT_SETTINGS) {
    this.hostId = host.id;
    this.settings = settings;
    this.join(host);
  }

  get active(): readonly Player[] {
    return this.players.filter((p) => !p.left);
  }

  player(id: string): Player | undefined {
    return this.players.find((p) => p.id === id && !p.left);
  }

  join(profile: Profile): JoinResult {
    if (this.stage !== 'lobby') return 'started';
    if (this.player(profile.id)) return 'already';
    if (this.players.length >= MAX_PLAYERS) return 'full';
    this.players.push({ ...profile, score: 0, solved: 0, passesLeft: 0, left: false });
    return 'ok';
  }

  /** 開始第一題。人數不夠回 false。 */
  start(person: Person, now: number): boolean {
    if (this.stage !== 'lobby' || this.players.length < MIN_PLAYERS) return false;
    for (const p of this.players) p.passesLeft = this.settings.passes;
    this.round = 1;
    this.#seat = 0;
    this.#open(person, now);
    return true;
  }

  /** 下一輪輪到誰;null = 這場該結束了。 */
  upcoming(): Player | null {
    const seat = this.#nextSeat();
    return seat ? (this.players[seat.index] as Player) : null;
  }

  /** 公布畫面之後:換下一位,或結束整場。 */
  next(person: Person | null, now: number): void {
    if (this.stage !== 'reveal') return;
    const seat = this.#nextSeat();
    if (!seat || !person) {
      this.stage = 'over';
      this.turn = null;
      return;
    }
    this.round = seat.round;
    this.#seat = seat.index;
    this.#open(person, now);
  }

  submit(id: string, seq: number, text: string, now: number): SubmitResult {
    const turn = this.#current(seq);
    if (!turn || now >= turn.dueAt) return 'closed';
    if (turn.playerId !== id) return 'not-you';
    turn.entries.push({ number: turn.entries.length + 1, text, votes: new Map() });
    const { limit } = this.settings;
    if (isCorrect(turn.person, text)) {
      const points = pointsFor(limit, turn.entries.length, now - turn.startedAt);
      const player = this.player(id) as Player;
      player.score += points;
      player.solved += 1;
      this.#close('solved', now, points);
      return 'correct';
    }
    if (limit.kind === 'tries') {
      turn.dueAt = now + IDLE_SKIP_MS;
      if (turn.entries.length >= limit.count) this.#close('tries', now);
    }
    return 'wrong';
  }

  /** 玩家有動作(按鈕、聊天)。用語音問答的人不一定會按「輸入」,不能當成都離開了。 */
  stir(id: string): void {
    if (!this.player(id)) return;
    this.#stirred = true;
    this.#silent = 0;
  }

  /**
   * 對提問回答是 / 不是;可以改。回 false = 現在沒有東西可以回答。
   *
   * 按鈕會帶提問的編號:按下去的同時剛好來了新的提問,票要記在他看到的那一則。
   * 聊天沒有編號,算最新一則。
   */
  vote(id: string, yes: boolean, number?: number): boolean {
    const turn = this.turn;
    const entry =
      number === undefined ? turn?.entries.at(-1) : turn?.entries.find((e) => e.number === number);
    if (this.stage !== 'asking' || !turn || !entry || turn.playerId === id || !this.player(id)) {
      return false;
    }
    if (entry.votes.get(id) === yes) return false;
    entry.votes.set(id, yes);
    return true;
  }

  canPass(id: string, seq: number): boolean {
    const turn = this.#current(seq);
    return turn?.playerId === id && (this.player(id)?.passesLeft ?? 0) > 0;
  }

  /**
   * 換一題。回傳被跳過的人物;null = 不能用。
   *
   * 倒數模式的時間接著算,不然 PASS 等於多買一輪時間;得分也照這一輪總共用掉的時間。
   * 次數模式沒有倒數,換題後次數重新算。
   */
  pass(id: string, seq: number, person: Person, now: number): Outcome | null {
    if (!this.canPass(id, seq)) return null;
    const old = this.turn as Turn;
    const timed = this.settings.limit.kind === 'time';
    // 等新圖的時候時間可能剛好到了,計時器馬上會公布,不能再換。
    if (timed && now >= old.dueAt) return null;
    (this.player(id) as Player).passesLeft -= 1;
    this.#silent = 0;
    this.#open(person, timed ? old.startedAt : now, old.skips);
    return {
      reason: 'passed',
      playerId: id,
      person: old.person,
      points: 0,
      tries: old.entries.length,
      elapsedMs: now - old.startedAt,
    };
  }

  forfeit(id: string, seq: number, now: number): boolean {
    if (this.#current(seq)?.playerId !== id) return false;
    this.#close('forfeit', now);
    return true;
  }

  /** 要幾票才跳過:不用猜的人過半數。 */
  get skipsNeeded(): number {
    return Math.floor((this.active.length - 1) / 2) + 1;
  }

  /** 投票跳過輪到的人;再按一次收回。票數夠了這一輪就 0 分結束。 */
  voteSkip(id: string, seq: number, now: number): 'closed' | 'counted' | 'skipped' {
    const turn = this.#current(seq);
    if (!turn || turn.playerId === id || !this.player(id)) return 'closed';
    if (!turn.skips.delete(id)) turn.skips.add(id);
    return this.#skipIfEnough(now) ? 'skipped' : 'counted';
  }

  #skipIfEnough(now: number): boolean {
    if (!this.turn || this.turn.skips.size < this.skipsNeeded) return false;
    this.#close('voted', now);
    return true;
  }

  leave(id: string, now: number): boolean {
    const player = this.player(id);
    if (!player || this.stage === 'over') return false;
    if (this.stage === 'lobby') this.players.splice(this.players.indexOf(player), 1);
    else player.left = true;
    if (this.hostId === id) this.hostId = this.active[0]?.id ?? id;
    if (this.stage === 'lobby') {
      if (this.players.length === 0) this.stage = 'over';
    } else if (
      this.stage === 'asking' &&
      (this.turn?.playerId === id || this.active.length < MIN_PLAYERS)
    ) {
      this.#close('left', now);
    } else if (this.stage === 'asking') {
      // 人變少,門檻也跟著降。
      this.turn?.skips.delete(id);
      this.#skipIfEnough(now);
    }
    return true;
  }

  /** 計時器到了就叫這個;還沒到期什麼都不做。 */
  expire(now: number): boolean {
    const turn = this.turn;
    if (this.stage !== 'asking' || !turn || now < turn.dueAt) return false;
    this.#close(this.settings.limit.kind === 'time' ? 'time' : 'idle', now);
    return true;
  }

  ranking(): readonly Player[] {
    return [...this.players].sort((a, b) => b.score - a.score || b.solved - a.solved);
  }

  #current(seq: number): Turn | null {
    return this.stage === 'asking' && this.turn?.seq === seq ? this.turn : null;
  }

  #nextSeat(): { readonly index: number; readonly round: number } | null {
    if (this.active.length < MIN_PLAYERS || this.#silent >= this.active.length) return null;
    let index = this.#seat;
    let round = this.round;
    for (;;) {
      index += 1;
      if (index >= this.players.length) {
        index = 0;
        round += 1;
      }
      if (round > this.settings.rounds) return null;
      if (!this.players[index]?.left) return { index, round };
    }
  }

  #open(person: Person, startedAt: number, skips = new Set<string>()): void {
    const { limit } = this.settings;
    this.#seq += 1;
    this.#stirred = false;
    this.outcome = null;
    this.stage = 'asking';
    this.turn = {
      seq: this.#seq,
      playerId: (this.players[this.#seat] as Player).id,
      person,
      startedAt,
      entries: [],
      skips,
      dueAt: startedAt + (limit.kind === 'time' ? limit.seconds * 1000 : IDLE_SKIP_MS),
    };
  }

  #close(reason: EndReason, now: number, points = 0): void {
    const turn = this.turn as Turn;
    // 退出的人不算「沒動靜」:他已經不在人數裡,算進去會讓後面的人還沒輪到就收場。
    if (turn.entries.length > 0 || this.#stirred || reason === 'forfeit') this.#silent = 0;
    else if (reason !== 'left') this.#silent += 1;
    this.stage = 'reveal';
    this.outcome = {
      reason,
      playerId: turn.playerId,
      person: turn.person,
      points,
      tries: turn.entries.length,
      elapsedMs: now - turn.startedAt,
    };
  }
}
