// 音樂指令:slash 與 `!` 前綴兩個入口,同一套處理。
//
// 為什麼不走 dispatcher 那條路:dispatcher 的互動抽象刻意不認識 discord.js
// (為了可測),但進語音頻道需要 guild.voiceAdapterCreator、點歌人的語音狀態、
// 以及貼圖片附件 —— 全部是 discord.js 的東西。音樂模組因此在 gateway 就被攔下來,
// 不經過路由表;它也不會回 RenderResult,因為它的狀態就在這個 process 裡。

import {
  ApplicationCommandOptionType,
  MessageFlags,
  type APIEmbed,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Message,
  type MessageComponentInteraction,
  type RESTPostAPIApplicationCommandsJSONBody,
} from 'discord.js';

import type { Logger } from '../shared/log.ts';
import { COLOR, errorEmbed, infoEmbed, loopLabel, queueEmbed, queuedEmbed } from './embeds.ts';
import { MusicError, type MusicManager } from './manager.ts';
import type { GuildSession } from './session.ts';
import { VOLUME_MAX, VOLUME_MIN, VOLUME_STEP, type LoopMode, type Requester } from './types.ts';
import { YtDlpError } from './ytdlp.ts';

/** 前綴指令的觸發字元。 */
export const PREFIX = '!';
/** 面板元件 custom_id 的第一段。路由表裡沒有它:gateway 直接攔。 */
export const COMPONENT_PREFIX = 'music:';

type CommandName =
  'play' | 'skip' | 'prev' | 'pause' | 'stop' | 'queue' | 'volume' | 'shuffle' | 'loop' | 'np';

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
};

export const MUSIC_COMMAND_NAMES: ReadonlySet<string> = new Set<CommandName>([
  'play',
  'skip',
  'prev',
  'pause',
  'stop',
  'queue',
  'volume',
  'shuffle',
  'loop',
  'np',
]);

export function musicCommands(): readonly RESTPostAPIApplicationCommandsJSONBody[] {
  return [
    {
      name: 'play',
      description: '播 YouTube:貼網址、播放清單,或直接打關鍵字搜尋',
      options: [
        {
          name: 'query',
          description: 'YouTube 網址或關鍵字',
          type: ApplicationCommandOptionType.String,
          required: true,
        },
      ],
    },
    { name: 'skip', description: '下一首' },
    { name: 'prev', description: '上一首' },
    { name: 'pause', description: '暫停 / 繼續' },
    { name: 'stop', description: '停止並離開語音頻道' },
    { name: 'queue', description: '看佇列' },
    { name: 'np', description: '現在在播什麼' },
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

/** slash 與訊息兩種來源共用的回覆介面。 */
interface CommandContext {
  readonly member: GuildMember;
  readonly channelId: string;
  /** 會花超過 3 秒的指令先叫這個卡位。 */
  defer(): Promise<void>;
  reply(embed: APIEmbed, options?: { ephemeral?: boolean }): Promise<void>;
}

export interface MusicCommandsDeps {
  readonly manager: MusicManager;
  readonly log: Logger;
}

export class MusicCommands {
  readonly #manager: MusicManager;
  readonly #log: Logger;

  constructor(deps: MusicCommandsDeps) {
    this.#manager = deps.manager;
    this.#log = deps.log.child({ component: 'music-commands' });
  }

  handles(commandName: string): boolean {
    return MUSIC_COMMAND_NAMES.has(commandName);
  }

  /** 面板按鈕 / 下拉選單的 custom_id 都以 `music:` 開頭。 */
  handlesComponent(customId: string): boolean {
    return customId.startsWith(COMPONENT_PREFIX);
  }

  async handleComponent(interaction: MessageComponentInteraction): Promise<void> {
    await interaction.reply({
      embeds: [infoEmbed('面板按鈕還在施工中,先用指令操作。')],
      flags: MessageFlags.Ephemeral,
    });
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
    if (name === 'play') args.push(interaction.options.getString('query', true));
    if (name === 'volume') {
      const level = interaction.options.getInteger('level', false);
      if (level !== null) args.push(String(level));
    }
    if (name === 'loop') {
      const mode = interaction.options.getString('mode', false);
      if (mode) args.push(mode);
    }

    const ctx: CommandContext = {
      member,
      channelId: interaction.channelId,
      async defer() {
        if (!interaction.deferred && !interaction.replied) await interaction.deferReply();
      },
      async reply(embed, options) {
        const ephemeral = options?.ephemeral ?? false;
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({ embeds: [embed] });
          return;
        }
        await interaction.reply({
          embeds: [embed],
          ...(ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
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
      async defer() {
        if ('sendTyping' in message.channel) await message.channel.sendTyping();
      },
      async reply(embed) {
        await message.reply({ embeds: [embed], allowedMentions: { repliedUser: false } });
      },
    };

    await this.#execute(ctx, name, rest);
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
    if (!query.trim()) {
      await ctx.reply(errorEmbed(`要播什麼?例如 \`${PREFIX}p 周杰倫 晴天\` 或貼 YouTube 網址。`));
      return;
    }
    const voiceChannel = ctx.member.voice.channel;
    if (!voiceChannel) {
      await ctx.reply(errorEmbed('先進一個語音頻道,我再進去播。'));
      return;
    }
    if (!voiceChannel.joinable) {
      await ctx.reply(errorEmbed('我進不去那個語音頻道(沒有連接權限)。'));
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

  async #nowPlaying(ctx: CommandContext): Promise<void> {
    const session = this.#manager.get(ctx.member.guild.id);
    if (!session?.current) {
      await ctx.reply(infoEmbed('現在沒有在播東西。'), { ephemeral: true });
      return;
    }
    await ctx.reply(queueEmbed(session));
  }

  async #queue(ctx: CommandContext): Promise<void> {
    const session = this.#manager.get(ctx.member.guild.id);
    if (!session) {
      await ctx.reply(infoEmbed('佇列是空的,也沒有在播東西。'), { ephemeral: true });
      return;
    }
    await ctx.reply(queueEmbed(session), { ephemeral: true });
  }

  async #control(ctx: CommandContext, name: CommandName, args: readonly string[]): Promise<void> {
    const session = this.#manager.get(ctx.member.guild.id);
    if (!session) {
      await ctx.reply(infoEmbed('現在沒有在播東西。'), { ephemeral: true });
      return;
    }
    if (!this.#manager.canControl(session, ctx.member)) {
      await ctx.reply(errorEmbed('要先進同一個語音頻道才能操作(點歌的人與管理員除外)。'), {
        ephemeral: true,
      });
      return;
    }

    switch (name) {
      case 'skip': {
        const skipped = session.current;
        if (!session.skip() || !skipped) {
          await ctx.reply(infoEmbed('沒有在播的歌可以跳。'), { ephemeral: true });
          return;
        }
        await ctx.reply(infoEmbed(`⏭ <@${ctx.member.id}> 跳過了 **${skipped.title}**`));
        return;
      }
      case 'prev': {
        if (!session.previous()) {
          await ctx.reply(infoEmbed('沒有上一首了。'), { ephemeral: true });
          return;
        }
        await ctx.reply(infoEmbed(`⏮ <@${ctx.member.id}> 回到上一首`));
        return;
      }
      case 'pause': {
        const state = session.togglePause();
        if (state === null) {
          await ctx.reply(infoEmbed('沒有在播的歌。'), { ephemeral: true });
          return;
        }
        await ctx.reply(
          state === 'paused'
            ? infoEmbed(`⏸ <@${ctx.member.id}> 暫停了播放`, COLOR.paused)
            : infoEmbed(`▶ <@${ctx.member.id}> 繼續播放`, COLOR.playing),
        );
        return;
      }
      case 'stop': {
        session.stop();
        await ctx.reply(infoEmbed(`⏹ <@${ctx.member.id}> 停止了播放,我先離開語音頻道。`));
        return;
      }
      case 'volume': {
        const arg = args[0]?.trim();
        if (arg === undefined || arg === '') {
          await ctx.reply(
            infoEmbed(`🔊 目前音量 **${session.volume}**(${VOLUME_MIN}–${VOLUME_MAX})`),
            {
              ephemeral: true,
            },
          );
          return;
        }
        let target: number;
        if (arg === '+' || arg === 'up') target = session.volume + VOLUME_STEP;
        else if (arg === '-' || arg === 'down') target = session.volume - VOLUME_STEP;
        else target = Number.parseInt(arg, 10);
        if (!Number.isFinite(target)) {
          await ctx.reply(errorEmbed(`音量要是 ${VOLUME_MIN}–${VOLUME_MAX} 的數字,或 + / -。`), {
            ephemeral: true,
          });
          return;
        }
        const applied = session.setVolume(target);
        await ctx.reply(infoEmbed(`🔊 <@${ctx.member.id}> 把音量調到 **${applied}**`));
        return;
      }
      case 'shuffle': {
        const n = session.shuffle();
        await ctx.reply(infoEmbed(n > 0 ? `🔀 打亂了 ${n} 首` : '佇列是空的,沒東西可以打亂。'));
        return;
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
        await ctx.reply(infoEmbed(`🔁 循環模式:**${loopLabel(mode)}**`));
        return;
      }
      default:
        return;
    }
  }
}

export function requesterOf(member: GuildMember): Requester {
  return {
    id: member.id,
    name: member.displayName,
    avatarUrl: member.displayAvatarURL({ extension: 'png', size: 128 }),
  };
}

export function isMusicSession(value: unknown): value is GuildSession {
  return typeof value === 'object' && value !== null && 'queue' in value;
}
