// 猜人名:`/guess` 與它的按鈕、輸入框,以及一場遊戲在頻道裡的樣子。
//
// 規則在 game.ts,畫面在 cards.ts,這支只負責 Discord 那一側:誰按了什麼、
// 訊息貼在哪、什麼時候重畫、秘密答案怎麼送到每個人手上。
//
// 和音樂一樣在 gateway 就被攔下來,不走路由表(理由見 music/commands.ts 開頭):
// 遊戲狀態就在這個 process 裡,Bot 重啟進行中的那場就沒了。分數只在這場有效,
// 不碰點數,所以也不需要 hestia。
//
// 秘密答案只能靠「只有你看得到」的訊息,而 Discord 規定那種訊息必須掛在
// 使用者自己的互動底下,且互動 15 分鐘就過期。所以每個玩家最近一次按的按鈕
// 都會留著,換題時用它把答案推過去;過期的人改成自己按「看答案」。

import {
  AttachmentBuilder,
  DiscordAPIError,
  MessageFlags,
  PermissionFlagsBits,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type GuildTextBasedChannel,
  type Message,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
  type RESTPostAPIApplicationCommandsJSONBody,
} from 'discord.js';

import type { Logger } from '../shared/log.ts';
import {
  closedCard,
  loadArt,
  lobbyCard,
  resultCard,
  revealCard,
  secretCard,
  turnCard,
  type ClosedWhy,
} from './cards.ts';
import {
  ANSWER_FIELD,
  answerModal,
  applySetting,
  confirmRow,
  GUESS_PREFIX,
  lobbyRows,
  overRows,
  parseId,
  revealRows,
  nothingToDraw,
  settingsPanel,
  turnRows,
  type ParsedId,
  type Row,
} from './components.ts';
import {
  DEFAULT_SETTINGS,
  groupsOf,
  questionsFor,
  GuessGame,
  MAX_PLAYERS,
  REVEAL_MS,
  type Outcome,
  type Profile,
  type Settings,
  type Turn,
} from './game.ts';
import { lookFor, type LookId } from './looks.ts';
import { Deck, GROUP_SHARE, personLabel, PoolFile, type Person } from './pool.ts';

export const GUESS_COMMAND: RESTPostAPIApplicationCommandsJSONBody = {
  name: 'guess',
  description: '猜人名：輪流猜，其他人看得到答案、只回答是或不是',
};

const CARD_NAME = 'guess.webp';
/** 互動 token 15 分鐘過期,留一點餘裕。 */
const TOKEN_MS = 14 * 60 * 1000;
const LOBBY_MS = 15 * 60 * 1000;
/** 倒數模式多久重畫一次進度條;秒數本身由 Discord 的時間戳自己跳。 */
const TICK_MS = 10_000;
/** 畫面上面被多少則聊天蓋過就重貼到最下面。 */
const BURIED = 6;
const IMAGE_TRIES = 4;
const RETRY_MS = 500;
/** 畫面貼不出去時隔多久再貼、最多連續試幾次。 */
const REPOST_MS = 2_000;
const REPOST_TRIES = 5;

type Tokened = ButtonInteraction | ModalSubmitInteraction | ChatInputCommandInteraction;

interface Seat {
  via: Tokened;
  at: number;
  /** 目前掛在這個人畫面上的秘密答案,換題時收掉。 */
  secret: { readonly via: Tokened; readonly messageId: string } | null;
}

interface Question {
  readonly person: Person;
  readonly art: Awaited<ReturnType<typeof loadArt>>;
}

/** 一張答案卡要畫的東西。 */
interface Reveal {
  readonly outcome: Outcome;
  readonly art: Question['art'];
  readonly look: LookId;
}

interface Room {
  readonly id: string;
  readonly channel: GuildTextBasedChannel;
  /** 開場時讀到的題庫。檔案中途被改或讀不到,都不影響這一場。 */
  readonly people: readonly Person[];
  readonly game: GuessGame;
  readonly seats: Map<string, Seat>;
  /** 第幾個畫面:等人是 0,每換一題加一,排名再加一。決定用哪一款樣式。 */
  step: number;
  deck: Deck | null;
  question: Question | null;
  /** 下一題先抓好圖,換題才不用等。 */
  upcoming: Promise<Question | null> | null;
  secret: Promise<Buffer> | null;
  /** 換題的過程要等圖,這段時間不接受第二次換題。 */
  switching: boolean;
  panel: Message | null;
  /** 連續幾次沒貼成功。 */
  misses: number;
  /** 畫面貼出後又來了幾則聊天。 */
  buried: number;
  missing: Set<string>;
  timer: NodeJS.Timeout | null;
  ticker: NodeJS.Timeout | null;
  drawing: Promise<void> | null;
  again: boolean;
  /** 正在換到新的一則訊息:這段時間不重畫,免得新題畫到舊訊息上。 */
  moving: boolean;
  /** 收場了:之後任何重畫都不算。 */
  closed: boolean;
  bottom: boolean;
  ping: boolean;
}

export interface GuessDeps {
  readonly log: Logger;
  readonly pool?: PoolFile;
  readonly now?: () => number;
  /** 公布畫面停多久;測試用短的。 */
  readonly revealMs?: number;
}

const YES = /^(是|是的|對|對啊|沒錯|yes|y)[\s!！。.~～]*$/i;
const NO = /^(不是|不對|否|沒有|no|n)[\s!！。.~～]*$/i;

/** 頻道裡打「是 / 不是」也算回答。其他聊天回 null。 */
export function voteFromText(text: string): boolean | null {
  const trimmed = text.trim();
  if (YES.test(trimmed)) return true;
  return NO.test(trimmed) ? false : null;
}

export class GuessCommands {
  readonly #log: Logger;
  readonly #pool: PoolFile;
  readonly #now: () => number;
  readonly #revealMs: number;
  readonly #rooms = new Map<string, Room>();
  /** 頻道上次用的設定,下一場直接沿用。 */
  readonly #remembered = new Map<string, Settings>();
  #count = 0;

  constructor(deps: GuessDeps) {
    this.#log = deps.log.child({ component: 'guess' });
    this.#pool = deps.pool ?? new PoolFile();
    this.#now = deps.now ?? Date.now;
    this.#revealMs = deps.revealMs ?? REVEAL_MS;
  }

  handles(commandName: string): boolean {
    return commandName === GUESS_COMMAND.name;
  }

  handlesComponent(id: string): boolean {
    return id.startsWith(GUESS_PREFIX);
  }

  destroyAll(): void {
    for (const room of this.#rooms.values()) this.#stopTimers(room);
    this.#rooms.clear();
  }

  // ── 三個入口 ──────────────────────────────────────────────────────────

  async handleSlash(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.inCachedGuild() || !interaction.channel) {
      await whisper(interaction, '猜人名只能在伺服器的頻道裡玩。');
      return;
    }
    const running = this.#rooms.get(interaction.channelId);
    if (running) {
      const mayEnd =
        running.game.hostId === interaction.user.id ||
        interaction.memberPermissions.has(PermissionFlagsBits.ManageMessages);
      await whisper(
        interaction,
        '這個頻道已經有一場猜人名了。',
        mayEnd ? [confirmRow('end', running.id)] : [],
      );
      return;
    }
    await this.#open(interaction, interaction.member, interaction.channel);
  }

  async handleComponent(interaction: MessageComponentInteraction): Promise<void> {
    if (!interaction.inCachedGuild()) return;
    const parsed = parseId(interaction.customId);
    if (!parsed) return;
    if (parsed.action === 'again' && interaction.isButton() && interaction.channel) {
      if (this.#rooms.has(interaction.channelId)) {
        await whisper(interaction, '這個頻道已經開了新的一場。');
        return;
      }
      await this.#open(interaction, interaction.member, interaction.channel);
      return;
    }
    const room = this.#find(interaction.channelId, parsed);
    if (!room) {
      await whisper(interaction, '這場已經結束了，用 /guess 可以再開一場。');
      return;
    }
    if (interaction.isStringSelectMenu()) {
      // 按了開始、還在等第一張圖時,牌堆已經照舊設定排好了。
      if (
        room.game.hostId !== interaction.user.id ||
        room.game.stage !== 'lobby' ||
        room.switching
      ) {
        await whisper(interaction, '現在不能改設定。');
        return;
      }
      room.game.settings = applySetting(room.game.settings, parsed.action, interaction.values);
      await interaction.update({
        flags: MessageFlags.IsComponentsV2,
        components: settingsPanel(room.id, room.game.settings, room.people),
      });
      this.#refresh(room);
      return;
    }
    if (interaction.isButton()) await this.#press(room, parsed, interaction, interaction.member);
  }

  async handleModal(interaction: ModalSubmitInteraction): Promise<void> {
    const parsed = parseId(interaction.customId);
    const room = parsed ? this.#find(interaction.channelId ?? '', parsed) : null;
    if (!parsed || !room) {
      await whisper(interaction, '這場已經結束了。');
      return;
    }
    const text = interaction.fields.getTextInputValue(ANSWER_FIELD).replace(/\s+/g, ' ').trim();
    if (text === '') {
      await whisper(interaction, '沒有輸入內容，再按一次「輸入」。');
      return;
    }
    const result = room.game.submit(interaction.user.id, parsed.seq, text, this.#now());
    if (result === 'closed' || result === 'not-you') {
      await whisper(interaction, '這一題已經結束了，這次輸入不算。');
      return;
    }
    // 勝負已經定了:後續先排好再等 Discord 回應,回應失敗也不能讓整場停住。
    const acked = this.#acked(interaction.deferUpdate());
    if (room.game.stage === 'reveal') this.#revealed(room);
    else {
      this.#arm(room);
      // 有新的提問,畫面要在最下面,其他人才看得到要回答什麼。
      this.#refresh(room, { bottom: true });
    }
    if (await acked) this.#touch(room, interaction);
  }

  /** gateway 對每則聊天訊息都會叫;只關心正在玩的頻道。 */
  onMessage(message: Message): void {
    const room = this.#rooms.get(message.channelId);
    if (!room) return;
    room.buried += 1;
    room.game.stir(message.author.id);
    const yes = voteFromText(message.content);
    if (yes !== null && room.game.vote(message.author.id, yes)) this.#refresh(room);
  }

  // ── 按鈕 ─────────────────────────────────────────────────────────────

  async #press(
    room: Room,
    { action, seq, entry }: ParsedId,
    interaction: ButtonInteraction<'cached'>,
    member: GuildMember,
  ): Promise<void> {
    const { game } = room;
    const id = interaction.user.id;

    if (action === 'join') {
      const result = game.join(profileOf(member));
      if (result === 'ok') {
        const acked = this.#acked(interaction.deferUpdate());
        this.#refresh(room);
        if (await acked) this.#touch(room, interaction);
        return;
      }
      await whisper(
        interaction,
        {
          already: '你已經在裡面了。',
          full: `最多 ${MAX_PLAYERS} 個人，已經滿了。`,
          started: '已經開始了，等下一場。',
        }[result],
      );
      return;
    }

    if (action === 'end') {
      if (
        game.hostId !== id &&
        !interaction.memberPermissions.has(PermissionFlagsBits.ManageMessages)
      ) {
        await whisper(interaction, '只有房主或管理員可以結束這場。');
        return;
      }
      const acked = this.#acked(interaction.update({ content: '已結束這場。', components: [] }));
      await this.#abandon(room, 'stopped', '這場猜人名被提前結束了。');
      await acked;
      return;
    }

    if (!game.player(id)) {
      await whisper(interaction, '你不在這一場，等下一場再加入。');
      return;
    }

    game.stir(id);
    switch (action) {
      case 'settings':
        if (game.hostId !== id) {
          await whisper(interaction, '只有房主可以改設定。');
          return;
        }
        await interaction.reply({
          flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
          components: settingsPanel(room.id, game.settings, room.people),
        });
        return;

      case 'start':
        if (game.hostId !== id) {
          await whisper(interaction, '等房主按開始。');
          return;
        }
        await interaction.deferUpdate();
        this.#touch(room, interaction);
        if (!(await this.#start(room))) {
          await whisper(interaction, nothingToDraw(room.people, game.settings));
        }
        return;

      case 'input':
        if (game.turn?.seq !== seq || game.stage !== 'asking') {
          await whisper(interaction, '這一題已經結束了。');
        } else if (game.turn.playerId !== id) {
          await whisper(interaction, '還沒輪到你。被問到時按「是」或「不是」。');
        } else {
          // 開輸入框必須是第一個回應,這裡之前不能有任何 await。
          await interaction.showModal(answerModal(room.id, seq));
        }
        return;

      case 'yes':
      case 'no': {
        if (game.turn?.playerId === id) {
          await whisper(interaction, '這題是你要猜，等其他人回答。');
          return;
        }
        await interaction.deferUpdate();
        this.#touch(room, interaction);
        if (game.turn?.seq === seq && game.vote(id, action === 'yes', entry)) this.#refresh(room);
        return;
      }

      case 'show':
        await this.#show(room, interaction);
        return;

      case 'pass':
        if (!game.canPass(id, seq)) {
          await whisper(
            interaction,
            game.turn?.playerId === id ? '不能再 PASS 了。' : '還沒輪到你。',
          );
          return;
        }
        await interaction.deferUpdate();
        this.#touch(room, interaction);
        await this.#pass(room, id, seq);
        return;

      case 'skip': {
        if (game.turn?.playerId === id) {
          await whisper(interaction, '這是你的回合，想跳過請按「棄權」。');
          return;
        }
        const result = game.voteSkip(id, seq, this.#now());
        const acked = this.#acked(interaction.deferUpdate());
        if (result === 'skipped') this.#revealed(room);
        else if (result === 'counted') this.#refresh(room);
        if (await acked) this.#touch(room, interaction);
        return;
      }

      case 'forfeit':
        if (game.turn?.playerId !== id || game.turn.seq !== seq) {
          await whisper(interaction, '還沒輪到你。');
          return;
        }
        await whisper(interaction, '確定要棄權嗎？這一題 0 分，換下一位。', [
          confirmRow('forfeit-yes', room.id, seq),
        ]);
        return;

      case 'forfeit-yes': {
        const done = game.forfeit(id, seq, this.#now());
        if (done) this.#revealed(room);
        await this.#acked(
          interaction.update({
            content: done ? '已棄權。' : '這一題已經結束了。',
            components: [],
          }),
        );
        return;
      }

      case 'leave':
        if (game.stage === 'lobby') {
          await interaction.deferUpdate();
          await this.#leave(room, id);
          return;
        }
        await whisper(interaction, '確定要退出這場嗎？退出後不能再加入，分數會保留在排名裡。', [
          confirmRow('leave-yes', room.id),
        ]);
        return;

      case 'leave-yes':
        await interaction.update({ content: '你已退出這場。', components: [] });
        await this.#leave(room, id);
        return;

      case 'next':
        await interaction.deferUpdate();
        this.#touch(room, interaction);
        await this.#next(room);
        return;

      default:
        await whisper(interaction, '這個按鈕現在不能用。');
    }
  }

  // ── 流程 ─────────────────────────────────────────────────────────────

  async #open(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    member: GuildMember,
    channel: GuildTextBasedChannel,
  ): Promise<void> {
    const me = channel.guild.members.me;
    const needed = [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.AttachFiles,
      channel.isThread()
        ? PermissionFlagsBits.SendMessagesInThreads
        : PermissionFlagsBits.SendMessages,
    ];
    if (!me || !channel.permissionsFor(me).has(needed)) {
      await whisper(interaction, '我在這個頻道沒有「傳送訊息」和「附加檔案」的權限，請換個頻道。');
      return;
    }
    let people: readonly Person[];
    try {
      people = this.#pool.load();
      if (people.length === 0) throw new Error('題庫是空的');
    } catch (err) {
      this.#log.error('題庫讀不到', { error: String(err) });
      await whisper(interaction, '題庫讀不到，現在不能玩。');
      return;
    }

    this.#count += 1;
    const room: Room = {
      id: `${this.#now().toString(36)}${this.#count}`,
      channel,
      people,
      game: new GuessGame(profileOf(member), this.#remembered.get(channel.id) ?? DEFAULT_SETTINGS),
      seats: new Map(),
      step: 0,
      deck: null,
      question: null,
      upcoming: null,
      secret: null,
      switching: false,
      panel: null,
      misses: 0,
      buried: 0,
      missing: new Set(),
      timer: null,
      ticker: null,
      drawing: null,
      again: false,
      moving: false,
      closed: false,
      bottom: false,
      ping: false,
    };
    // 先佔住頻道再等任何東西,兩個人同時開才不會變成兩場。
    this.#rooms.set(channel.id, room);
    room.timer = this.#later(LOBBY_MS, () =>
      this.#abandon(room, 'expired', '太久沒有開始，這場先收掉了。'),
    );
    this.#touch(room, interaction);
    try {
      if (interaction.isButton()) {
        await interaction.update({ components: [] });
      } else {
        await interaction.deferReply();
        room.panel = await interaction.fetchReply();
      }
    } catch (err) {
      this.#stopTimers(room);
      room.closed = true;
      this.#release(room);
      throw err;
    }
    this.#refresh(room);
  }

  /** 只有「抽不到題」回 false;重複按、已經關掉的都不用再跟房主說什麼。 */
  async #start(room: Room): Promise<boolean> {
    if (room.game.stage !== 'lobby' || room.switching) return true;
    room.switching = true;
    try {
      const { settings } = room.game;
      this.#remembered.set(room.channel.id, settings);
      // 自訂是房主親手勾的,每個勾選都該一樣常出現。
      room.deck = new Deck(
        questionsFor(room.people, settings),
        groupsOf(settings),
        settings.pack === 'custom' ? null : GROUP_SHARE,
      );
      const question = await this.#take(room);
      if (room.closed) return true;
      if (!question) {
        this.#log.warn('猜人名抽不到題', { pack: settings.pack, depth: settings.depth });
        return false;
      }
      if (!room.game.start(question.person, this.#now())) {
        this.#log.warn('猜人名開不起來', { players: room.game.players.length });
        return true;
      }
      this.#log.info('猜人名開始', {
        channel_id: room.channel.id,
        players: room.game.players.length,
        pack: settings.pack,
        depth: settings.depth,
      });
      await this.#turnStarted(room, question);
      return true;
    } finally {
      room.switching = false;
    }
  }

  async #pass(room: Room, id: string, seq: number): Promise<void> {
    if (room.switching) return;
    room.switching = true;
    try {
      const question = await this.#take(room);
      if (!question || room.closed) return;
      const skipped = room.game.pass(id, seq, question.person, this.#now());
      if (!skipped) {
        // 等圖的時候這題剛好結束了,把題目還回去給下一位。
        room.upcoming = Promise.resolve(question);
        return;
      }
      await this.#turnStarted(room, question, skipped);
    } finally {
      room.switching = false;
    }
  }

  async #next(room: Room): Promise<void> {
    const { game } = room;
    if (game.stage !== 'reveal' || room.closed) return;
    if (room.switching) {
      // 上一次換題還沒收尾(等圖很慢)。計時器只有一次,直接放棄的話就再也不會往下走。
      this.#stopTimers(room);
      room.timer = this.#later(RETRY_MS, () => this.#next(room));
      return;
    }
    room.switching = true;
    try {
      const question = game.upcoming() ? await this.#take(room) : null;
      if (room.closed) return;
      // 等圖的時候可能有人退出,輪到誰以現在為準。
      game.next(question?.person ?? null, this.#now());
      if (question && game.turn) {
        await this.#turnStarted(room, question);
        return;
      }
      await this.#finish(room);
    } finally {
      room.switching = false;
    }
  }

  async #turnStarted(room: Room, question: Question, skipped?: Outcome): Promise<void> {
    const { turn } = room.game;
    if (!turn) return;
    // 新題的狀態與計時全部先換好,才去等 Discord。等待的時候這題可能已經到期、
    // 有人退出或整場被結束,那邊排好的計時器不能再被這裡蓋掉。
    this.#clearSecrets(room);
    const old = { art: room.question?.art ?? null, look: lookOf(room) };
    room.step += 1;
    room.question = question;
    room.secret = secretCard(room.game, turn, question.art, lookOf(room));
    // 先掛一個處理器:沒有人按「看答案」之前畫圖就失敗的話,不該變成 unhandled rejection。
    room.secret.catch((err: unknown) => this.#log.warn('答案卡畫不出來', { error: String(err) }));
    room.upcoming = this.#prepare(room);
    room.missing.clear();
    room.ping = true;
    this.#arm(room);
    // 不等推送:Discord 很慢的時候,不該連換題也一起卡住。
    void this.#deliver(room, turn).catch((err: unknown) =>
      this.#log.warn('答案推送失敗', { error: String(err) }),
    );
    await this.#retirePanel(room, skipped && { outcome: skipped, ...old });
    this.#refresh(room);
  }

  #revealed(room: Room): void {
    this.#stopTimers(room);
    this.#clearSecrets(room);
    room.missing.clear();
    room.timer = this.#later(this.#revealMs, () => this.#next(room));
    this.#refresh(room, { bottom: true });
  }

  async #finish(room: Room): Promise<void> {
    this.#stopTimers(room);
    await this.#retirePanel(room);
    // 等畫面的時候可能已經被提前結束。
    if (room.closed) return;
    this.#release(room);
    room.step += 1;
    this.#refresh(room);
    this.#log.info('猜人名結束', { channel_id: room.channel.id });
  }

  async #leave(room: Room, id: string): Promise<void> {
    const { game } = room;
    const wasAsking = game.stage === 'asking';
    if (!game.leave(id, this.#now())) return;
    // 退出的人也要收掉答案,而且要趁還找得到那則訊息的時候。
    const seat = room.seats.get(id);
    if (seat) this.#dropSecret(seat);
    room.seats.delete(id);
    room.missing.delete(id);
    if (game.stage === 'over') {
      await this.#abandon(room, 'deserted', '大家都離開了，這場先收掉了。');
      return;
    }
    if (wasAsking && game.stage === 'reveal') this.#revealed(room);
    else this.#refresh(room);
  }

  /** 讓出頻道。頻道可能已經換成別人開的新場,那就不能動。 */
  #release(room: Room): void {
    if (this.#rooms.get(room.channel.id) === room) this.#rooms.delete(room.channel.id);
  }

  /** 不經過排名直接收場。 */
  async #abandon(room: Room, why: ClosedWhy, reason: string): Promise<void> {
    this.#stopTimers(room);
    this.#release(room);
    room.game.stage = 'over';
    room.closed = true;
    this.#log.info('猜人名提前收場', { channel_id: room.channel.id, reason });
    this.#clearSecrets(room);
    await this.#settled(room);
    // 先換文字、拿掉按鈕,再補圖:畫圖或上傳失敗時,頻道裡的人至少知道已經收場。
    // 換題的空窗沒有「目前的畫面」,或畫面被人刪了,就另外貼一則。
    const body = { content: reason, components: [] };
    const old = room.panel;
    const edited = await old?.edit({ ...body, attachments: [] }).then(
      () => true,
      () => false,
    );
    try {
      const notice = old && edited ? old : await room.channel.send(body);
      const card = await closedCard(room.game, why, lookOf(room));
      await notice.edit({ files: [new AttachmentBuilder(card, { name: CARD_NAME })] });
    } catch (err) {
      this.#log.warn('收場畫面貼不出來', { error: String(err) });
    }
  }

  // ── 計時 ─────────────────────────────────────────────────────────────

  #later(ms: number, run: () => Promise<void> | void): NodeJS.Timeout {
    const timer = setTimeout(() => {
      Promise.resolve(run()).catch((err: unknown) =>
        this.#log.error('猜人名計時器出錯', { error: String(err) }),
      );
    }, ms);
    timer.unref();
    return timer;
  }

  /** 等 Discord 收下回應。失敗只記下來:走到這裡時遊戲狀態已經改了,不能中斷。 */
  async #acked(response: Promise<unknown>): Promise<boolean> {
    try {
      await response;
      return true;
    } catch (err) {
      this.#log.warn('互動回應失敗', { error: String(err) });
      return false;
    }
  }

  #stopTimers(room: Room): void {
    if (room.timer) clearTimeout(room.timer);
    if (room.ticker) clearInterval(room.ticker);
    room.timer = null;
    room.ticker = null;
  }

  #arm(room: Room): void {
    this.#stopTimers(room);
    const { turn, settings } = room.game;
    if (!turn) return;
    room.timer = this.#later(Math.max(0, turn.dueAt - this.#now()) + 50, () => {
      if (room.game.expire(this.#now())) this.#revealed(room);
      else if (room.game.stage === 'asking') this.#arm(room);
    });
    if (settings.limit.kind === 'time') {
      room.ticker = setInterval(() => this.#refresh(room), TICK_MS);
      room.ticker.unref();
    }
  }

  // ── 題目 ─────────────────────────────────────────────────────────────

  /** 抽一題並抓圖;圖抓不到就換一個人,連續失敗才用沒有圖的。 */
  async #prepare(room: Room): Promise<Question | null> {
    let last: Person | null = null;
    for (let i = 0; i < IMAGE_TRIES; i += 1) {
      last = room.deck?.draw() ?? null;
      if (!last) return null;
      const art = await loadArt(last.imageUrl);
      if (art) return { person: last, art };
      // 最後一個會直接拿來出題,名字不能進 log。
      if (i < IMAGE_TRIES - 1) this.#log.warn('題目圖片抓不到,換一題', { person: last.name });
    }
    return last ? { person: last, art: null } : null;
  }

  async #take(room: Room): Promise<Question | null> {
    const question = await (room.upcoming ?? this.#prepare(room));
    room.upcoming = null;
    return question;
  }

  // ── 秘密答案 ───────────────────────────────────────────────────────────

  #touch(room: Room, via: Tokened): void {
    const seat = room.seats.get(via.user.id);
    if (seat) {
      seat.via = via;
      seat.at = this.#now();
    } else {
      room.seats.set(via.user.id, { via, at: this.#now(), secret: null });
    }
  }

  async #secretPayload(room: Room): Promise<{ content: string; files: AttachmentBuilder[] }> {
    const person = room.game.turn?.person;
    const content = person ? `答案是 **${personLabel(person)}**，別說出來！` : '';
    const card = await room.secret;
    return { content, files: card ? [new AttachmentBuilder(card, { name: CARD_NAME })] : [] };
  }

  /** 把答案推給所有不用猜的人。推不到的記下來,畫面會請他們自己按。 */
  async #deliver(room: Room, turn: Turn): Promise<void> {
    const payload = await this.#secretPayload(room).catch(() => null);
    if (!this.#asking(room, turn)) return;
    await Promise.all(
      room.game.active
        .filter((p) => p.id !== turn.playerId)
        .map(async (p) => {
          const seat = room.seats.get(p.id);
          try {
            if (!payload || !seat || this.#now() - seat.at > TOKEN_MS) throw new Error('expired');
            const { via } = seat;
            const sent = await via.followUp({ ...payload, flags: MessageFlags.Ephemeral });
            // 送出的途中已經換題:這張是舊答案,立刻收掉。
            const seated = room.seats.get(p.id) === seat;
            if (seated && this.#asking(room, turn)) this.#keepSecret(seat, via, sent.id);
            else await via.deleteReply(sent.id);
          } catch {
            if (room.game.player(p.id) && this.#asking(room, turn)) room.missing.add(p.id);
          }
        }),
    );
    if (room.missing.size > 0) this.#refresh(room);
  }

  async #show(room: Room, interaction: ButtonInteraction): Promise<void> {
    const { game } = room;
    const id = interaction.user.id;
    const turn = game.turn;
    if (game.stage !== 'asking' || !turn) {
      await whisper(interaction, '這一題已經結束了。');
      return;
    }
    if (turn.playerId === id) {
      await whisper(interaction, '這題是你要猜，不能看答案！');
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    this.#touch(room, interaction);
    const payload = await this.#secretPayload(room);
    const over = '這一題已經結束了。';
    if (!this.#asking(room, turn)) {
      await interaction.editReply(over);
      return;
    }
    const sent = await interaction.editReply(payload);
    const seat = room.seats.get(id);
    if (!seat || !this.#asking(room, turn)) {
      await interaction.editReply({ content: over, files: [], attachments: [] });
      return;
    }
    this.#keepSecret(seat, interaction, sent.id);
    if (room.missing.delete(id)) this.#refresh(room);
  }

  #asking(room: Room, turn: Turn): boolean {
    return !room.closed && room.game.stage === 'asking' && room.game.turn?.seq === turn.seq;
  }

  /** 每個人畫面上只留一則答案:重按「看答案」時收掉前一則。 */
  #keepSecret(seat: Seat, via: Tokened, messageId: string): void {
    this.#dropSecret(seat);
    seat.secret = { via, messageId };
  }

  /** 收不掉(token 過期)就算了。 */
  #dropSecret(seat: Seat): void {
    const old = seat.secret;
    seat.secret = null;
    if (old) void old.via.deleteReply(old.messageId).catch(() => undefined);
  }

  /** 收掉上一題的答案,免得和新的混在一起。 */
  #clearSecrets(room: Room): void {
    for (const seat of room.seats.values()) this.#dropSecret(seat);
  }

  // ── 畫面 ─────────────────────────────────────────────────────────────

  /**
   * 重畫。畫到一半又有人按,只會在畫完後補一次 —— 不排隊,
   * 所以連按十下也只多畫一張,不會撞到 Discord 的頻率限制。
   */
  #refresh(room: Room, options: { readonly bottom?: boolean } = {}): void {
    if (room.closed || room.moving) return;
    if (options.bottom) room.bottom = true;
    if (room.drawing) {
      room.again = true;
      return;
    }
    room.drawing = this.#draw(room)
      .catch((err: unknown) => {
        this.#log.error('猜人名畫面更新失敗', { error: String(err) });
        // 頻道裡沒有畫面就沒有按鈕可按,不能等下一次有人動作才補。
        if (!room.panel && room.misses < REPOST_TRIES) {
          room.misses += 1;
          this.#later(REPOST_MS, () => this.#refresh(room));
        }
      })
      .finally(() => {
        room.drawing = null;
        if (room.again) {
          room.again = false;
          this.#refresh(room);
        }
      });
  }

  async #draw(room: Room): Promise<void> {
    const view = await this.#view(room);
    if (!view) return;
    const move = room.panel === null || (room.bottom && room.buried > 0) || room.buried >= BURIED;
    room.bottom = false;
    const files = [new AttachmentBuilder(view.card, { name: CARD_NAME })];
    const body = { content: view.content, components: view.rows, files };

    if (!move && room.panel) {
      try {
        await room.panel.edit({ ...body, attachments: [], allowedMentions: { parse: [] } });
        return;
      } catch (err) {
        // 10008 = 訊息被人刪了,重貼一張就好。
        if (!(err instanceof DiscordAPIError) || err.code !== 10008) throw err;
        room.panel = null;
      }
    }
    const old = room.panel;
    const guesser = room.game.turn?.playerId;
    const ping = room.ping && guesser ? { users: [guesser] } : { parse: [] };
    room.buried = 0;
    room.panel = await room.channel.send({ ...body, allowedMentions: ping });
    room.ping = false;
    room.misses = 0;
    await old?.delete().catch(() => undefined);
  }

  async #view(room: Room): Promise<{ content: string; card: Buffer; rows: Row[] } | null> {
    const { game } = room;
    const look = lookOf(room);
    if (game.stage === 'lobby') {
      return { content: '', card: await lobbyCard(game, look), rows: lobbyRows(room.id, game) };
    }
    if (game.stage === 'asking' && game.turn) {
      const { turn } = game;
      const lines = [`<@${turn.playerId}> 輪到你猜！`];
      if (game.settings.limit.kind === 'time') {
        lines[0] += ` <t:${Math.floor(turn.dueAt / 1000)}:R> 時間到`;
      }
      if (room.missing.size > 0) {
        const names = [...room.missing].map((id) => `<@${id}>`).join(' ');
        lines.push(`${names} 請按「看答案」，你還沒收到這題的答案`);
      }
      return {
        content: lines.join('\n'),
        card: await turnCard(game, turn, this.#now(), look),
        rows: turnRows(room.id, game, turn),
      };
    }
    if (game.stage === 'reveal' && game.outcome) {
      const { outcome } = game;
      return {
        content: `答案是 **${personLabel(outcome.person)}**`,
        card: await revealCard(game, outcome, room.question?.art ?? null, look),
        rows: revealRows(room.id, game.upcoming() === null),
      };
    }
    if (game.stage === 'over') {
      return { content: '', card: await resultCard(game, look), rows: overRows(room.id) };
    }
    return null;
  }

  /** 等畫到一半的那張畫完,而且不再補畫。 */
  async #settled(room: Room): Promise<void> {
    while (room.drawing) {
      room.again = false;
      await room.drawing;
    }
  }

  /**
   * 目前的訊息留在頻道當紀錄,接下來會貼新的一則。
   * PASS 掉的那一題要換成答案卡;其餘只拿掉按鈕。
   */
  async #retirePanel(room: Room, passed?: Reveal): Promise<void> {
    room.moving = true;
    try {
      await this.#settled(room);
      // 已經收場的話,這則訊息要留給收場說明用。
      if (room.closed) return;
      const old = room.panel;
      room.panel = null;
      if (passed) await this.#showPassed(room, old, passed);
      else void old?.edit({ components: [] }).catch(() => undefined);
    } catch (err) {
      this.#log.warn('PASS 的答案卡貼不出來', { error: String(err) });
    } finally {
      room.moving = false;
    }
  }

  /** 答案卡要緊接在新題目上面:原本的訊息被聊天蓋過、被刪掉或改不動就重貼。 */
  async #showPassed(
    room: Room,
    old: Message | null,
    { outcome, art, look }: Reveal,
  ): Promise<void> {
    const body = {
      content: `<@${outcome.playerId}> 用了 PASS，答案是 **${personLabel(outcome.person)}**`,
      components: [],
      files: [
        new AttachmentBuilder(await revealCard(room.game, outcome, art, look), { name: CARD_NAME }),
      ],
      allowedMentions: { parse: [] },
    };
    if (old && room.buried === 0) {
      try {
        await old.edit({ ...body, attachments: [] });
        return;
      } catch (err) {
        this.#log.warn('PASS 的答案卡改貼新的一則', { error: String(err) });
      }
    }
    await room.channel.send(body);
    await old?.delete().catch(() => undefined);
  }

  #find(channelId: string, parsed: ParsedId): Room | null {
    const room = this.#rooms.get(channelId);
    return room?.id === parsed.game ? room : null;
  }
}

const lookOf = (room: Room): LookId => lookFor(room.id, room.step);

function profileOf(member: GuildMember): Profile {
  return {
    id: member.id,
    name: member.displayName,
    avatarUrl: member.displayAvatarURL({ extension: 'png', size: 256 }),
  };
}

type Repliable = ChatInputCommandInteraction | MessageComponentInteraction | ModalSubmitInteraction;

/** 只有按的人看得到的一句話。 */
async function whisper(
  interaction: Repliable,
  content: string,
  components: readonly Row[] = [],
): Promise<void> {
  const body = { content, components, flags: MessageFlags.Ephemeral } as const;
  // 已經回應過(例如 deferUpdate)的互動不能再 reply。
  await (interaction.deferred || interaction.replied
    ? interaction.followUp(body)
    : interaction.reply(body));
}
