// 猜人名在 Discord 那一側:用假的互動與頻道,跑完整的一場。

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { createCanvas } from '@napi-rs/canvas';
import {
  MessageFlags,
  type ChatInputCommandInteraction,
  type Message,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';

import { GuessCommands } from '../src/guess/commands.ts';
import { PoolFile } from '../src/guess/pool.ts';
import { silentLogger } from '../src/shared/log.ts';

const dir = mkdtempSync(join(tmpdir(), 'guess-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const picture = createCanvas(80, 80).toDataURL('image/png');
const poolPath = join(dir, 'pool.csv');
writeFileSync(
  poolPath,
  '類別,名字,別名,作品或類型,圖片網址,深度\n' +
    Array.from({ length: 9 }, (_, i) => `動漫人物,人物${i}號,,作品${i},"${picture}",1`).join('\n'),
);

// 會慢慢回的圖片伺服器,重現「等圖的時候又有人按」。
const slow = { ms: 0 };
const png = createCanvas(80, 80).toBuffer('image/png');
const server = createServer((_req, res) => {
  setTimeout(() => res.end(png), slow.ms);
}).listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => {
  server.closeAllConnections();
  server.close();
});
const slowPool = join(dir, 'slow.csv');
writeFileSync(
  slowPool,
  '類別,名字,別名,作品或類型,圖片網址,深度\n' +
    Array.from(
      { length: 9 },
      (_, i) =>
        `動漫人物,人物${i}號,,作品${i},http://127.0.0.1:${(server.address() as AddressInfo).port}/${i},1`,
    ).join('\n'),
);

interface Body {
  content?: string;
  components?: { components: { custom_id: string; disabled?: boolean }[] }[];
  files?: unknown[];
  allowedMentions?: { users?: string[] };
  flags?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 一個頻道:記得貼過哪些訊息,以及每個人看得到的私密訊息。 */
class World {
  now = 1_000_000;
  readonly messages: { body: Body; deleted: boolean }[] = [];
  readonly private: { user: string; id: string; body: Body; deleted: boolean }[] = [];
  readonly modals: string[] = [];
  readonly commands: GuessCommands;
  /** 這些互動回應會失敗。 */
  readonly fail = new Set<string>();
  editDelay = 0;
  /** 接下來幾次貼訊息、改訊息會失敗。 */
  failSends = 0;
  failEdits = 0;
  /** 帶圖的都傳不上去。 */
  failFiles = false;

  constructor(options: { pool?: string; revealMs?: number } = {}) {
    this.commands = new GuessCommands({
      log: silentLogger,
      pool: new PoolFile(options.pool ?? poolPath),
      now: () => this.now,
      ...(options.revealMs === undefined ? {} : { revealMs: options.revealMs }),
    });
  }

  #respond(method: string): Promise<void> {
    return this.fail.has(method) ? Promise.reject(new Error('10062')) : Promise.resolve();
  }

  /** 模擬互動過期。 */
  expired = false;

  readonly channel = {
    id: 'ch',
    isThread: () => false,
    permissionsFor: () => ({ has: () => true }),
    guild: { members: { me: {} } },
    send: (body: Body) =>
      this.failSends-- > 0 ? Promise.reject(new Error('500')) : Promise.resolve(this.#post(body)),
  };

  #post(body: Body) {
    const record = { body, deleted: false };
    this.messages.push(record);
    return {
      edit: async (next: Body) => {
        if (this.editDelay > 0) await sleep(this.editDelay);
        if (this.failEdits-- > 0) throw new Error('10008');
        if (this.failFiles && next.files) throw new Error('40005');
        record.body = { ...record.body, ...next };
      },
      delete: () => {
        record.deleted = true;
        return Promise.resolve();
      },
    };
  }

  #base(user: string) {
    const whisper = (body: Body | string) => {
      const id = `s${this.private.length}`;
      this.private.push({
        user,
        id,
        body: typeof body === 'string' ? { content: body } : body,
        deleted: false,
      });
      return Promise.resolve({ id });
    };
    // 跟 Discord 一樣:一個互動只能回應一次,之後要用 followUp。
    const state = { deferred: false, replied: false };
    return {
      get deferred() {
        return state.deferred;
      },
      get replied() {
        return state.replied;
      },
      user: { id: user },
      channelId: 'ch',
      channel: this.channel,
      member: { id: user, displayName: user, displayAvatarURL: () => '' },
      memberPermissions: { has: () => false },
      inCachedGuild: () => true,
      isStringSelectMenu: () => false,
      isButton: () => true,
      reply: (body: Body | string) => {
        if (state.deferred || state.replied) return Promise.reject(new Error('already replied'));
        state.replied = true;
        return whisper(body);
      },
      followUp: (body: Body) =>
        this.expired ? Promise.reject(new Error('expired')) : whisper(body),
      editReply: whisper,
      deferUpdate: () => {
        state.deferred = true;
        return this.#respond('deferUpdate');
      },
      deferReply: () => Promise.resolve(),
      update: () => this.#respond('update'),
      deleteReply: (id: string) => {
        const found = this.private.find((p) => p.id === id);
        if (found) found.deleted = true;
        return Promise.resolve();
      },
      showModal: (modal: { custom_id: string }) => {
        this.modals.push(modal.custom_id);
        return Promise.resolve();
      },
    };
  }

  async slash(user: string): Promise<void> {
    await this.commands.handleSlash({
      ...this.#base(user),
      isButton: () => false,
      fetchReply: () => Promise.resolve(this.#post({})),
    } as unknown as ChatInputCommandInteraction);
    await this.settle();
  }

  /** 按目前畫面上的按鈕;按鈕不存在就是測試失敗。 */
  async press(user: string, action: string): Promise<void> {
    await this.pressId(user, this.idOf(action));
  }

  async pressId(user: string, customId: string): Promise<void> {
    // 不能用展開:deferred、replied 是即時的狀態。
    await this.commands.handleComponent(
      Object.assign(this.#base(user), { customId }) as unknown as MessageComponentInteraction,
    );
    await this.settle();
  }

  async choose(user: string, action: string, value: string): Promise<void> {
    await this.commands.handleComponent({
      ...this.#base(user),
      isButton: () => false,
      isStringSelectMenu: () => true,
      values: [value],
      customId: this.idOf('start').replace(':start:', `:${action}:`),
    } as unknown as MessageComponentInteraction);
    await this.settle();
  }

  async type(user: string, text: string): Promise<void> {
    await this.press(user, 'input');
    const customId = this.modals.at(-1);
    assert.ok(customId);
    await this.submit(user, customId, text);
  }

  async submit(user: string, customId: string, text: string): Promise<void> {
    await this.commands.handleModal({
      ...this.#base(user),
      customId,
      fields: { getTextInputValue: () => text },
    } as unknown as ModalSubmitInteraction);
    await this.settle();
  }

  async say(user: string, content: string): Promise<void> {
    this.commands.onMessage({
      channelId: 'ch',
      content,
      author: { id: user },
    } as unknown as Message);
    await this.settle();
  }

  /** 等畫面畫完:連續一小段時間沒有新動作。 */
  async settle(): Promise<void> {
    let last = '';
    for (let quiet = 0; quiet < 6;) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const state =
        JSON.stringify([this.panel?.content, this.panel?.components]) +
        this.messages.length +
        this.private.length;
      quiet = state === last ? quiet + 1 : 0;
      last = state;
    }
  }

  get panel(): Body | undefined {
    return this.messages.findLast((m) => !m.deleted)?.body;
  }

  idOf(action: string): string {
    const ids = (this.panel?.components ?? []).flatMap((r) => r.components.map((c) => c.custom_id));
    const id = ids.find((i) => i.startsWith(`guess:${action}:`));
    assert.ok(id, `畫面上沒有「${action}」,只有 ${ids.join('、')}`);
    return id;
  }

  /** 某人現在看得到的秘密答案。 */
  secretOf(user: string): string | undefined {
    const seen = this.private.findLast(
      (p) => p.user === user && !p.deleted && p.body.content?.startsWith('答案是'),
    );
    return seen?.body.content?.match(/人物\d號/)?.[0];
  }

  /** 某人畫面上還留著幾則答案。 */
  secretCount(user: string): number {
    return this.private.filter(
      (p) => p.user === user && !p.deleted && p.body.content?.startsWith('答案是'),
    ).length;
  }

  async until(what: string, check: () => boolean): Promise<void> {
    for (let i = 0; i < 160; i += 1) {
      if (check()) return;
      await sleep(25);
    }
    assert.fail(`等不到:${what};畫面是「${this.panel?.content ?? ''}」`);
  }

  /** 某人最近一則帶按鈕的私密訊息;推送來的答案沒有按鈕,不算。 */
  confirmId(user: string): string {
    const id = this.private.findLast((p) => p.user === user && p.body.components?.[0])?.body
      .components?.[0]?.components[0]?.custom_id;
    assert.ok(id);
    return id;
  }

  lastWhisper(user: string): string | undefined {
    return this.private.findLast((p) => p.user === user)?.body.content;
  }
}

async function playing(...others: string[]): Promise<World> {
  return begin(new World(), others);
}

async function begin(world: World, others: string[]): Promise<World> {
  await world.slash('甲');
  for (const user of others) await world.press(user, 'join');
  await world.press('甲', 'start');
  return world;
}

describe('猜人名的一場', () => {
  test('答案只推給不用猜的人;公開畫面看不到;輪到的人會被提醒', async () => {
    const w = await playing('乙', '丙');
    assert.match(w.panel?.content ?? '', /<@甲> 輪到你猜/);
    assert.deepEqual(w.panel?.allowedMentions?.users, ['甲']);
    assert.equal(w.panel?.files?.length, 1);
    const answer = w.secretOf('乙');
    assert.ok(answer);
    assert.equal(w.secretOf('丙'), answer);
    assert.equal(w.secretOf('甲'), undefined);
    assert.ok(!JSON.stringify(w.panel).includes(answer));

    await w.press('甲', 'show');
    assert.match(w.lastWhisper('甲') ?? '', /不能看答案/);
    // 猜的人也能看會出哪些類型,只有自己看得到,而且裡面沒有答案。
    await w.press('甲', 'kinds');
    assert.match(w.lastWhisper('甲') ?? '', /會從這些類型抽：\n- /);
    assert.ok(!w.lastWhisper('甲')?.includes(answer));
    assert.equal(w.private.at(-1)?.body.flags, MessageFlags.Ephemeral);
    await w.press('路人', 'show');
    assert.match(w.lastWhisper('路人') ?? '', /你不在這一場/);
    w.commands.destroyAll();
  });

  test('輸入、回答、猜中、公布、換下一位', async () => {
    const w = await playing('乙');
    const answer = w.secretOf('乙') as string;
    await w.press('乙', 'input');
    assert.match(w.lastWhisper('乙') ?? '', /還沒輪到你/);
    assert.equal(w.modals.length, 0);

    await w.type('甲', '他是男生嗎？');
    await w.press('乙', 'yes');
    await w.say('乙', '不是');
    await w.type('甲', answer);
    assert.match(w.panel?.content ?? '', new RegExp(`答案是 \\*\\*${answer}`));
    assert.equal(w.secretOf('乙'), undefined, '公布後收掉秘密訊息');

    await w.press('乙', 'next');
    assert.match(w.panel?.content ?? '', /<@乙> 輪到你猜/);
    assert.ok(w.secretOf('甲'));
    assert.equal(w.secretOf('乙'), undefined);
    w.commands.destroyAll();
  });

  test('PASS:公布舊答案、送出新答案,舊的輸入框失效', async () => {
    const w = await playing('乙');
    const old = w.secretOf('乙') as string;
    await w.press('甲', 'input');
    const stale = w.modals.at(-1) as string;
    await w.press('甲', 'pass');
    const card = w.messages.at(-2);
    assert.match(card?.body.content ?? '', new RegExp(`用了 PASS，答案是 \\*\\*${old}`));
    assert.equal(card?.body.files?.length, 1, '答案要帶圖片卡,不能只有文字');
    assert.deepEqual(card?.body.components, []);
    assert.match(w.panel?.content ?? '', /<@甲> 輪到你猜/, '新題貼在答案卡下面');
    assert.notEqual(w.secretOf('乙'), old);
    await w.submit('甲', stale, old);
    assert.match(w.lastWhisper('甲') ?? '', /已經結束/);
    await w.press('甲', 'pass');
    assert.match(w.lastWhisper('甲') ?? '', /不能再 PASS/);
    w.commands.destroyAll();
  });

  test('PASS 前畫面被聊天蓋過:答案卡重貼在最下面,接著才是新題', async () => {
    const w = await playing('乙');
    const old = w.secretOf('乙') as string;
    const before = w.messages.length;
    await w.say('乙', '這題好難');
    await w.press('甲', 'pass');
    assert.equal(w.messages[before - 1]?.deleted, true, '舊畫面收掉');
    const [card, turn, ...rest] = w.messages.slice(before);
    assert.match(card?.body.content ?? '', new RegExp(`答案是 \\*\\*${old}`));
    assert.equal(card?.body.files?.length, 1);
    assert.match(turn?.body.content ?? '', /<@甲> 輪到你猜/);
    assert.equal(rest.length, 0);
    w.commands.destroyAll();
  });

  test('棄權要再確認一次', async () => {
    const w = await playing('乙');
    await w.press('甲', 'forfeit');
    assert.match(w.panel?.content ?? '', /輪到你猜/, '還沒確認之前不算');
    const confirm = w.private.at(-1)?.body.components?.[0]?.components[0]?.custom_id;
    await w.pressId('甲', confirm as string);
    assert.match(w.panel?.content ?? '', /^答案是/);
    w.commands.destroyAll();
  });

  test('投票跳過:過半數就公布並換下一位;輪到的人按了只會被提醒', async () => {
    const w = await playing('乙', '丙', '丁');
    await w.press('甲', 'skip');
    assert.match(w.lastWhisper('甲') ?? '', /棄權/);
    await w.press('乙', 'skip');
    assert.match(JSON.stringify(w.panel), /投票跳過（1\/2）/);
    await w.press('丙', 'skip');
    assert.match(w.panel?.content ?? '', /^答案是/);
    await w.press('乙', 'next');
    assert.match(w.panel?.content ?? '', /<@乙> 輪到你猜/);
    w.commands.destroyAll();
  });

  test('互動過期:推不到的人會被請去按「看答案」,按了就拿得到', async () => {
    const w = await playing('乙');
    w.expired = true;
    await w.press('甲', 'pass');
    assert.match(w.panel?.content ?? '', /<@乙> 請按「看答案」/);
    await w.press('乙', 'show');
    assert.ok(w.secretOf('乙'));
    assert.doesNotMatch(w.panel?.content ?? '', /請按「看答案」/);
    w.commands.destroyAll();
  });

  test('連按兩次開始或下一位,只會算一次', async () => {
    const w = new World();
    await w.slash('甲');
    await w.press('乙', 'join');
    const start = w.idOf('start');
    await Promise.all([w.pressId('甲', start), w.pressId('甲', start)]);
    assert.equal(w.private.filter((p) => p.body.content?.startsWith('答案是')).length, 1);
    await w.press('甲', 'forfeit');
    await w.pressId(
      '甲',
      w.private.at(-1)?.body.components?.[0]?.components[0]?.custom_id as string,
    );
    const next = w.idOf('next');
    await Promise.all([w.pressId('甲', next), w.pressId('乙', next)]);
    assert.match(w.panel?.content ?? '', /<@乙> 輪到你猜/);
    w.commands.destroyAll();
  });

  test('聊天把畫面蓋過時,下一次輸入會重貼到最下面', async () => {
    const w = await playing('乙');
    const before = w.messages.length;
    await w.type('甲', '他是男生嗎？');
    assert.equal(w.messages.length, before, '沒有人聊天就原地更新');
    await w.say('乙', '哈哈');
    await w.type('甲', '他是壞人嗎？');
    assert.equal(w.messages.length, before + 1);
    assert.ok(w.messages[before - 1]?.deleted, '舊的刪掉,不會有兩個');
    w.commands.destroyAll();
  });

  test('同一個頻道一次一場;結束後舊按鈕失效;玩完看排名可以再來一場', async () => {
    const w = await playing('乙');
    await w.slash('乙');
    assert.match(w.lastWhisper('乙') ?? '', /已經有一場/);
    const old = w.idOf('input');
    await w.press('乙', 'leave');
    await w.pressId(
      '乙',
      w.private.at(-1)?.body.components?.[0]?.components[0]?.custom_id as string,
    );
    await w.press('甲', 'next');
    assert.ok(w.idOf('again'));
    await w.pressId('甲', old);
    assert.match(w.lastWhisper('甲') ?? '', /已經結束/);
    await w.press('乙', 'again');
    assert.ok(w.idOf('join'));
    w.commands.destroyAll();
  });

  test('選的題目抽不到東西:跟房主說,大廳還在', async () => {
    const w = new World();
    await w.slash('甲');
    await w.press('乙', 'join');
    await w.choose('甲', 'pack', 'food');
    await w.press('甲', 'start');
    assert.match(w.lastWhisper('甲') ?? '', /抽不到東西/);
    assert.ok(w.idOf('start'));
    w.commands.destroyAll();
  });

  test('深度太淺沒有題目:告訴房主調到幾,調了就能開始', async () => {
    const path = join(dir, 'deep.csv');
    writeFileSync(
      path,
      `類別,名字,別名,作品或類型,圖片網址,深度\n帕魯,棉悠悠,,幻獸帕魯,"${picture}",4\n` +
        `動漫人物,魯夫,,海賊王,"${picture}",1`,
    );
    const w = new World({ pool: path });
    await w.slash('甲');
    await w.press('乙', 'join');
    await w.choose('甲', 'pack', 'pal');
    await w.press('甲', 'start');
    assert.match(w.lastWhisper('甲') ?? '', /深度 2 沒有題目，把深度調到 4/);
    await w.choose('甲', 'depth', '4');
    // 開著大廳時題庫檔不見了也不影響這一場。
    rmSync(path);
    await w.press('甲', 'settings');
    assert.equal(
      w.private.at(-1)?.body.flags,
      MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
    );
    await w.press('甲', 'start');
    assert.ok(w.idOf('input'));
    w.commands.destroyAll();
  });

  test('按了開始、還在等圖時不能改設定:題目已經照舊設定排好了', async () => {
    slow.ms = 600;
    const w = new World({ pool: slowPool });
    try {
      await w.slash('甲');
      await w.press('乙', 'join');
      const start = w.press('甲', 'start');
      await sleep(50);
      await w.choose('甲', 'depth', '5');
      assert.match(w.lastWhisper('甲') ?? '', /現在不能改設定/);
      await start;
      await w.until('開始', () => /輪到你猜/.test(w.panel?.content ?? ''));
    } finally {
      slow.ms = 0;
      w.commands.destroyAll();
    }
  });

  test('題庫讀不到就說一聲,不會佔住頻道', async () => {
    const w = new World();
    const broken = new GuessCommands({
      log: silentLogger,
      pool: new PoolFile(join(dir, '沒有這個檔.csv')),
    });
    Object.assign(w, { commands: broken });
    await w.slash('甲');
    await w.slash('甲');
    assert.match(w.lastWhisper('甲') ?? '', /題庫讀不到/);
  });
});

describe('Discord 出錯或很慢時,整場不會卡住', () => {
  test('猜中的當下互動回應失敗:照樣公布,而且會自動換人', async () => {
    const w = await begin(new World({ revealMs: 400 }), ['乙']);
    await w.press('甲', 'input');
    w.fail.add('deferUpdate');
    await w.submit('甲', w.modals.at(-1) as string, w.secretOf('乙') as string);
    await w.until('換乙', () => /<@乙> 輪到你猜/.test(w.panel?.content ?? ''));
    w.commands.destroyAll();
  });

  test('棄權的當下互動回應失敗:照樣公布', async () => {
    const w = await playing('乙');
    await w.press('甲', 'forfeit');
    w.fail.add('update');
    await w.pressId('甲', w.confirmId('甲'));
    assert.match(w.panel?.content ?? '', /^答案是/);
    w.commands.destroyAll();
  });

  test('「再玩一場」回應失敗:頻道不會被看不見的場次佔住', async () => {
    const w = await playing('乙');
    await w.press('乙', 'leave');
    await w.pressId('乙', w.confirmId('乙'));
    await w.press('甲', 'next');
    w.fail.add('update');
    await assert.rejects(w.press('甲', 'again'));
    w.fail.clear();
    await w.press('甲', 'again');
    assert.ok(w.idOf('join'));
    w.commands.destroyAll();
  });

  test('按加入時互動回應失敗:人數與「開始」照樣更新', async () => {
    const w = new World();
    await w.slash('甲');
    w.fail.add('deferUpdate');
    await w.press('乙', 'join');
    w.fail.clear();
    await w.press('甲', 'start');
    await w.until('開始', () => /<@甲> 輪到你猜/.test(w.panel?.content ?? ''));
    w.commands.destroyAll();
  });

  test('排名等畫面時被提前結束:不會移除別人剛開的新場', async () => {
    const w = await playing('乙', '丙');
    await w.press('乙', 'leave');
    await w.pressId('乙', w.confirmId('乙'));
    await w.press('甲', 'forfeit');
    await w.pressId('甲', w.confirmId('甲'));
    const next = w.idOf('next');
    const end = next.replace('next', 'end');
    await w.press('丙', 'leave');
    const leave = w.confirmId('丙');
    w.editDelay = 900;
    await Promise.all([
      w.pressId('丙', leave),
      sleep(40).then(() => w.pressId('甲', next)),
      sleep(80).then(() => w.pressId('甲', end)),
      sleep(120).then(() => w.slash('丁')),
    ]);
    w.editDelay = 0;
    await w.until('新場', () => JSON.stringify(w.panel).includes('guess:join:'));
    await w.press('戊', 'join');
    assert.notEqual(w.lastWhisper('戊'), '這場已經結束了。');
    await w.press('丁', 'start');
    await w.until('開始', () => /<@丁> 輪到你猜/.test(w.panel?.content ?? ''));
    w.commands.destroyAll();
  });

  test('收場的圖貼不上去或畫面被刪掉,文字還是在', async () => {
    const early = async (break_: (w: World) => void) => {
      const w = await playing('乙');
      await w.slash('甲');
      const end = w.confirmId('甲');
      break_(w);
      await w.pressId('甲', end);
      w.commands.destroyAll();
      return w.panel;
    };
    // 帶圖的那次改訊息失敗:文字和按鈕已經先換好了。
    const plain = await early((w) => {
      w.failFiles = true;
    });
    assert.match(plain?.content ?? '', /提前結束/);
    assert.deepEqual(plain?.components, []);
    // 原本的訊息改不動:另外貼一則,一樣有圖。
    const moved = await early((w) => {
      w.failEdits = 1;
    });
    assert.match(moved?.content ?? '', /提前結束/);
    assert.equal(moved?.files?.length, 1);
  });

  test('PASS 換訊息的空窗結束整場:頻道看得到收場說明', async () => {
    const w = await playing('乙');
    w.editDelay = 600;
    await w.say('乙', '是');
    const pass = w.idOf('pass');
    const end = pass.replace(/guess:pass:([^:]+):.*/, 'guess:end:$1:0');
    await w.type('甲', '他是男生嗎？');
    await w.say('乙', '是');
    await Promise.all([w.pressId('甲', pass), sleep(60).then(() => w.pressId('甲', end))]);
    await w.until('收場說明', () => /提前結束/.test(w.panel?.content ?? ''));
    await sleep(700);
    assert.match(w.panel?.content ?? '', /提前結束/);
    assert.equal(w.panel?.files?.length, 1, '收場也要有圖');
    w.commands.destroyAll();
  });

  test('PASS 時舊畫面改不動:答案卡改貼新的一則', async () => {
    const w = await playing('乙');
    const old = w.secretOf('乙') as string;
    w.failEdits = 1;
    await w.press('甲', 'pass');
    assert.match(w.messages.at(-2)?.body.content ?? '', new RegExp(`答案是 \\*\\*${old}`));
    assert.equal(w.messages.at(-2)?.body.files?.length, 1);
    assert.equal(w.messages.at(-3)?.deleted, true, '舊題的按鈕不能留著');
    w.commands.destroyAll();
  });

  test('換下一位時新題貼失敗:自己會再貼一次', async () => {
    const w = await playing('乙');
    await w.press('甲', 'forfeit');
    await w.pressId('甲', w.confirmId('甲'));
    w.failSends = 1;
    await w.press('甲', 'next');
    await w.until('補貼', () => /<@乙> 輪到你猜/.test(w.panel?.content ?? ''));
    assert.ok(w.idOf('input'));
    assert.deepEqual(w.panel?.allowedMentions?.users, ['乙'], '補貼的那則也要提醒到人');
    w.commands.destroyAll();
  });

  test('重按「看答案」只留一則,換題後不會看到舊的', async () => {
    const w = await playing('乙');
    await w.press('乙', 'show');
    await w.press('乙', 'show');
    assert.equal(w.secretCount('乙'), 1);
    await w.press('甲', 'pass');
    assert.equal(w.secretCount('乙'), 1);
    w.commands.destroyAll();
  });

  test('PASS 換訊息的空窗有人退出:照樣公布並收場,不再推答案', async () => {
    const w = await begin(new World({ revealMs: 400 }), ['乙']);
    w.editDelay = 300;
    await w.say('乙', '是');
    await w.type('甲', '他是男生嗎？');
    const pass = w.pressId('甲', w.idOf('pass'));
    await w.press('乙', 'leave');
    await w.pressId('乙', w.confirmId('乙'));
    await pass;
    await w.until('排名', () => JSON.stringify(w.panel).includes('guess:again:'));
    assert.equal(w.secretCount('乙'), 0);
    w.commands.destroyAll();
  });

  test('PASS 等圖很慢,這時棄權:公布後還是會自動換人', async () => {
    slow.ms = 1500;
    const w = await begin(new World({ pool: slowPool, revealMs: 200 }), ['乙']);
    await w.until('開始', () => /<@甲> 輪到你猜/.test(w.panel?.content ?? ''));
    const pass = w.pressId('甲', w.idOf('pass'));
    await w.press('甲', 'forfeit');
    await w.pressId('甲', w.confirmId('甲'));
    assert.match(w.panel?.content ?? '', /^答案是/, '圖還沒到,先公布');
    await pass;
    await w.until('換乙', () => /<@乙> 輪到你猜/.test(w.panel?.content ?? ''));
    slow.ms = 0;
    w.commands.destroyAll();
  });

  test('等下一題的圖時房主結束整場:不會再推答案,也不會復活', async () => {
    slow.ms = 2500;
    const w = await begin(new World({ pool: slowPool }), ['乙']);
    await w.until('開始', () => /<@甲> 輪到你猜/.test(w.panel?.content ?? ''));
    await w.press('甲', 'forfeit');
    await w.pressId('甲', w.confirmId('甲'));
    const next = w.pressId('甲', w.idOf('next'));
    await w.slash('甲');
    const answer = w.panel?.files;
    await w.pressId('甲', w.confirmId('甲'));
    const before = w.private.length;
    assert.match(w.panel?.content ?? '', /提前結束/);
    await next;
    await sleep(200);
    slow.ms = 0;
    assert.equal(w.private.length, before, '收場之後沒有再推任何東西');
    assert.equal(w.panel?.files?.length, 1);
    assert.notEqual(w.panel?.files, answer, '答案卡換成收場卡');
    assert.match(w.panel?.content ?? '', /提前結束/);
    await w.slash('乙');
    assert.ok(w.idOf('join'), '頻道已經空出來');
    w.commands.destroyAll();
  });
});
