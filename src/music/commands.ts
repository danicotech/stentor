// 音樂指令:slash、`!` 前綴、面板按鈕三個入口,同一套處理。
//
// 為什麼不走 dispatcher 那條路:dispatcher 的互動抽象刻意不認識 discord.js
// (為了可測),但進語音頻道需要 guild.voiceAdapterCreator、點歌人的語音狀態、
// 以及貼圖片附件 —— 全部是 discord.js 的東西。音樂模組因此在 gateway 就被攔下來,
// 不經過路由表;它也不會回 RenderResult,因為它的狀態就在這個 process 裡。

import {
  ApplicationCommandOptionType,
  MessageFlags,
  type APIActionRowComponent,
  type APIComponentInMessageActionRow,
  type APIEmbed,
  type AttachmentBuilder,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Message,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
  type RESTPostAPIApplicationCommandsJSONBody,
  type VoiceBasedChannel,
} from 'discord.js';

import type { Logger } from '../shared/log.ts';
import { CARD_CHOICES, cardChoiceLabel, isCardChoice } from './card.ts';
import {
  COMPONENT_PREFIX,
  parseComponentId,
  parseVolumeValue,
  queueComponents,
  type ButtonAction,
  type QueueComponent,
} from './components.ts';
import {
  COLOR,
  errorEmbed,
  infoEmbed,
  leftoverEmbed,
  loopLabel,
  queueEmbed,
  queuedEmbed,
} from './embeds.ts';
import { MusicError, type MusicManager } from './manager.ts';
import { noticePayload, panelPayload, type PanelPayload } from './panel.ts';
import { PLAYLIST_COMMAND, type PlaylistCommands } from './playlists.ts';
import type { GuildSession } from './session.ts';
import { VOLUME_MAX, VOLUME_MIN, VOLUME_STEP, type LoopMode, type Requester } from './types.ts';
import { YtDlpError } from './ytdlp.ts';

/** 前綴指令的觸發字元。 */
export const PREFIX = '!';

type CommandName =
  | 'play'
  | 'skip'
  | 'prev'
  | 'pause'
  | 'stop'
  | 'restart'
  | 'clear'
  | 'queue'
  | 'volume'
  | 'shuffle'
  | 'loop'
  | 'np'
  | 'card'
  | 'help'
  | 'playlist';

/** 會動到播放狀態、因此要檢查權限的那些。 */
type ControlName = Exclude<CommandName, 'play' | 'queue' | 'np' | 'card' | 'help' | 'playlist'>;

const ALIASES: Readonly<Record<string, CommandName>> = {
  p: 'play',
  play: 'play',
  s: 'skip',
  skip: 'skip',
  next: 'skip',
  prev: 'prev',
  back: 'prev',
  previous: 'prev',
  pause: 'pause',
  resume: 'pause',
  unpause: 'pause',
  stop: 'stop',
  leave: 'stop',
  dc: 'stop',
  q: 'queue',
  queue: 'queue',
  vol: 'volume',
  volume: 'volume',
  v: 'volume',
  shuffle: 'shuffle',
  loop: 'loop',
  repeat: 'loop',
  np: 'np',
  now: 'np',
  card: 'card',
  n: 'skip',
  b: 'prev',
  ps: 'pause',
  r: 'pause',
  st: 'stop',
  x: 'stop',
  clear: 'clear',
  c: 'clear',
  restart: 'restart',
  replay: 'restart',
  again: 'restart',
  help: 'help',
  h: 'help',
  music: 'help',
  pl: 'playlist',
  playlist: 'playlist',
  mylist: 'playlist',
};

export const MUSIC_COMMAND_NAMES: ReadonlySet<string> = new Set<CommandName>([
  'play',
  'skip',
  'prev',
  'pause',
  'stop',
  'restart',
  'clear',
  'queue',
  'volume',
  'shuffle',
  'loop',
  'np',
  'card',
  'help',
  'playlist',
]);

export function musicCommands(): readonly RESTPostAPIApplicationCommandsJSONBody[] {
  return [
    {
      name: 'play',
      description: '播 YouTube:貼網址、播放清單或關鍵字;不帶參數 = 繼續上次的',
      options: [
        {
          name: 'query',
          description: 'YouTube 網址或關鍵字;不給就接著上次的繼續播',
          type: ApplicationCommandOptionType.String,
          required: false,
        },
      ],
    },
    { name: 'skip', description: '下一首' },
    { name: 'prev', description: '上一首' },
    { name: 'pause', description: '暫停 / 繼續' },
    { name: 'stop', description: '停止並離開語音頻道' },
    { name: 'queue', description: '看佇列' },
    { name: 'np', description: '現在在播什麼' },
    { name: 'clear', description: '清空佇列(正在播的那首不動)' },
    { name: 'restart', description: '這一首從頭再播' },
    { name: 'help', description: '音樂指令一覽(含 ! 快速指令)' },
    PLAYLIST_COMMAND,
    {
      name: 'card',
      description: '這個伺服器的「正在播放」卡片樣板',
      options: [
        {
          name: 'style',
          description: '不給就顯示目前的樣板',
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: CARD_CHOICES.map((c) => ({ name: cardChoiceLabel(c), value: c })),
        },
      ],
    },
    {
      name: 'volume',
      description: `音量 ${VOLUME_MIN}–${VOLUME_MAX}(不給數字就顯示目前音量)`,
      options: [
        {
          name: 'level',
          description: '音量',
          type: ApplicationCommandOptionType.Integer,
          required: false,
          min_value: VOLUME_MIN,
          max_value: VOLUME_MAX,
        },
      ],
    },
    { name: 'shuffle', description: '打亂佇列' },
    {
      name: 'loop',
      description: '循環模式(不給就依序切換)',
      options: [
        {
          name: 'mode',
          description: '單曲 / 全部 / 關',
          type: ApplicationCommandOptionType.String,
          required: false,
          choices: [
            { name: '單曲循環', value: 'one' },
            { name: '全部循環', value: 'all' },
            { name: '不循環', value: 'off' },
          ],
        },
      ],
    },
  ];
}

type Rows = readonly APIActionRowComponent<APIComponentInMessageActionRow>[];

interface ReplyOptions {
  readonly ephemeral?: boolean;
  readonly components?: Rows;
  readonly files?: readonly AttachmentBuilder[];
}

/** slash 與訊息兩種來源共用的回覆介面。 */
export interface CommandContext {
  readonly member: GuildMember;
  readonly channelId: string;
  /** slash 的回覆可以只有本人看得到;`!` 前綴指令的回覆是一般訊息,做不到。 */
  readonly ephemeralCapable: boolean;
  /** 會花超過 3 秒的指令先叫這個卡位。 */
  defer(): Promise<void>;
  reply(embed: APIEmbed, options?: ReplyOptions): Promise<void>;
  /** 整則 Components V2 訊息(面板)。 */
  send(payload: PanelPayload, options?: { readonly ephemeral?: boolean }): Promise<void>;
}

/** 一次控制操作的結果:給使用者看的一句話,以及它該不該只有自己看得到。 */
interface Outcome {
  readonly text: string;
  readonly color?: number;
  /** true = 沒有改變任何狀態(例如「沒有上一首了」),只回給按的人看。 */
  readonly quiet?: boolean;
}

export interface MusicCommandsDeps {
  readonly manager: MusicManager;
  readonly playlists: PlaylistCommands;
  readonly log: Logger;
}

export class MusicCommands {
  readonly #manager: MusicManager;
  readonly #playlists: PlaylistCommands;
  readonly #log: Logger;

  constructor(deps: MusicCommandsDeps) {
    this.#manager = deps.manager;
    this.#playlists = deps.playlists;
    this.#log = deps.log.child({ component: 'music-commands' });
  }

  handles(commandName: string): boolean {
    return MUSIC_COMMAND_NAMES.has(commandName);
  }

  /** 面板按鈕 / 下拉選單的 custom_id 都以 `music:` 開頭。 */
  handlesComponent(customId: string): boolean {
    return customId.startsWith(COMPONENT_PREFIX);
  }

  async handleSlash(interaction: ChatInputCommandInteraction): Promise<void> {
    const member = interaction.member;
    if (!interaction.inCachedGuild() || !member || !('voice' in member)) {
      await interaction.reply({
        embeds: [errorEmbed('音樂指令只能在伺服器裡用。')],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const name = interaction.commandName as CommandName;
    const args: string[] = [];
    if (name === 'play') {
      const query = interaction.options.getString('query', false);
      if (query) args.push(query);
    }
    if (name === 'volume') {
      const level = interaction.options.getInteger('level', false);
      if (level !== null) args.push(String(level));
    }
    if (name === 'loop') {
      const mode = interaction.options.getString('mode', false);
      if (mode) args.push(mode);
    }
    if (name === 'card') {
      const style = interaction.options.getString('style', false);
      if (style) args.push(style);
    }
    if (name === 'playlist') {
      args.push(interaction.options.getSubcommand(true));
      const pname = interaction.options.getString('name', false);
      if (pname) args.push(pname);
      const url = interaction.options.getString('url', false);
      if (url) args.push(url);
      // 子指令各自的參數依「文字指令的順序」排進 args,run() 只認位置
      const sub = interaction.options.getSubcommand(true);
      const newName = interaction.options.getString('newname', false);
      if (newName) args.push(newName);
      const from = interaction.options.getInteger('from', false);
      if (from !== null) args.push(String(from));
      const to = interaction.options.getInteger('to', false);
      if (to !== null) args.push(String(to));
      const positions = interaction.options.getString('positions', false);
      if (positions) args.push(positions);
      const position = interaction.options.getInteger('position', false);
      const query = interaction.options.getString('query', false);
      if (sub === 'replace' && position !== null) args.push(String(position));
      if (query) args.push(query);
      if (sub !== 'replace' && position !== null) args.push(String(position));
    }

    const ctx: CommandContext = {
      member,
      channelId: interaction.channelId,
      ephemeralCapable: true,
      async defer() {
        if (!interaction.deferred && !interaction.replied) await interaction.deferReply();
      },
      async reply(embed, options) {
        const components = options?.components ?? [];
        const files = options?.files ?? [];
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({ embeds: [embed], components, files });
          return;
        }
        await interaction.reply({
          embeds: [embed],
          components,
          files,
          ...(options?.ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
        });
      },
      async send(payload, options) {
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({ ...payload, attachments: [] });
          return;
        }
        await interaction.reply({
          ...payload,
          flags: options?.ephemeral
            ? MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral
            : MessageFlags.IsComponentsV2,
        });
      },
    };

    await this.#execute(ctx, name, args);
  }

  /** `!p 晴天` 這類訊息。不是我們的指令就安靜略過(別的 bot 也可能用 `!`)。 */
  async handlePrefix(message: Message): Promise<void> {
    if (message.author.bot || !message.inGuild() || !message.member) return;
    const content = message.content.trim();
    if (!content.startsWith(PREFIX)) return;

    const [head = '', ...rest] = content.slice(PREFIX.length).split(/\s+/);
    const name = ALIASES[head.toLowerCase()];
    if (!name) return;
    const member = message.member;

    const ctx: CommandContext = {
      member,
      channelId: message.channelId,
      ephemeralCapable: false,
      async defer() {
        if ('sendTyping' in message.channel) await message.channel.sendTyping();
      },
      async reply(embed, options) {
        await message.reply({
          embeds: [embed],
          components: options?.components ?? [],
          files: options?.files ?? [],
          allowedMentions: { repliedUser: false },
        });
      },
      async send(payload) {
        await message.reply({ ...payload, allowedMentions: { repliedUser: false } });
      },
    };

    await this.#execute(ctx, name, rest);
  }

  /** 面板按鈕與佇列下拉選單。 */
  /** 歌單面板的彈窗(`music:plm:*`)。 */
  async handleModal(interaction: ModalSubmitInteraction): Promise<void> {
    if (!interaction.inCachedGuild() || !interaction.member) {
      await interaction.reply({
        embeds: [errorEmbed('歌單只能在伺服器裡用。')],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await this.#playlists.handleModal(interaction);
  }

  async handleComponent(interaction: MessageComponentInteraction): Promise<void> {
    const parsed = parseComponentId(interaction.customId);
    const member = interaction.member;
    if (!parsed || !interaction.inCachedGuild() || !member || !('voice' in member)) {
      await interaction.reply({
        embeds: [errorEmbed('這顆按鈕我不認得。')],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const session = this.#manager.get(interaction.guildId);
    if (parsed.kind === 'playlist') {
      // 歌單的元件不需要正在播放(清除確認就是),所以在 session 檢查之前處理。
      await this.#playlists.handleComponent(interaction, parsed, session);
      return;
    }
    if (!session) {
      // 舊面板:把按鈕拿掉,免得一直有人按。
      const notice = '這一輪播放已經結束了,再點一次歌就會有新的面板。';
      try {
        await interaction.update({ ...noticePayload(`👋 ${notice}`), attachments: [] });
      } catch {
        await interaction
          .reply({ embeds: [infoEmbed(notice)], flags: MessageFlags.Ephemeral })
          .catch(() => undefined);
      }
      return;
    }

    try {
      if (parsed.kind === 'queue') {
        await this.#queueComponent(interaction, session, member, parsed);
        return;
      }
      if (parsed.kind === 'volume') {
        await this.#volumeSelect(interaction, session, member);
        return;
      }
      await this.#button(interaction, session, member, parsed.action);
    } catch (err) {
      this.#log.error('面板操作失敗', {
        custom_id: interaction.customId,
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      });
      if (!interaction.replied && !interaction.deferred) {
        await interaction
          .reply({ embeds: [errorEmbed('這次沒成功,請再試一次。')], flags: MessageFlags.Ephemeral })
          .catch(() => undefined);
      }
    }
  }

  async #button(
    interaction: MessageComponentInteraction<'cached'>,
    session: GuildSession,
    member: GuildMember,
    action: ButtonAction,
  ): Promise<void> {
    if (action === 'queue') {
      await interaction.reply({ ...queuePayload(session, 1), flags: MessageFlags.Ephemeral });
      return;
    }
    if (action === 'save') {
      if (!interaction.isButton()) return;
      await this.#playlists.handleSave(interaction, session);
      return;
    }
    if (action === 'mylist') {
      if (!interaction.isButton()) return;
      await this.#playlists.handleMyList(interaction);
      return;
    }

    if (!this.#manager.canControl(session, member)) {
      await interaction.reply({
        embeds: [errorEmbed('只有點這首歌的人或管理員能操作。')],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    // 畫卡片(抓封面 + canvas)常常超過 Discord 的 3 秒期限,先卡位再做事。
    await interaction.deferUpdate();

    const name: ControlName = action === 'voldown' || action === 'volup' ? 'volume' : action;
    const args = action === 'voldown' ? ['-'] : action === 'volup' ? ['+'] : [];
    const outcome = this.#perform(session, member, name, args);

    if (name === 'stop') {
      // session 已經結束,面板由 panel.ts 的 ended 處理改成「已結束」。
      return;
    }
    if (outcome.quiet) {
      await interaction.followUp({
        embeds: [infoEmbed(outcome.text)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    session.note(outcome.text);
    const payload = await panelPayload(
      session,
      this.#manager.cardStyleOf(session.guildId),
      this.#log,
    );
    // deferUpdate 之後 editReply 編輯的就是這則面板。
    await interaction.editReply({ ...payload, attachments: [] });
  }

  async #volumeSelect(
    interaction: MessageComponentInteraction<'cached'>,
    session: GuildSession,
    member: GuildMember,
  ): Promise<void> {
    if (!interaction.isStringSelectMenu()) return;
    if (!this.#manager.canControl(session, member)) {
      await interaction.reply({
        embeds: [errorEmbed('只有點這首歌的人或管理員能操作。')],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const level = parseVolumeValue(interaction.values[0] ?? '');
    if (level === null) {
      await interaction.reply({
        embeds: [errorEmbed('音量值不合法。')],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.deferUpdate();
    const applied = session.setVolume(level);
    session.note(`🔊 ${member.displayName} 把音量調到 ${applied}`);
    const payload = await panelPayload(
      session,
      this.#manager.cardStyleOf(session.guildId),
      this.#log,
    );
    await interaction.editReply({ ...payload, attachments: [] });
  }

  /** 佇列檢視的翻頁與清除。清除要權限,翻頁不用(本來就只有自己看得到)。 */
  async #queueComponent(
    interaction: MessageComponentInteraction<'cached'>,
    session: GuildSession,
    member: GuildMember,
    parsed: QueueComponent,
  ): Promise<void> {
    let page = parsed.page || 1;
    switch (parsed.action) {
      case 'prev':
        page = parsed.page - 1;
        break;
      case 'next':
        page = parsed.page + 1;
        break;
      case 'page':
        page = interaction.isStringSelectMenu()
          ? Number.parseInt(interaction.values[0] ?? '1', 10) || 1
          : 1;
        break;
      case 'save': {
        if (!interaction.isButton()) return;
        await this.#playlists.handleQueueSave(interaction, session, page);
        return;
      }
      case 'clear': {
        if (!this.#manager.canControl(session, member)) {
          await interaction.reply({
            embeds: [errorEmbed('只有點這首歌的人或管理員能操作。')],
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        const n = session.clearQueue();
        if (n > 0) session.note(`🧹 ${member.displayName} 清空了佇列(${n} 首)`);
        page = 1;
        break;
      }
      default:
        break;
    }
    await interaction.update(queuePayload(session, page));
  }

  async #execute(ctx: CommandContext, name: CommandName, args: readonly string[]): Promise<void> {
    try {
      switch (name) {
        case 'play':
          await this.#play(ctx, args.join(' '));
          return;
        case 'np':
          await this.#nowPlaying(ctx);
          return;
        case 'queue':
          await this.#queue(ctx);
          return;
        case 'card':
          await this.#card(ctx, args);
          return;
        case 'help':
          await ctx.reply(helpEmbed(), { ephemeral: true });
          return;
        case 'playlist':
          await this.#playlists.run(ctx, args);
          return;
        default:
          await this.#control(ctx, name, args);
          return;
      }
    } catch (err) {
      if (err instanceof MusicError || err instanceof YtDlpError) {
        await ctx.reply(errorEmbed(err.message));
        return;
      }
      this.#log.error('音樂指令失敗', {
        command: name,
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      });
      await ctx.reply(errorEmbed('這次沒成功,請再試一次。'));
    }
  }

  async #play(ctx: CommandContext, query: string): Promise<void> {
    const voiceChannel = ctx.member.voice.channel;
    if (!voiceChannel) {
      await ctx.reply(errorEmbed('先進一個語音頻道,我再進去播。'));
      return;
    }
    if (!query.trim()) {
      await this.#resume(ctx, voiceChannel);
      return;
    }

    await ctx.defer();
    const result = await this.#manager.play({
      guild: ctx.member.guild,
      voiceChannel,
      textChannelId: ctx.channelId,
      query,
      requester: requesterOf(ctx.member),
    });
    await ctx.reply(queuedEmbed(result.tracks, result.position, result.playlistTitle));
  }

  /**
   * 不帶參數的 `!p` / `/play`:不加歌,把上次的接著播。
   *   暫停中 → 繼續;正在播 → 什麼都不做;bot 已離開 → 把上次剩下的歌排回來從頭接。
   */
  async #resume(ctx: CommandContext, voiceChannel: VoiceBasedChannel): Promise<void> {
    const guildId = ctx.member.guild.id;
    const session = this.#manager.get(guildId);
    if (session?.current) {
      if (session.paused) {
        if (!this.#manager.canControl(session, ctx.member)) {
          await ctx.reply(errorEmbed('只有點這首歌的人或管理員能操作。'), {
            ephemeral: true,
          });
          return;
        }
        session.togglePause();
        session.note(`▶ ${ctx.member.displayName} 繼續播放`);
        await ctx.reply(infoEmbed(`▶ ${ctx.member.displayName} 繼續播放`, COLOR.playing));
        return;
      }
      await ctx.reply(infoEmbed('已經在播了。要加歌就在後面接網址或關鍵字。'), { ephemeral: true });
      return;
    }
    const leftover = this.#manager.takeLeftover(guildId);
    if (leftover.length === 0) {
      await ctx.reply(
        errorEmbed(
          `上次沒有留下沒播完的歌。要播什麼?例如 \`${PREFIX}p 周杰倫 晴天\` 或貼 YouTube 網址。`,
        ),
      );
      return;
    }
    await ctx.defer();
    const result = await this.#manager.enqueueResolved(
      {
        guild: ctx.member.guild,
        voiceChannel,
        textChannelId: ctx.channelId,
        requester: requesterOf(ctx.member),
      },
      leftover,
    );
    const first = result.tracks[0];
    await ctx.reply(
      infoEmbed(
        `▶ ${ctx.member.displayName} 接著上次的繼續:**${first?.title ?? ''}**,共 ${result.tracks.length} 首。`,
        COLOR.playing,
      ),
    );
  }

  async #nowPlaying(ctx: CommandContext): Promise<void> {
    const session = this.#manager.get(ctx.member.guild.id);
    if (!session?.current) {
      await ctx.reply(infoEmbed('現在沒有在播東西。'), { ephemeral: true });
      return;
    }
    // 直接把面板再貼一次(含按鈕),之後的更新仍然只編輯原本那一則。
    const payload = await panelPayload(
      session,
      this.#manager.cardStyleOf(session.guildId),
      this.#log,
    );
    await ctx.send(payload);
  }

  async #queue(ctx: CommandContext): Promise<void> {
    const session = this.#manager.get(ctx.member.guild.id);
    if (!session) {
      // 沒在播也能看:上次剩下、!p 會接著播的那份(2026-10-31 使用者要求隨時能看)
      const leftover = this.#manager.peekLeftover(ctx.member.guild.id);
      await ctx.reply(
        leftover.length > 0 ? leftoverEmbed(leftover) : infoEmbed('佇列是空的,也沒有在播東西。'),
        { ephemeral: true },
      );
      return;
    }
    const payload = queuePayload(session, 1);
    await ctx.reply(payload.embeds[0] as APIEmbed, {
      ephemeral: true,
      components: payload.components,
    });
  }

  async #control(ctx: CommandContext, name: ControlName, args: readonly string[]): Promise<void> {
    const session = this.#manager.get(ctx.member.guild.id);
    if (!session) {
      await ctx.reply(infoEmbed('現在沒有在播東西。'), { ephemeral: true });
      return;
    }
    if (!this.#manager.canControl(session, ctx.member)) {
      await ctx.reply(errorEmbed('只有點這首歌的人或管理員能操作。'), {
        ephemeral: true,
      });
      return;
    }
    const outcome = this.#perform(session, ctx.member, name, args);
    if (!outcome.quiet && name !== 'stop') session.note(outcome.text);
    await ctx.reply(infoEmbed(outcome.text, outcome.color), {
      ...(outcome.quiet ? { ephemeral: true } : {}),
    });
  }

  /** 卡片樣板:每個伺服器一個預設,存記憶體。 */
  async #card(ctx: CommandContext, args: readonly string[]): Promise<void> {
    const guildId = ctx.member.guild.id;
    const requested = args[0]?.toLowerCase();
    if (!requested) {
      const current = this.#manager.cardStyleOf(guildId);
      const list = CARD_CHOICES.map(
        (c) => `${c === current ? '▶' : '　'} \`${c}\` ${cardChoiceLabel(c)}`,
      ).join('\n');
      await ctx.reply(
        infoEmbed(
          `目前的卡片樣板:**${cardChoiceLabel(current)}**\n${list}\n用 \`/card\` 或 \`${PREFIX}card <樣板>\` 切換。`,
        ),
        { ephemeral: true },
      );
      return;
    }
    if (!isCardChoice(requested)) {
      await ctx.reply(errorEmbed(`沒有這款樣板。可選:${CARD_CHOICES.join(' / ')}`), {
        ephemeral: true,
      });
      return;
    }
    const session = this.#manager.get(guildId);
    if (session && !this.#manager.canControl(session, ctx.member)) {
      await ctx.reply(errorEmbed('播放中只有點這首歌的人或管理員能換樣板。'), {
        ephemeral: true,
      });
      return;
    }
    this.#manager.setCardStyle(guildId, requested);
    await ctx.reply(
      infoEmbed(`🎨 ${ctx.member.displayName} 把卡片換成「${cardChoiceLabel(requested)}」`),
    );
  }

  /**
   * 真正改狀態的地方。指令與按鈕都走這裡,所以「跳過會發生什麼」只寫一次。
   * 文字裡用顯示名稱而不是 <@mention>:它也會出現在面板 footer,那裡不會渲染 mention。
   */
  #perform(
    session: GuildSession,
    member: GuildMember,
    name: ControlName,
    args: readonly string[],
  ): Outcome {
    const who = member.displayName;
    switch (name) {
      case 'skip': {
        const skipped = session.current;
        if (!skipped || !session.skip()) return { text: '沒有在播的歌可以跳。', quiet: true };
        return { text: `⏭ ${who} 跳過了 ${skipped.title}` };
      }
      case 'prev': {
        if (!session.previous()) return { text: '沒有上一首了。', quiet: true };
        return { text: `⏮ ${who} 回到上一首` };
      }
      case 'pause': {
        const state = session.togglePause();
        if (state === null) return { text: '沒有在播的歌。', quiet: true };
        return state === 'paused'
          ? { text: `⏸ ${who} 暫停了播放`, color: COLOR.paused }
          : { text: `▶ ${who} 繼續播放`, color: COLOR.playing };
      }
      case 'stop': {
        session.stop();
        return { text: `⏹ ${who} 停止了播放,我先離開語音頻道。` };
      }
      case 'volume': {
        const arg = args[0]?.trim();
        if (arg === undefined || arg === '') {
          return {
            text: `🔊 目前音量 ${session.volume}(${VOLUME_MIN}–${VOLUME_MAX})`,
            quiet: true,
          };
        }
        let target: number;
        if (arg === '+' || arg === 'up') target = session.volume + VOLUME_STEP;
        else if (arg === '-' || arg === 'down') target = session.volume - VOLUME_STEP;
        else target = Number.parseInt(arg, 10);
        if (!Number.isFinite(target)) {
          return { text: `音量要是 ${VOLUME_MIN}–${VOLUME_MAX} 的數字,或 + / -。`, quiet: true };
        }
        const applied = session.setVolume(target);
        return { text: `🔊 ${who} 把音量調到 ${applied}` };
      }
      case 'shuffle': {
        const n = session.shuffle();
        if (n < 2) return { text: '佇列不到兩首,沒東西可以打亂。', quiet: true };
        return { text: `🔀 ${who} 打亂了 ${n} 首` };
      }
      case 'loop': {
        const requested = args[0]?.toLowerCase();
        let mode: LoopMode;
        if (requested === 'one' || requested === 'all' || requested === 'off') {
          session.setLoop(requested);
          mode = requested;
        } else {
          mode = session.cycleLoop();
        }
        return { text: `🔁 ${who} 把循環切成「${loopLabel(mode)}」` };
      }
      case 'restart': {
        if (!session.restart() || !session.current) return { text: '沒有在播的歌。', quiet: true };
        return { text: `🔄 ${who} 把 ${session.current.title} 從頭播` };
      }
      case 'clear': {
        const n = session.clearQueue();
        if (n === 0) return { text: '佇列本來就是空的。', quiet: true };
        return { text: `🧹 ${who} 清空了佇列(${n} 首)` };
      }
      default:
        return { text: '不認得這個操作。', quiet: true };
    }
  }
}

/** 指令一覽。前綴指令的別名直接從 ALIASES 反查,不另外維護一份清單。 */
export function helpEmbed(): APIEmbed {
  const aliasesOf = (name: CommandName): string =>
    Object.entries(ALIASES)
      .filter(([, target]) => target === name)
      .map(([alias]) => `\`${PREFIX}${alias}\``)
      .join(' ');
  const rows: ReadonlyArray<readonly [CommandName, string]> = [
    ['play', '點歌:網址、YouTube 清單或關鍵字;不帶參數 = 接著上次的繼續播'],
    ['skip', '下一首'],
    ['prev', '上一首'],
    ['pause', '暫停 / 繼續'],
    ['stop', '停止並離開語音'],
    ['clear', '清空佇列'],
    ['restart', '這一首從頭再播'],
    ['queue', '看佇列(可跳曲)'],
    ['np', '現在播什麼(重貼面板)'],
    ['volume', '音量:`!vol 80`、`!vol +`、`!vol -`'],
    ['shuffle', '打亂佇列'],
    ['loop', '循環:`!loop one|all|off`,不給就切換'],
    ['card', '卡片樣板'],
    ['help', '這張表'],
    [
      'playlist',
      '個人歌單(與佇列是兩回事):`!pl` 開管理面板(插入 / 搬動 / 抽換 / 多選刪除);文字版 `!pl add 名稱`、`!pl import 名稱 清單網址`、`!pl play 名稱`、`!pl insert|move|replace|remove|rename|delete|clear`',
    ],
  ];
  return {
    color: COLOR.neutral,
    title: '音樂指令',
    description: rows.map(([name, desc]) => `**/${name}** ${aliasesOf(name)}\n${desc}`).join('\n'),
    footer: { text: '面板上的按鈕做的事和這些指令一樣。' },
  };
}

function queuePayload(session: GuildSession, page: number) {
  return { embeds: [queueEmbed(session, page)], components: queueComponents(session, page) };
}

export function requesterOf(member: GuildMember): Requester {
  return {
    id: member.id,
    name: member.displayName,
    avatarUrl: member.displayAvatarURL({ extension: 'png', size: 128 }),
  };
}
