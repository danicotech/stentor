// 猜人名的規則:題庫、比對答案、輪替、計分、PASS、棄權、退出。

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { createCanvas } from '@napi-rs/canvas';
import { ComponentType } from 'discord.js';

import { isCorrect } from '../src/guess/answer.ts';
import {
  closedCard,
  isWhole,
  loadArt,
  lobbyCard,
  resultCard,
  revealCard,
  secretCard,
  turnCard,
} from '../src/guess/cards.ts';
import {
  applySetting,
  customId,
  kindsNote,
  parseId,
  nothingToDraw,
  settingsNote,
  settingsPanel,
  turnRows,
  type Row,
} from '../src/guess/components.ts';
import { voteFromText } from '../src/guess/commands.ts';
import {
  categoryLabel,
  deckFor,
  DEFAULT_SETTINGS,
  groupsOf,
  GuessGame,
  IDLE_SKIP_MS,
  MAX_PLAYERS,
  pointsFor,
  questionsFor,
  verdictOf,
  type Settings,
  type Turn,
  type EndReason,
} from '../src/guess/game.ts';
import { LOOK_IDS, lookFor, type LookId } from '../src/guess/looks.ts';
import {
  Deck,
  GROUP_IDS,
  GROUP_SHARE,
  parseCsv,
  PoolFile,
  toPeople,
  type GroupId,
  type Person,
} from '../src/guess/pool.ts';

const person = (name: string, extra: Partial<Person> = {}): Person => ({
  name,
  aliases: [],
  work: '作品',
  imageUrl: '',
  group: 'anime',
  depth: 1,
  ...extra,
});
const profile = (id: string) => ({ id, name: id, avatarUrl: '' });

function started(settings: Partial<Settings> = {}, ids = ['a', 'b', 'c']): GuessGame {
  const game = new GuessGame(profile(ids[0] as string), { ...DEFAULT_SETTINGS, ...settings });
  for (const id of ids.slice(1)) game.join(profile(id));
  assert.ok(game.start(person('貝吉塔'), 0));
  return game;
}
const turnOf = (game: GuessGame): Turn => {
  assert.ok(game.turn);
  return game.turn;
};

describe('題庫', () => {
  test('CSV:引號、逗號、換行、BOM', () => {
    assert.deepEqual(parseCsv('\ufeffa,b\r\n"x,1","他說""好""\n第二行"\r\n'), [
      ['a', 'b'],
      ['x,1', '他說"好"\n第二行'],
    ]);
  });

  test('VTuber 從網紅明星拆出來,名字後面的括號不顯示', () => {
    const people = toPeople(
      '類別,名字,別名,作品或類型,圖片網址,深度\n' +
        '網紅明星,阿滴,,台灣 YouTuber,u,2\n' +
        '網紅明星,兔田佩克拉,Pekora、佩克拉,VTuber／hololive,u,4\n' +
        '動漫人物,孫悟空(七龍珠),悟空、孫悟空,七龍珠,u,1\n' +
        '寶可夢,皮卡丘,Pikachu,寶可夢 第1代・電,u,\n' +
        '帕魯,棉悠悠,Lamball,幻獸帕魯・無,u,9\n' +
        '不認識的類別,某人,,,u,1\n',
    );
    assert.deepEqual(
      people.map((p) => [p.name, p.group, p.aliases, p.depth]),
      [
        ['阿滴', 'creator', [], 2],
        ['兔田佩克拉', 'vtuber', ['Pekora', '佩克拉'], 4],
        ['孫悟空', 'anime', ['悟空'], 1],
        // 沒標、標錯都當最冷門。
        ['皮卡丘', 'pokemon', ['Pikachu'], 5],
        ['棉悠悠', 'pal', ['Lamball'], 5],
      ],
    );
  });

  test('先抽分類再抽人:人多的分類不會蓋過人少的', () => {
    const people = [
      ...Array.from({ length: 2000 }, (_, i) => person(`動漫${i}`)),
      ...Array.from({ length: 500 }, (_, i) => person(`明星${i}`, { group: 'star' })),
    ];
    let seed = 1;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const deck = new Deck(people, ['anime', 'star'], null, random);
    const drawn = Array.from({ length: 400 }, () => deck.draw() as Person);
    const stars = drawn.filter((p) => p.group === 'star').length;
    assert.ok(stars > 160 && stars < 240, `400 題裡有 ${stars} 題明星`);
    assert.equal(new Set(drawn).size, 400, '同一場不重複');
  });

  describe('各分類出現的比例', () => {
    /** 每次都開新的一場、只看第一題,量到的才是抽籤的機率,不受抽完的分類影響。 */
    const percents = (sizes: Partial<Record<GroupId, number>>, settings: Partial<Settings>) => {
      const people = GROUP_IDS.flatMap((group) =>
        Array.from({ length: sizes[group] ?? 0 }, (_, i) => person(`${group}${i}`, { group })),
      );
      let seed = 11;
      const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      const count = new Map<GroupId, number>();
      for (let i = 0; i < 5000; i += 1) {
        const drawn = deckFor(people, { ...DEFAULT_SETTINGS, ...settings }, random).draw();
        assert.ok(drawn);
        count.set(drawn.group, (count.get(drawn.group) ?? 0) + 1);
      }
      return (group: GroupId) => (count.get(group) ?? 0) / 50;
    };
    const full = Object.fromEntries(GROUP_IDS.map((g) => [g, 40])) as Record<GroupId, number>;

    test('混合包照 GROUP_SHARE,動漫最多、遊戲第二,日常物品不會蓋過人物', () => {
      const percent = percents(full, { pack: 'all' });
      for (const group of GROUP_IDS) {
        const off = Math.abs(percent(group) - GROUP_SHARE[group]);
        assert.ok(off < Math.min(2, GROUP_SHARE[group] / 2), `${group} 出現 ${percent(group)}%`);
      }
      const order = [...GROUP_IDS].sort((a, b) => percent(b) - percent(a));
      assert.deepEqual(order.slice(0, 2), ['anime', 'game']);
      assert.equal(
        GROUP_IDS.reduce((sum, group) => sum + GROUP_SHARE[group], 0),
        100,
      );
    });

    test('混合包裡題數少的分類,比例再按題數減少', () => {
      const percent = percents({ anime: 10, star: 40 }, { pack: 'all' });
      const anime = GROUP_SHARE.anime * 10;
      const expected = (anime * 100) / (anime + GROUP_SHARE.star * 40);
      assert.ok(Math.abs(percent('anime') - expected) < 3, `動漫出現 ${percent('anime')}%`);
    });

    test('自訂的每個勾選一樣常出現', () => {
      const percent = percents(full, { pack: 'custom', groups: ['anime', 'furniture'] });
      assert.ok(Math.abs(percent('anime') - 50) < 3, `動漫出現 ${percent('anime')}%`);
    });
  });

  test('只剩一兩題的分類按題數少抽,不會每一場都抽到同一題', () => {
    const people = [
      person('唯一', { group: 'creator' }),
      ...Array.from({ length: 200 }, (_, i) => person(`食物${i}`, { group: 'food' })),
    ];
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const hits = Array.from({ length: 1000 }, () =>
      new Deck(people, ['creator', 'food'], null, random).draw(),
    ).filter((p) => p?.name === '唯一').length;
    assert.ok(hits > 5 && hits < 60, `1000 場的第一題有 ${hits} 次是同一個人`);
  });

  test('深度往下累積:選 3 會出 1、2、3', () => {
    const people = ([1, 2, 3, 4, 5] as const).map((depth) => person(`深${depth}`, { depth }));
    const names = (depth: Settings['depth']) =>
      questionsFor(people, { ...DEFAULT_SETTINGS, depth }).map((p) => p.name);
    assert.deepEqual(names(1), ['深1']);
    assert.deepEqual(names(3), ['深1', '深2', '深3']);
    assert.equal(names(5).length, 5);
    assert.equal(DEFAULT_SETTINGS.depth, 2);
  });

  test('設定那句話:題數、這個深度沒有的分類、太淺時要調到幾', () => {
    const people = [
      person('魯夫'),
      person('棉悠悠', { group: 'pal', depth: 4 }),
      person('冷門', { depth: 5 }),
    ];
    const at = (extra: Partial<Settings>): Settings => ({ ...DEFAULT_SETTINGS, ...extra });
    const custom = at({ pack: 'custom', groups: ['anime', 'pal'] });
    assert.match(settingsNote(people, custom), /會出 1 題。\n這個深度沒有題目的分類：帕魯$/);
    assert.match(settingsNote(people, { ...custom, depth: 5 }), /會出 3 題。$/);
    assert.match(settingsNote(people, at({ pack: 'pal' })), /把深度調到 4 以上/);
    assert.match(nothingToDraw(people, at({ pack: 'pal' })), /把深度調到 4 以上/);
    assert.match(nothingToDraw(people, at({ pack: 'food' })), /換一個題目/);
  });

  test('看類型:列出這場會抽到的分類,這個深度沒有題目的不列', () => {
    const people = [
      person('魯夫'),
      person('拉麵', { group: 'food', depth: 2 }),
      person('棉悠悠', { group: 'pal', depth: 4 }),
    ];
    assert.equal(
      kindsNote(people, { ...DEFAULT_SETTINGS, pack: 'all', depth: 2 }),
      '這場的題目是「大混合」，深度 2，會從這些類型抽：\n- 動漫人物\n- 食物',
    );
    assert.match(
      kindsNote(people, { ...DEFAULT_SETTINGS, pack: 'fictional', depth: 5 }),
      /「非人類」.*\n- 動漫人物\n- 帕魯\n- 食物$/,
    );
  });

  test('只抽選到的分類;抽完重新洗牌;沒有人回 null', () => {
    const deck = new Deck([person('甲'), person('乙', { group: 'star' })], ['star']);
    assert.deepEqual([deck.draw()?.name, deck.draw()?.name], ['乙', '乙']);
    assert.equal(new Deck([person('甲')], ['star']).draw(), null);
  });

  test('混合包:真人與非人類不重疊,加上工作剛好是全部', () => {
    const real = groupsOf({ ...DEFAULT_SETTINGS, pack: 'real' });
    const fictional = groupsOf({ ...DEFAULT_SETTINGS, pack: 'fictional' });
    assert.deepEqual([...real, ...fictional, 'job'].sort(), [...GROUP_IDS].sort());
  });

  test('給猜的人看的分類:混合題只說大類,只有一類時才說是哪一類', () => {
    const label = (settings: Partial<Settings>) =>
      categoryLabel({ ...DEFAULT_SETTINGS, ...settings });
    assert.equal(label({ pack: 'all' }), '大混合');
    assert.equal(label({ pack: 'fictional' }), '非人類');
    assert.equal(label({ pack: 'object' }), '物品');
    assert.equal(label({ pack: 'custom', groups: ['food', 'animal'] }), '自訂');
    assert.equal(label({ pack: 'custom', groups: ['gaming'] }), '電玩器材');
  });

  test('樣式:同一題重畫不變、下一題一定換、每一款都輪得到', () => {
    for (const id of ['a1', 'b2', 'zz9']) {
      const looks = LOOK_IDS.map((_, step) => lookFor(id, step));
      assert.deepEqual(
        looks,
        LOOK_IDS.map((_, step) => lookFor(id, step)),
      );
      assert.equal(new Set(looks).size, LOOK_IDS.length);
      assert.equal(lookFor(id, LOOK_IDS.length), looks[0]);
    }
  });

  test('每種情境至少五種樣式,彼此都不一樣', async () => {
    assert.ok(LOOK_IDS.length >= 5);
    const played = () => {
      const game = new GuessGame(profile('a'));
      game.join(profile('b'));
      assert.ok(game.start(person('x'), 0));
      return game;
    };
    const reveal = (reason: EndReason) => (look: LookId) => {
      const outcome = { reason, playerId: 'a', person: person('x'), points: 0, tries: 1 };
      return revealCard(played(), { ...outcome, elapsedMs: 5000 }, null, look);
    };
    const over = (score: number) => (look: LookId) => {
      const game = played();
      for (const p of game.players) p.score = score;
      return resultCard(game, look);
    };
    const reasons: EndReason[] = [
      ...(['solved', 'time', 'tries', 'idle'] as const),
      ...(['forfeit', 'voted', 'left', 'passed'] as const),
    ];
    const scenes: Record<string, (look: LookId) => Promise<Buffer>> = {
      lobby: (look) => lobbyCard(new GuessGame(profile('a')), look),
      turn: (look) => {
        const game = played();
        return turnCard(game, turnOf(game), 0, look);
      },
      secret: (look) => {
        const game = played();
        return secretCard(game, turnOf(game), null, look);
      },
      ...Object.fromEntries(reasons.map((reason) => [reason, reveal(reason)])),
      tie: over(2),
      nobody: over(0),
      stopped: (look) => closedCard(played(), 'stopped', look),
      expired: (look) => closedCard(new GuessGame(profile('a')), 'expired', look),
      deserted: (look) => closedCard(played(), 'deserted', look),
    };
    const all = new Set<string>();
    for (const [name, draw] of Object.entries(scenes)) {
      const cards = await Promise.all(
        LOOK_IDS.map(async (look) => (await draw(look)).toString('hex')),
      );
      assert.equal(new Set(cards).size, LOOK_IDS.length, name);
      for (const card of cards) all.add(card);
    }
    assert.equal(all.size, Object.keys(scenes).length * LOOK_IDS.length, '情境之間也不能一樣');
  });

  test('混合題的作答畫面不會因為抽到哪一類而不同', async () => {
    const draw = async (group: Person['group'], look: LookId) => {
      const game = new GuessGame(profile('a'), { ...DEFAULT_SETTINGS, pack: 'fictional' });
      game.join(profile('b'));
      assert.ok(game.start(person('x', { group }), 0));
      return turnCard(game, turnOf(game), 0, look);
    };
    for (const look of LOOK_IDS) {
      assert.ok((await draw('food', look)).equals(await draw('pokemon', look)), look);
    }
  });

  test('缺一截或中段壞掉的圖擋在解碼之前:解碼器會讓整個程式當掉', () => {
    const canvas = createCanvas(80, 70);
    canvas.getContext('2d').fillRect(5, 5, 40, 40);
    for (const type of ['image/png', 'image/jpeg', 'image/webp'] as const) {
      const whole = canvas.toBuffer(type as 'image/png');
      assert.ok(isWhole(whole), type);
      for (const keep of [0, 3, 12, 20, 60, whole.length - 3]) {
        assert.equal(isWhole(whole.subarray(0, keep)), false, `${type} 只留 ${keep}`);
      }
    }
    // EXIF 縮圖自己也有結尾記號,不能當成整張圖的結尾;結尾後面多出來的資料不算壞。
    const jpeg = canvas.toBuffer('image/jpeg');
    const exif = Buffer.concat([
      jpeg.subarray(0, 2),
      Buffer.from([0xff, 0xe1, (jpeg.length + 2) >> 8, (jpeg.length + 2) & 0xff]),
      jpeg,
      jpeg.subarray(2),
    ]);
    assert.ok(isWhole(exif));
    assert.ok(isWhole(Buffer.concat([exif, Buffer.alloc(3000)])));
    assert.equal(isWhole(exif.subarray(0, jpeg.length + 200)), false);
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    assert.ok(isWhole(gif));
    assert.ok(isWhole(Buffer.concat([gif, Buffer.alloc(100)])));
    for (let keep = 0; keep < gif.length; keep += 1) {
      assert.equal(isWhole(gif.subarray(0, keep)), false, `gif 只留 ${keep}`);
    }
    const broken = Buffer.from(canvas.toBuffer('image/png'));
    broken.writeUInt8(broken.readUInt8(50) ^ 0xff, 50);
    assert.equal(isWhole(broken), false);
  });

  test('題庫資料夾裡的圖:相對路徑以題庫檔為準,而且真的讀得到', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'guess-pool-'));
    try {
      writeFileSync(join(dir, 'a.png'), createCanvas(80, 70).toBuffer('image/png'));
      writeFileSync(
        join(dir, '題庫.csv'),
        '類別,名字,別名,作品或類型,圖片網址,深度\n' +
          '食物,臭豆腐,,台灣小吃,a.png\n食物,小籠包,,台灣小吃,沒有.png\n' +
          '寶可夢,皮卡丘,,寶可夢,https://example.com/a.png\n',
      );
      const [tofu, bao, pikachu] = new PoolFile(join(dir, '題庫.csv')).load();
      const art = await loadArt(tofu?.imageUrl ?? '');
      assert.deepEqual([art?.width, art?.height], [80, 70]);
      assert.equal(await loadArt(bao?.imageUrl ?? ''), null);
      assert.equal(pikachu?.imageUrl, 'https://example.com/a.png');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('比對答案', () => {
  const vegeta = person('貝吉塔', { aliases: ['達爾', 'Vegeta'] });
  const vader = person('達斯·維達', { aliases: ['Darth Vader'] });

  for (const [who, text, expected] of [
    [vegeta, '貝吉塔', true],
    [vegeta, ' 達 爾 ', true],
    [vegeta, 'ＶＥＧＥＴＡ', true],
    [vegeta, '他是貝吉塔嗎？', true],
    [vegeta, '貝吉', false],
    [vegeta, '他是男生嗎？', false],
    [vegeta, '？！', false],
    [vegeta, '孫悟空克林特南克斯貝吉塔弗利沙', false],
    [vader, '維達', true],
    [vader, '達斯維達', true],
    [vader, 'vader', true],
    [person('ルフィ'), 'るふぃ', true],
    [person('L'), 'L', true],
    [person('L'), 'Luffy', false],
    [person('隆'), '他是隆嗎', false],
    [vegeta, '我猜應該是貝吉塔吧', true],
    [vegeta, '他是不是貝吉塔？', true],
    [vegeta, '他是貝吉塔的朋友嗎？', false],
    [person('埼玉', { aliases: ['一拳超人'] }), '他是一拳超人的角色嗎？', false],
    [person('埼玉', { aliases: ['一拳超人'] }), '他是埼玉嗎？', true],
    [person('真人'), '他是真人嗎？', false],
    [person('真人'), '真人？', false],
    [person('真人'), '真人', true],
    [person('武藤遊戲', { aliases: ['遊戲'] }), '他是遊戲角色嗎', false],
    [person('義呆利英國', { aliases: ['英國'] }), '他是英國人嗎', false],
    [person('孫悟空', { work: '七龍珠' }), '是七龍珠的孫悟空嗎', true],
    [person('孫悟空', { work: '七龍珠' }), '孫悟空（七龍珠）', true],
    [person('孫悟空', { work: '七龍珠' }), '所以會是孫悟空？', true],
    [person('孫悟空', { work: '七龍珠' }), '是七龍珠的角色嗎', false],
    [person('皮卡丘', { work: '寶可夢 第1代・電' }), '寶可夢皮卡丘', true],
    [person('真人', { work: '咒術迴戰' }), '咒術迴戰的真人', true],
    [person('館長'), '他是館長嗎', true],
    [person('野比大雄', { aliases: ['大雄'] }), '大雄？', true],
    [person('草東沒有派對'), '他是草東沒有派對嗎', true],
    [person('IU'), '他是IU嗎', true],
    [person('迪亞波羅', { aliases: ['BOSS'] }), '他是BOSS嗎', false],
    [person('警察', { group: 'job' }), '他是警察嗎？', true],
    [person('警察', { group: 'job' }), '警察？', true],
    [person('豬', { group: 'minecraft' }), '是豬嗎', true],
    [person('西瓜', { group: 'food' }), '是一種水果嗎', false],
    [person('西瓜', { group: 'food', work: '水果' }), '是水果嗎', false],
    [person('西瓜', { group: 'food', work: '水果' }), '是一個西瓜嗎？', true],
    [person('貓', { group: 'animal' }), '是貓科嗎', false],
    [person('任天堂DS', { group: 'gaming', aliases: ['DS'] }), '是DS嗎', true],
    [person('蘋果', { group: 'food' }), '是一顆蘋果嗎', true],
    [person('蘋果', { group: 'food' }), '所以會是顆蘋果？', true],
    [person('牛', { group: 'animal' }), '是頭牛嗎', true],
    [person('筷子', { group: 'object' }), '是一雙筷子嗎', true],
    [person('警察', { group: 'job' }), '他的工作是警察嗎', true],
    [person('魚', { group: 'animal' }), '是人魚嗎', false],
    [person('火', { group: 'minecraft' }), '會火嗎', false],
    [person('Switch', { group: 'gaming', aliases: ['Nintendo Switch'] }), '是Nintendo嗎', false],
    [person('Switch', { group: 'gaming', aliases: ['Nintendo Switch'] }), 'nintendoswitch', true],
  ] as const) {
    test(`${who.name} ← 「${text}」${expected ? '算對' : '不算'}`, () => {
      assert.equal(isCorrect(who, text), expected);
    });
  }
});

describe('一場遊戲', () => {
  test('人數:一個人開不了、不能重複加入、滿了擋下、開始後不能加入', () => {
    const game = new GuessGame(profile('a'));
    assert.equal(game.start(person('x'), 0), false);
    assert.equal(game.join(profile('a')), 'already');
    for (let i = 1; i < MAX_PLAYERS; i += 1) assert.equal(game.join(profile(`p${i}`)), 'ok');
    assert.equal(game.join(profile('z')), 'full');
    assert.ok(game.start(person('x'), 0));
    assert.equal(game.join(profile('z')), 'started');
  });

  test('照加入順序輪,輪完設定的回合數就結束', () => {
    const game = started({ rounds: 2 });
    const order: string[] = [];
    while (game.stage !== 'over') {
      order.push(`${game.round}${turnOf(game).playerId}`);
      game.forfeit(turnOf(game).playerId, turnOf(game).seq, 0);
      game.next(person('x'), 0);
    }
    assert.deepEqual(order, ['1a', '1b', '1c', '2a', '2b', '2c']);
  });

  test('計分:倒數與次數都照用掉的比例給 3、2、1', () => {
    const time = { kind: 'time', seconds: 180 } as const;
    assert.deepEqual(
      [60_000, 60_001, 120_000, 179_000].map((ms) => pointsFor(time, 1, ms)),
      [3, 2, 2, 1],
    );
    const points = (count: 5 | 10 | 20) =>
      Array.from({ length: count }, (_, i) => pointsFor({ kind: 'tries', count }, i + 1, 0));
    assert.deepEqual(points(5), [3, 2, 2, 1, 1]);
    assert.deepEqual(points(10), [3, 3, 3, 2, 2, 2, 1, 1, 1, 1]);
  });

  test('只有輪到的人能輸入;猜中得分並公布', () => {
    const game = started();
    const { seq } = turnOf(game);
    assert.equal(game.submit('b', seq, '貝吉塔', 1000), 'not-you');
    assert.equal(game.submit('a', seq, '他是男生嗎？', 1000), 'wrong');
    assert.equal(game.submit('a', seq, '貝吉塔', 2000), 'correct');
    assert.equal(game.stage, 'reveal');
    assert.deepEqual(
      [game.outcome?.reason, game.outcome?.points, game.outcome?.tries, game.outcome?.elapsedMs],
      ['solved', 3, 2, 2000],
    );
    assert.equal(game.player('a')?.score, 3);
    assert.equal(game.submit('a', seq, '貝吉塔', 3000), 'closed', '不能重複得分');
  });

  test('倒數到了 0 分;時間過後送出的不算', () => {
    const game = started({ limit: { kind: 'time', seconds: 60 } });
    assert.equal(game.expire(59_999), false);
    assert.equal(game.submit('a', turnOf(game).seq, '貝吉塔', 60_000), 'closed');
    assert.equal(game.expire(60_000), true);
    assert.deepEqual([game.outcome?.reason, game.outcome?.points], ['time', 0]);
  });

  test('次數模式:最後一次猜錯就結束;沒有倒數但閒置會跳過', () => {
    const game = started({ limit: { kind: 'tries', count: 5 } });
    const { seq } = turnOf(game);
    for (let i = 1; i <= 4; i += 1) game.submit('a', seq, `錯${i}`, i * 100_000);
    assert.equal(game.stage, 'asking', '每次輸入都會重新計算閒置時間');
    game.submit('a', seq, '錯5', 500_000);
    assert.equal(game.outcome?.reason, 'tries');

    game.next(person('x'), 600_000);
    assert.equal(game.expire(600_000 + IDLE_SKIP_MS), true);
    assert.equal(game.outcome?.reason, 'idle');
  });

  test('PASS:換題、重新倒數、整場額度會用完', () => {
    const game = started({ passes: 1, limit: { kind: 'time', seconds: 60 } });
    const first = turnOf(game).seq;
    game.submit('a', first, '他是男生嗎？', 10_000);
    assert.equal(game.pass('b', first, person('新題'), 20_000), null, '不是輪到的人');
    assert.equal(game.pass('a', first, person('新題'), 20_000)?.person.name, '貝吉塔');
    const turn = turnOf(game);
    assert.deepEqual(
      [turn.playerId, turn.person.name, turn.entries.length, turn.dueAt],
      ['a', '新題', 0, 80_000],
    );
    assert.equal(game.pass('a', turn.seq, person('y'), 21_000), null, '用完了');
    assert.equal(game.submit('a', first, '貝吉塔', 21_000), 'closed', '舊題的輸入框不能用');
    assert.equal(game.submit('a', turn.seq, '新題', 22_000), 'correct');
    assert.deepEqual(
      [game.outcome?.points, game.outcome?.elapsedMs],
      [3, 2000],
      '得分只看新題花的時間',
    );
  });

  test('PASS:每次換題都重新倒數;時間到了就不能換', () => {
    const game = started({ passes: 3, limit: { kind: 'time', seconds: 60 } });
    game.pass('a', turnOf(game).seq, person('x'), 30_000);
    game.pass('a', turnOf(game).seq, person('y'), 59_000);
    assert.equal(turnOf(game).dueAt, 119_000);
    assert.equal(game.expire(60_000), false, '舊題的時間到了不算');
    assert.equal(game.pass('a', turnOf(game).seq, person('z'), 119_000), null);
    assert.equal(game.player('a')?.passesLeft, 1, '沒換成就不扣額度');
    assert.equal(game.expire(119_000), true);
    assert.equal(game.outcome?.reason, 'time');
  });

  test('PASS:次數模式換題後次數重新算', () => {
    const game = started({ passes: 1, limit: { kind: 'tries', count: 5 } });
    game.submit('a', turnOf(game).seq, '錯', 1000);
    game.pass('a', turnOf(game).seq, person('新題'), 50_000);
    assert.deepEqual([turnOf(game).entries.length, turnOf(game).dueAt], [0, 50_000 + IDLE_SKIP_MS]);
  });

  test('PASS 設 0 就不能用;每個人各自有額度', () => {
    const none = started({ passes: 0 });
    assert.equal(none.canPass('a', turnOf(none).seq), false);
    const game = started({ passes: 5 });
    assert.deepEqual(
      game.players.map((p) => p.passesLeft),
      [5, 5, 5],
    );
  });

  test('棄權:只有輪到的人可以,0 分,下次還是輪得到', () => {
    const game = started({ rounds: 2 }, ['a', 'b']);
    const { seq } = turnOf(game);
    assert.equal(game.forfeit('b', seq, 0), false);
    assert.equal(game.forfeit('a', seq, 0), true);
    assert.deepEqual([game.outcome?.reason, game.outcome?.points], ['forfeit', 0]);
    game.next(person('x'), 0);
    game.forfeit('b', turnOf(game).seq, 0);
    game.next(person('x'), 0);
    assert.equal(turnOf(game).playerId, 'a');
  });

  test('回答:看多數、可以改、猜的人不能回答自己', () => {
    const game = started({}, ['a', 'b', 'c', 'd']);
    assert.equal(game.vote('b', true), false, '還沒有提問');
    game.submit('a', turnOf(game).seq, '他是男生嗎？', 0);
    const entry = turnOf(game).entries[0];
    assert.ok(entry);
    assert.equal(verdictOf(entry), 'pending');
    assert.equal(game.vote('a', true), false);
    assert.equal(game.vote('路人', true), false);
    assert.equal(game.vote('b', true), true);
    assert.equal(game.vote('b', true), false, '沒有改變就不必重畫');
    assert.equal(verdictOf(entry), 'yes');
    game.vote('c', false);
    assert.equal(verdictOf(entry), 'split');
    game.vote('b', false);
    assert.equal(verdictOf(entry), 'no');
  });

  test('投票跳過:不用猜的人過半數才算,可以收回,輪到的人不能投', () => {
    const game = started({ rounds: 2 }, ['a', 'b', 'c', 'd']);
    const { seq } = turnOf(game);
    assert.equal(game.skipsNeeded, 2);
    assert.equal(game.voteSkip('a', seq, 0), 'closed');
    assert.equal(game.voteSkip('路人', seq, 0), 'closed');
    assert.equal(game.voteSkip('b', seq, 0), 'counted');
    assert.equal(game.voteSkip('b', seq, 0), 'counted', '收回');
    assert.equal(turnOf(game).skips.size, 0);
    game.voteSkip('b', seq, 0);
    assert.equal(game.voteSkip('c', seq, 0), 'skipped');
    assert.deepEqual([game.outcome?.reason, game.outcome?.points], ['voted', 0]);
    assert.equal(game.voteSkip('d', seq, 0), 'closed');
    game.next(person('x'), 0);
    assert.deepEqual([turnOf(game).playerId, turnOf(game).skips.size], ['b', 0]);
  });

  test('投票跳過:PASS 換題後票還在;有人退出時門檻跟著降', () => {
    const game = started({ passes: 1 }, ['a', 'b', 'c', 'd', 'e']);
    const { seq } = turnOf(game);
    assert.equal(game.skipsNeeded, 3);
    game.voteSkip('b', seq, 0);
    game.voteSkip('c', seq, 0);
    game.pass('a', seq, person('新題'), 0);
    assert.equal(turnOf(game).skips.size, 2);
    game.leave('d', 0);
    assert.equal(game.outcome?.reason, 'voted');
  });

  test('退出:輪到的人退出就公布;之後跳過他;剩一個人就結束', () => {
    const game = started({ rounds: 2 });
    game.leave('a', 0);
    assert.equal(game.outcome?.reason, 'left');
    assert.equal(game.hostId, 'b', '房主換人');
    game.next(person('x'), 0);
    assert.equal(turnOf(game).playerId, 'b');
    game.leave('c', 0);
    assert.equal(game.stage, 'reveal');
    assert.equal(game.upcoming(), null);
    game.next(null, 0);
    assert.equal(game.stage, 'over');
    assert.equal(game.ranking().length, 3, '退出的人還在排名裡');
  });

  test('有人沒輸入就退出,不會讓後面的人還沒輪到就收場', () => {
    const game = started({ limit: { kind: 'time', seconds: 60 } });
    game.leave('a', 0);
    game.next(person('x'), 0);
    game.expire(60_000);
    game.next(person('x'), 60_000);
    assert.equal(turnOf(game).playerId, 'c');
  });

  test('用語音問答、沒有人按輸入:只要有人按過按鈕或說過話就繼續', () => {
    const game = started({ rounds: 2, limit: { kind: 'time', seconds: 60 } });
    let now = 0;
    let turns = 0;
    while (game.stage !== 'over') {
      game.stir('b');
      now += 60_000;
      game.expire(now);
      game.next(person('x'), now);
      turns += 1;
    }
    assert.equal(turns, 6);
  });

  test('回答記在他看到的那一問,不會跑到剛送出的下一問', () => {
    const game = started();
    const { seq, entries } = turnOf(game);
    game.submit('a', seq, '第一問', 0);
    game.submit('a', seq, '第二問', 0);
    assert.equal(game.vote('b', false, 1), true);
    assert.deepEqual(
      entries.map((e) => verdictOf(e)),
      ['no', 'pending'],
    );
    assert.equal(game.vote('b', true, 9), false);
  });

  test('等人時全部離開就收掉', () => {
    const game = new GuessGame(profile('a'));
    game.leave('a', 0);
    assert.equal(game.stage, 'over');
  });

  test('大家都不見了:連續一整圈沒有人輸入就結束', () => {
    const game = started({ rounds: 5, limit: { kind: 'time', seconds: 60 } });
    let now = 0;
    let turns = 0;
    while (game.stage !== 'over') {
      now += 60_000;
      game.expire(now);
      game.next(person('x'), now);
      turns += 1;
    }
    assert.equal(turns, 3);
  });
});

describe('按鈕與選單', () => {
  test('custom_id 來回一致,別人的不認', () => {
    assert.deepEqual(parseId(customId('forfeit-yes', 'abc', 12)), {
      action: 'forfeit-yes',
      game: 'abc',
      seq: 12,
    });
    assert.deepEqual(parseId(customId('yes', 'abc', 12, 3)), {
      action: 'yes',
      game: 'abc',
      seq: 12,
      entry: 3,
    });
    for (const id of ['music:join:a:0', 'guess:什麼:a:0', 'guess:join']) {
      assert.equal(parseId(id), null);
    }
  });

  test('設定選單每次選一項,其他不動;不認得的值不生效', () => {
    let s = DEFAULT_SETTINGS;
    s = applySetting(s, 'passes', ['5']);
    s = applySetting(s, 'limit', ['tries-10']);
    s = applySetting(s, 'pack', ['custom']);
    s = applySetting(s, 'groups', ['star', 'anime', '亂寫']);
    s = applySetting(s, 'rounds', ['3']);
    s = applySetting(s, 'depth', ['4']);
    const expected: Settings = {
      pack: 'custom',
      groups: ['star', 'anime'],
      depth: 4,
      limit: { kind: 'tries', count: 10 },
      passes: 5,
      rounds: 3,
    };
    assert.deepEqual(s, expected);
    for (const [action, value] of [
      ['passes', '6'],
      ['limit', 'time-1'],
      ['pack', 'x'],
      ['groups', 'x'],
      ['rounds', '0'],
      ['depth', '6'],
    ] as const) {
      assert.deepEqual(applySetting(s, action, [value]), expected);
    }
  });

  test('合乎 Discord 的上限:最多 5 列、每列最多 5 個、custom_id 100 字內', () => {
    const game = started();
    const check = (rows: Row[]): void => {
      assert.ok(rows.length <= 5);
      for (const row of rows) {
        assert.ok(row.components.length <= 5);
        for (const c of row.components) if ('custom_id' in c) assert.ok(c.custom_id.length <= 100);
      }
    };
    // 設定是 Components V2:沒有五列的上限,改成整則最多 40 個元件。
    const panel = settingsPanel('m5abcdef99', { ...DEFAULT_SETTINGS, pack: 'custom' }, []);
    const rows = panel.filter((c) => c.type === ComponentType.ActionRow);
    assert.equal(rows.length, 6);
    for (const one of rows) check([one]);
    check(turnRows('m5abcdef99', game, turnOf(game)));
  });

  test('聊天裡的「是 / 不是」算回答,其他聊天不算', () => {
    for (const t of ['是', '對！', 'YES', ' 沒錯 ']) assert.equal(voteFromText(t), true);
    for (const t of ['不是', '不對。', 'no']) assert.equal(voteFromText(t), false);
    for (const t of ['是不是', '不知道', '是誰啊', '']) assert.equal(voteFromText(t), null);
  });
});
