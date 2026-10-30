// 個人歌單(schemas/29):存在 hestia,跟著平台帳號走。
//
// 這支檔案只做翻譯:指令 / 按鈕 → MusicPlaylistService 的 RPC → 回覆。
// 上限、擁有權、同名這些規則全在 hestia,這裡只把它回的錯誤翻成人話。
// 沒綁定平台帳號的人會拿到 FailedPrecondition(尚未綁定),回綁定指引 —— 與 /daily 一致。

import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  ApplicationCommandOptionType,
  ButtonStyle,
  ComponentType,
  MessageFlags,
  type APIActionRowComponent,
  type APIComponentInMessageActionRow,
  type APIEmbed,
  type ButtonInteraction,
  type GuildMember,
  type MessageComponentInteraction,
  type RESTPostAPIApplicationCommandsJSONBody,
} from 'discord.js';

import { bindGuidanceView } from '../commands/bind.ts';
import { isActorNotLinked } from '../commands/platform-backend.ts';
import type {
  MusicPlaylist,
  MusicPlaylistService,
  MusicTrack,
} from '../gen/hestia/platform/v1/music_pb.ts';
import { actingHeaders } from '../platform/client.ts';
import { clamp, LIMITS } from '../render/limits.ts';
import { renderView } from '../render/view.ts';
import type { Logger } from '../shared/log.ts';
import type { CommandContext } from './commands.ts';
import { COMPONENT_PREFIX, type PlaylistComponent } from './components.ts';
import { COLOR, errorEmbed, formatDuration, infoEmbed, queuedEmbed } from './embeds.ts';
import { MusicError, type MusicManager } from './manager.ts';
import type { GuildSession } from './session.ts';
import type { Track } from './types.ts';
import { YtDlpError } from './ytdlp.ts';

/** hestia 那邊定的上限(music.go);這裡只拿來寫提示文字,不做檢查。 */
const MAX_PLAYLISTS = 10;
const MAX_TRACKS = 100;
/** 「存進歌單」沒有歌單時自動建的名字。 */
const DEFAULT_PLAYLIST_NAME = '我的最愛';

type Rows = APIActionRowComponent<APIComponentInMessageActionRow>[];

export const PLAYLIST_COMMAND: RESTPostAPIApplicationCommandsJSONBody = {
  name: 'playlist',
  description: '個人歌單(要先用 /bind 綁定平台帳號)',
  options: [
    { type: ApplicationCommandOptionType.Subcommand, name: 'list', description: '我的歌單' },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'create',
      description: '建一個歌單',
      options: [
        {
          type: ApplicationCommandOptionType.String,
          name: 'name',
          description: '歌單名稱(1–40 字)',
          required: true,
          max_length: 40,
        },
      ],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'show',
      description: '看歌單內容',
      options: [
        {
          type: ApplicationCommandOptionType.String,
          name: 'name',
          description: '歌單名稱',
          required: true,
        },
      ],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'add',
      description: '把正在播的這首存進歌單',
      options: [
        {
          type: ApplicationCommandOptionType.String,
          name: 'name',
          description: '歌單名稱(不存在就建)',
          required: true,
          max_length: 40,
        },
      ],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'import',
      description: '把整個 YouTube 播放清單匯進歌單',
      options: [
        {
          type: ApplicationCommandOptionType.String,
          name: 'name',
          description: '歌單名稱(不存在就建)',
          required: true,
          max_length: 40,
        },
        {
          type: ApplicationCommandOptionType.String,
          name: 'url',
          description: 'YouTube 播放清單網址',
          required: true,
        },
      ],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'play',
      description: '把歌單整個排進佇列',
      options: [
        {
          type: ApplicationCommandOptionType.String,
          name: 'name',
          description: '歌單名稱',
          required: true,
        },
      ],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'remove',
      description: '從歌單拿掉第 n 首',
      options: [
        {
          type: ApplicationCommandOptionType.String,
          name: 'name',
          description: '歌單名稱',
          required: true,
        },
        {
          type: ApplicationCommandOptionType.Integer,
          name: 'position',
          description: '第幾首(1 起算)',
          required: true,
          min_value: 1,
        },
      ],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'delete',
      description: '刪掉一個歌單',
      options: [
        {
          type: ApplicationCommandOptionType.String,
          name: 'name',
          description: '歌單名稱',
          required: true,
        },
      ],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'clear',
      description: '一鍵刪掉我全部的歌單',
    },
  ],
};

export const PLAYLIST_SUBCOMMANDS = [
  'list',
  'create',
  'show',
  'add',
  'import',
  'play',
  'remove',
  'delete',
  'clear',
] as const;
type Sub = (typeof PLAYLIST_SUBCOMMANDS)[number];

function isSub(value: string): value is Sub {
  return (PLAYLIST_SUBCOMMANDS as readonly string[]).includes(value);
}

export interface PlaylistCommandsDeps {
  readonly client: Client<typeof MusicPlaylistService>;
  readonly manager: MusicManager;
  readonly webBaseUrl: string;
  readonly log: Logger;
}

export class PlaylistCommands {
  readonly #client: Client<typeof MusicPlaylistService>;
  readonly #manager: MusicManager;
  readonly #webBaseUrl: string;
  readonly #log: Logger;

  constructor(deps: PlaylistCommandsDeps) {
    this.#client = deps.client;
    this.#manager = deps.manager;
    this.#webBaseUrl = deps.webBaseUrl;
    this.#log = deps.log.child({ component: 'music-playlists' });
  }

  // ── 指令入口 ──────────────────────────────────────────────────────────

  /** `args[0]` 是子指令,其餘依子指令解讀。沒有子指令就當 list。 */
  async run(ctx: CommandContext, args: readonly string[]): Promise<void> {
    const sub = (args[0] ?? 'list').toLowerCase();
    if (!isSub(sub)) {
      await ctx.reply(errorEmbed(`沒有這個子指令。可用:${PLAYLIST_SUBCOMMANDS.join(' / ')}`), {
        ephemeral: true,
      });
      return;
    }
    const rest = args.slice(1);
    try {
      switch (sub) {
        case 'list':
          await ctx.reply(await this.#listEmbed(ctx.member), { ephemeral: true });
          return;
        case 'create': {
          const name = rest.join(' ').trim();
          if (!name) return this.#usage(ctx, 'create <歌單名稱>');
          await this.#client.createPlaylist({ name }, this.#opts(ctx.member));
          await ctx.reply(
            infoEmbed(
              `📁 建好歌單「${name}」。用 \`/playlist add ${name}\` 或面板上的 ❤️ 把歌存進去。`,
            ),
            { ephemeral: true },
          );
          return;
        }
        case 'show': {
          const name = rest.join(' ').trim();
          if (!name) return this.#usage(ctx, 'show <歌單名稱>');
          const playlist = await this.#find(ctx.member, name);
          await ctx.reply(await this.#tracksEmbed(ctx.member, playlist), { ephemeral: true });
          return;
        }
        case 'add': {
          const name = rest.join(' ').trim();
          if (!name) return this.#usage(ctx, 'add <歌單名稱>');
          const session = this.#manager.get(ctx.member.guild.id);
          const track = session?.current;
          if (!track) {
            await ctx.reply(infoEmbed('現在沒有在播的歌可以存。'), { ephemeral: true });
            return;
          }
          const playlist = await this.#findOrCreate(ctx.member, name);
          await this.#addTrack(ctx.member, playlist, track);
          await ctx.reply(
            infoEmbed(
              `❤️ ${ctx.member.displayName} 把 **${track.title}** 存進了「${playlist.name}」`,
              COLOR.queued,
            ),
          );
          return;
        }
        case 'import': {
          const name = rest[0]?.trim() ?? '';
          const url = rest[1]?.trim() ?? '';
          if (!name || !url) return this.#usage(ctx, 'import <歌單名稱> <YouTube 清單網址>');
          await ctx.defer();
          const result = await this.#import(ctx.member, name, url);
          await ctx.reply(infoEmbed(result, COLOR.queued), { ephemeral: true });
          return;
        }
        case 'play': {
          const name = rest.join(' ').trim();
          if (!name) return this.#usage(ctx, 'play <歌單名稱>');
          const voiceChannel = ctx.member.voice.channel;
          if (!voiceChannel) {
            await ctx.reply(errorEmbed('先進一個語音頻道,我再進去播。'));
            return;
          }
          await ctx.defer();
          const playlist = await this.#find(ctx.member, name);
          const res = await this.#client.listTracks(
            { playlistPublicId: playlist.publicId },
            this.#opts(ctx.member),
          );
          if (res.tracks.length === 0) {
            await ctx.reply(infoEmbed(`「${playlist.name}」是空的。`), { ephemeral: true });
            return;
          }
          const requester = {
            id: ctx.member.id,
            name: ctx.member.displayName,
            avatarUrl: ctx.member.displayAvatarURL({ extension: 'png', size: 128 }),
          };
          const tracks = res.tracks.map((t) => toTrack(t, requester));
          const outcome = await this.#manager.enqueueResolved(
            { guild: ctx.member.guild, voiceChannel, textChannelId: ctx.channelId, requester },
            tracks,
          );
          await ctx.reply(queuedEmbed(outcome.tracks, outcome.position, playlist.name));
          return;
        }
        case 'remove': {
          const name = rest[0]?.trim() ?? '';
          const position = Number.parseInt(rest[1] ?? '', 10);
          if (!name || !Number.isInteger(position) || position < 1)
            return this.#usage(ctx, 'remove <歌單名稱> <第幾首>');
          const playlist = await this.#find(ctx.member, name);
          await this.#client.removeTrack(
            { playlistPublicId: playlist.publicId, position },
            this.#opts(ctx.member),
          );
          await ctx.reply(infoEmbed(`已從「${playlist.name}」拿掉第 ${position} 首。`), {
            ephemeral: true,
          });
          return;
        }
        case 'delete': {
          const name = rest.join(' ').trim();
          if (!name) return this.#usage(ctx, 'delete <歌單名稱>');
          const playlist = await this.#find(ctx.member, name);
          await this.#client.deletePlaylist(
            { playlistPublicId: playlist.publicId },
            this.#opts(ctx.member),
          );
          await ctx.reply(infoEmbed(`🗑 刪掉了歌單「${playlist.name}」。`), { ephemeral: true });
          return;
        }
        case 'clear': {
          const res = await this.#client.listPlaylists({}, this.#opts(ctx.member));
          if (res.playlists.length === 0) {
            await ctx.reply(infoEmbed('你沒有任何歌單。'), { ephemeral: true });
            return;
          }
          await ctx.reply(
            {
              color: COLOR.error,
              title: '確定要刪掉全部歌單?',
              description:
                res.playlists.map((p) => `• ${p.name}(${p.trackCount} 首)`).join('\n') +
                '\n\n這個動作不能復原。',
            },
            { ephemeral: true, components: confirmRows() },
          );
          return;
        }
        default:
          return;
      }
    } catch (err) {
      await this.#report(
        err,
        ctx.member,
        (embed, components) => ctx.reply(embed, { ephemeral: true, components }),
        ctx.ephemeralCapable,
      );
    }
  }

  // ── 面板 ❤️ ───────────────────────────────────────────────────────────

  /**
   * 按 📂 我的歌單:只有自己看得到的歌單總覽 + 下拉「選一個排進佇列」。
   * 歌單是收藏,佇列是現在排著要播的;這裡把前者倒進後者,歌單本身不動。
   */
  async handleMyList(interaction: ButtonInteraction<'cached'>): Promise<void> {
    const member = interaction.member;
    let playlists: MusicPlaylist[];
    try {
      playlists = (await this.#client.listPlaylists({}, this.#opts(member))).playlists;
    } catch (err) {
      await this.#report(
        err,
        member,
        (embed, components) =>
          interaction.reply({ embeds: [embed], components, flags: MessageFlags.Ephemeral }),
        true,
      );
      return;
    }
    const embed = await this.#listEmbed(member);
    if (playlists.length === 0) {
      await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.reply({
      embeds: [embed],
      components: [
        {
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.StringSelect,
              custom_id: `${COMPONENT_PREFIX}pl:play`,
              placeholder: '選一個歌單,整個排進佇列…',
              min_values: 1,
              max_values: 1,
              options: playlists.slice(0, LIMITS.selectOptions).map((p) => ({
                value: p.publicId,
                label: clamp(p.name, LIMITS.selectOptionLabel),
                description: clamp(
                  `${p.trackCount} 首 · ${formatDuration(Number(p.totalDurationMs))}`,
                  LIMITS.selectOptionDescription,
                ),
              })),
            },
          ],
        },
      ],
      flags: MessageFlags.Ephemeral,
    });
  }

  /** 按 ❤️:回一個只有自己看得到的下拉,選要存進哪個歌單。 */
  async handleSave(interaction: ButtonInteraction<'cached'>, session: GuildSession): Promise<void> {
    const track = session.current;
    if (!track) {
      await interaction.reply({
        embeds: [infoEmbed('現在沒有在播的歌可以存。')],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    let playlists: MusicPlaylist[];
    try {
      playlists = (await this.#client.listPlaylists({}, this.#opts(interaction.member))).playlists;
    } catch (err) {
      await this.#report(
        err,
        interaction.member,
        (embed, components) =>
          interaction.reply({ embeds: [embed], components, flags: MessageFlags.Ephemeral }),
        true,
      );
      return;
    }
    const options = playlists.slice(0, LIMITS.selectOptions - 1).map((p) => ({
      value: p.publicId,
      label: clamp(p.name, LIMITS.selectOptionLabel),
      description: clamp(
        `${p.trackCount} 首 · ${formatDuration(Number(p.totalDurationMs))}`,
        LIMITS.selectOptionDescription,
      ),
    }));
    options.push({
      value: '__new__',
      label: `➕ 建立「${DEFAULT_PLAYLIST_NAME}」並存入`,
      description: '還沒有合適的歌單時用這個',
    });
    await interaction.reply({
      embeds: [infoEmbed(`要把 **${track.title}** 存到哪個歌單?`)],
      components: [
        {
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.StringSelect,
              custom_id: `${COMPONENT_PREFIX}pl:save:${track.id}`,
              placeholder: '選一個歌單…',
              min_values: 1,
              max_values: 1,
              options,
            },
          ],
        },
      ],
      flags: MessageFlags.Ephemeral,
    });
  }

  /** `music:pl:*` 的元件:存歌單的下拉、清除確認。 */
  async handleComponent(
    interaction: MessageComponentInteraction<'cached'>,
    parsed: PlaylistComponent,
    session: GuildSession | undefined,
  ): Promise<void> {
    const member = interaction.member;
    try {
      switch (parsed.action) {
        case 'save': {
          if (!interaction.isStringSelectMenu()) return;
          const track = findTrack(session, parsed.arg);
          if (!track) {
            await interaction.update({
              embeds: [errorEmbed('那首歌已經不在這一輪播放裡了,再點一次 ❤️。')],
              components: [],
            });
            return;
          }
          const choice = interaction.values[0] ?? '';
          const playlist =
            choice === '__new__'
              ? await this.#findOrCreate(member, DEFAULT_PLAYLIST_NAME)
              : await this.#findById(member, choice);
          await this.#addTrack(member, playlist, track);
          await interaction.update({
            embeds: [
              infoEmbed(`❤️ 已把 **${track.title}** 存進「${playlist.name}」`, COLOR.queued),
            ],
            components: [],
          });
          return;
        }
        case 'clear': {
          await interaction.deferUpdate();
          const res = await this.#client.listPlaylists({}, this.#opts(member));
          for (const p of res.playlists) {
            await this.#client.deletePlaylist({ playlistPublicId: p.publicId }, this.#opts(member));
          }
          await interaction.editReply({
            embeds: [infoEmbed(`🧹 已刪掉 ${res.playlists.length} 個歌單。`)],
            components: [],
          });
          return;
        }
        case 'play': {
          if (!interaction.isStringSelectMenu()) return;
          const voiceChannel = member.voice.channel;
          if (!voiceChannel) {
            await interaction.update({
              embeds: [errorEmbed('先進一個語音頻道,我再把歌單排進去播。')],
              components: [],
            });
            return;
          }
          await interaction.deferUpdate();
          const playlist = await this.#findById(member, interaction.values[0] ?? '');
          const res = await this.#client.listTracks(
            { playlistPublicId: playlist.publicId },
            this.#opts(member),
          );
          if (res.tracks.length === 0) {
            await interaction.editReply({
              embeds: [infoEmbed(`「${playlist.name}」是空的。`)],
              components: [],
            });
            return;
          }
          const requester = {
            id: member.id,
            name: member.displayName,
            avatarUrl: member.displayAvatarURL({ extension: 'png', size: 128 }),
          };
          const outcome = await this.#manager.enqueueResolved(
            { guild: member.guild, voiceChannel, textChannelId: interaction.channelId, requester },
            res.tracks.map((t) => toTrack(t, requester)),
          );
          await interaction.editReply({
            embeds: [queuedEmbed(outcome.tracks, outcome.position, playlist.name)],
            components: [],
          });
          return;
        }
        case 'cancel':
          await interaction.update({ embeds: [infoEmbed('已取消。')], components: [] });
          return;
        default:
          await interaction.reply({
            embeds: [errorEmbed('這個元件我不認得。')],
            flags: MessageFlags.Ephemeral,
          });
      }
    } catch (err) {
      await this.#report(
        err,
        member,
        async (embed, components) => {
          if (interaction.deferred || interaction.replied) {
            await interaction.editReply({ embeds: [embed], components }).catch(() => undefined);
          } else {
            await interaction.update({ embeds: [embed], components }).catch(() => undefined);
          }
        },
        true,
      );
    }
  }

  // ── 內部 ───────────────────────────────────────────────────────────────

  #opts(member: GuildMember): { headers: Record<string, string> } {
    return { headers: actingHeaders(member.id) };
  }

  async #usage(ctx: CommandContext, pattern: string): Promise<void> {
    await ctx.reply(errorEmbed(`用法:\`/playlist ${pattern}\` 或 \`!pl ${pattern}\``), {
      ephemeral: true,
    });
  }

  async #find(member: GuildMember, name: string): Promise<MusicPlaylist> {
    const res = await this.#client.listPlaylists({}, this.#opts(member));
    const wanted = name.trim().toLowerCase();
    const hit = res.playlists.find((p) => p.name.toLowerCase() === wanted);
    if (!hit) {
      throw new MusicError(
        res.playlists.length === 0
          ? '你還沒有任何歌單。用 `/playlist create <名稱>` 建一個。'
          : `沒有叫「${name}」的歌單。你的歌單:${res.playlists.map((p) => p.name).join('、')}`,
      );
    }
    return hit;
  }

  async #findById(member: GuildMember, publicId: string): Promise<MusicPlaylist> {
    const res = await this.#client.listPlaylists({}, this.#opts(member));
    const hit = res.playlists.find((p) => p.publicId === publicId);
    if (!hit) throw new MusicError('那個歌單已經不存在了。');
    return hit;
  }

  async #findOrCreate(member: GuildMember, name: string): Promise<MusicPlaylist> {
    const res = await this.#client.listPlaylists({}, this.#opts(member));
    const wanted = name.trim().toLowerCase();
    const hit = res.playlists.find((p) => p.name.toLowerCase() === wanted);
    if (hit) return hit;
    const created = await this.#client.createPlaylist({ name: name.trim() }, this.#opts(member));
    if (!created.playlist) throw new MusicError('建歌單時 hestia 沒有回資料。');
    return created.playlist;
  }

  async #addTrack(member: GuildMember, playlist: MusicPlaylist, track: Track): Promise<void> {
    await this.#client.addTrack(
      {
        playlistPublicId: playlist.publicId,
        source: 'youtube',
        sourceId: track.id,
        title: track.title,
        uploader: track.uploader,
        durationMs: BigInt(track.durationMs),
        thumbnailUrl: track.thumbnailUrl,
      },
      this.#opts(member),
    );
  }

  /** 整個 YouTube 清單匯進歌單。受每單 100 首的上限,塞不下的告訴使用者。 */
  async #import(member: GuildMember, name: string, url: string): Promise<string> {
    const resolution = await this.#manager.ytdlp.resolve(url);
    const playlist = await this.#findOrCreate(member, name);
    const room = Math.max(0, MAX_TRACKS - Number(playlist.trackCount));
    const candidates = resolution.tracks.slice(0, room);
    let added = 0;
    for (const t of candidates) {
      try {
        await this.#client.addTrack(
          {
            playlistPublicId: playlist.publicId,
            source: 'youtube',
            sourceId: t.id,
            title: t.title,
            uploader: t.uploader,
            durationMs: BigInt(t.durationMs),
            thumbnailUrl: t.thumbnailUrl,
          },
          this.#opts(member),
        );
        added += 1;
      } catch (err) {
        // 滿了就停,其他錯誤記下來繼續(一首壞掉不該讓整批失敗)。
        if (err instanceof ConnectError && err.code === Code.ResourceExhausted) break;
        this.#log.warn('匯入曲目失敗', { track_id: t.id, error: String(err) });
      }
    }
    const skipped = resolution.tracks.length - added;
    return [
      `📥 匯入「${playlist.name}」:加了 **${added}** 首` +
        (resolution.playlistTitle ? `(來源:${resolution.playlistTitle})` : ''),
      skipped > 0 ? `有 ${skipped} 首沒放進去:歌單上限每單 ${MAX_TRACKS} 首。` : null,
    ]
      .filter(Boolean)
      .join('\n');
  }

  async #listEmbed(member: GuildMember): Promise<APIEmbed> {
    const res = await this.#client.listPlaylists({}, this.#opts(member));
    if (res.playlists.length === 0) {
      return infoEmbed(
        `你還沒有歌單。\n• \`/playlist create <名稱>\` 建一個\n• 播歌時按面板的 ❤️,或 \`/playlist add <名稱>\` 存進去\n• \`/playlist import <名稱> <YouTube 清單網址>\` 整串匯入`,
      );
    }
    return {
      color: COLOR.neutral,
      title: `${member.displayName} 的歌單(${res.playlists.length}/${MAX_PLAYLISTS})`,
      description: res.playlists
        .map(
          (p) =>
            `**${p.name}** · ${p.trackCount} 首 · ${formatDuration(Number(p.totalDurationMs))}`,
        )
        .join('\n'),
      footer: { text: '/playlist play <名稱> 整個排進佇列 · /playlist show <名稱> 看內容' },
    };
  }

  async #tracksEmbed(member: GuildMember, playlist: MusicPlaylist): Promise<APIEmbed> {
    const res = await this.#client.listTracks(
      { playlistPublicId: playlist.publicId },
      this.#opts(member),
    );
    const shown = res.tracks.slice(0, 20);
    const lines = shown.map(
      (t) =>
        `\`${String(t.position).padStart(2, ' ')}\` [${t.title.replace(/[[\]]/g, '')}](https://www.youtube.com/watch?v=${t.sourceId}) · ${formatDuration(Number(t.durationMs))}`,
    );
    if (res.tracks.length > shown.length)
      lines.push(`…還有 ${res.tracks.length - shown.length} 首`);
    return {
      color: COLOR.neutral,
      title: `${playlist.name}(${res.tracks.length}/${MAX_TRACKS})`,
      description: lines.length > 0 ? lines.join('\n') : '是空的。',
      footer: { text: `/playlist remove ${playlist.name} <第幾首> 拿掉一首` },
    };
  }

  /** 綁定指引:embed + 「前往登入頁」連結按鈕(Discord OAuth2,網頁端完成)。 */
  #bindPayload(): { embeds: APIEmbed[]; components: Rows } {
    const rendered = renderView(
      bindGuidanceView(this.#webBaseUrl, '歌單跟著平台帳號走,要先綁定'),
    ).payload;
    return { embeds: [...rendered.embeds], components: [...rendered.components] };
  }

  /**
   * 把錯誤回給使用者。沒綁定的情況特別處理(2026-10-31 使用者要求:別人看不到):
   *   - 回覆能只給本人看(slash、按鈕)→ 直接回完整指引(含登入按鈕)
   *   - 做不到(`!` 前綴指令)→ 私訊完整指引,頻道只留一句;私訊關閉時才整份公開回
   */
  async #report(
    err: unknown,
    member: GuildMember,
    reply: (embed: APIEmbed, components: Rows) => Promise<unknown>,
    ephemeralCapable: boolean,
  ): Promise<void> {
    if (err instanceof ConnectError && isActorNotLinked(err)) {
      const payload = this.#bindPayload();
      if (ephemeralCapable) {
        await reply(payload.embeds[0] as APIEmbed, payload.components);
        return;
      }
      try {
        await member.send(payload);
        await reply(
          infoEmbed(
            `📩 ${member.displayName},綁定方式已私訊給你:用瀏覽器開連結、Discord 登入(OAuth2)就完成了,之後再下一次指令。`,
          ),
          [],
        );
      } catch {
        // 私訊關閉:指引本來就不是秘密,直接回在這裡
        await reply(payload.embeds[0] as APIEmbed, payload.components);
      }
      return;
    }
    await reply(this.#explain(err), []);
  }

  /** hestia 的錯誤 → 使用者看得懂的一句話(沒綁定的情況在 #report 處理)。 */
  #explain(err: unknown): APIEmbed {
    if (err instanceof MusicError || err instanceof YtDlpError) return errorEmbed(err.message);
    if (err instanceof ConnectError) {
      switch (err.code) {
        case Code.NotFound:
          return errorEmbed('沒有這個歌單(或它不是你的)。');
        case Code.ResourceExhausted:
          return errorEmbed(`已達上限:每人 ${MAX_PLAYLISTS} 個歌單、每個歌單 ${MAX_TRACKS} 首。`);
        case Code.AlreadyExists:
          return errorEmbed('已經有同名的歌單了。');
        case Code.InvalidArgument:
          return errorEmbed('名稱或內容不合法(歌單名稱 1–40 字)。');
        case Code.Unimplemented:
          return errorEmbed('平台端還沒更新到有歌單的版本。');
        default:
          this.#log.warn('歌單 RPC 失敗', { code: Code[err.code], message: err.rawMessage });
          return errorEmbed('平台暫時沒有回應,請稍後再試。');
      }
    }
    this.#log.error('歌單操作未預期的錯誤', {
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    });
    return errorEmbed('這次沒成功,請再試一次。');
  }
}

function toTrack(t: MusicTrack, requestedBy: Track['requestedBy']): Track {
  return {
    id: t.sourceId,
    url: `https://www.youtube.com/watch?v=${t.sourceId}`,
    title: t.title,
    uploader: t.uploader,
    durationMs: Number(t.durationMs),
    thumbnailUrl: t.thumbnailUrl || `https://i.ytimg.com/vi/${t.sourceId}/hqdefault.jpg`,
    requestedBy,
  };
}

/** 按 ❤️ 當下的那首,可能已經換歌了:到佇列與歷史裡找。 */
function findTrack(session: GuildSession | undefined, id: string): Track | null {
  if (!session) return null;
  if (session.current?.id === id) return session.current;
  return session.queue.find((t) => t.id === id) ?? session.history.find((t) => t.id === id) ?? null;
}

function confirmRows(): Rows {
  return [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          style: ButtonStyle.Danger,
          custom_id: `${COMPONENT_PREFIX}pl:clear`,
          label: '全部刪掉',
        },
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          custom_id: `${COMPONENT_PREFIX}pl:cancel`,
          label: '取消',
        },
      ],
    },
  ];
}
