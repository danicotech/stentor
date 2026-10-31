// 個人歌單(schemas/29):存在 hestia,跟著平台帳號走。
//
// 這支檔案是入口:slash / `!` 子指令、面板按鈕、彈窗 → PlaylistPanel(畫面與 RPC)→ 回覆。
// 上限、擁有權、同名這些規則全在 hestia,這裡只把它回的錯誤翻成人話。
// 沒綁定平台帳號的人會拿到 FailedPrecondition(尚未綁定),回綁定指引 —— 與 /daily 一致。
//
// 兩層面板的設計定案在 notes/2026-10-31-歌單管理流程-grill.md。

import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  ApplicationCommandOptionType,
  MessageFlags,
  type APIEmbed,
  type ButtonInteraction,
  type GuildMember,
  type MessageComponentInteraction,
  type ModalSubmitInteraction,
  type RESTPostAPIApplicationCommandsJSONBody,
} from 'discord.js';

import { bindGuidanceView } from '../commands/bind.ts';
import { isActorNotLinked } from '../commands/platform-backend.ts';
import type { MusicPlaylist, MusicPlaylistService } from '../gen/hestia/platform/v1/music_pb.ts';
import { clamp, LIMITS } from '../render/limits.ts';
import { renderView } from '../render/view.ts';
import type { Logger } from '../shared/log.ts';
import type { CommandContext } from './commands.ts';
import type { PlaylistComponent } from './components.ts';
import { COLOR, errorEmbed, formatDuration, infoEmbed } from './embeds.ts';
import { MusicError, type MusicManager } from './manager.ts';
import {
  DEFAULT_PLAYLIST_NAME,
  MAX_PLAYLISTS,
  MAX_TRACKS,
  PANEL_IDS,
  PlaylistPanel,
  panelLayerOf,
  parseModalId,
  parsePosition,
  playlistSummary,
  type PanelLayer,
  type PanelView,
  type Rows,
} from './playlist-panel.ts';
import type { GuildSession } from './session.ts';
import type { Track } from './types.ts';
import { YtDlpError } from './ytdlp.ts';

const nameOption = (description: string, required = true) => ({
  type: ApplicationCommandOptionType.String as const,
  name: 'name',
  description,
  required,
  max_length: 40,
});
const positionOption = (name: string, description: string, required = true) => ({
  type: ApplicationCommandOptionType.Integer as const,
  name,
  description,
  required,
  min_value: 1,
});
const queryOption = (description: string) => ({
  type: ApplicationCommandOptionType.String as const,
  name: 'query',
  description,
  required: true,
});

export const PLAYLIST_COMMAND: RESTPostAPIApplicationCommandsJSONBody = {
  name: 'playlist',
  description: '個人歌單(要先用 /bind 綁定平台帳號)',
  options: [
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'panel',
      description: '開管理面板(新增 / 改名 / 刪除 / 插入 / 搬動 / 抽換 / 多選)',
    },
    { type: ApplicationCommandOptionType.Subcommand, name: 'list', description: '我的歌單' },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'create',
      description: '建一個歌單',
      options: [nameOption('歌單名稱(1–40 字)')],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'rename',
      description: '歌單改名',
      options: [
        nameOption('歌單名稱'),
        {
          type: ApplicationCommandOptionType.String,
          name: 'newname',
          description: '新名稱(1–40 字)',
          required: true,
          max_length: 40,
        },
      ],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'show',
      description: '看歌單內容',
      options: [nameOption('歌單名稱')],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'add',
      description: '把正在播的這首存進歌單',
      options: [nameOption('歌單名稱(不存在就建)')],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'import',
      description: '把整個 YouTube 播放清單匯進歌單',
      options: [
        nameOption('歌單名稱(不存在就建)'),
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
      name: 'insert',
      description: '把一首(或整個清單)插進歌單的指定位置',
      options: [
        nameOption('歌單名稱'),
        queryOption('YouTube 網址、關鍵字或播放清單網址'),
        positionOption('position', '插在第幾位(省略 = 最後)', false),
      ],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'play',
      description: '把歌單整個排進佇列',
      options: [nameOption('歌單名稱')],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'remove',
      description: '從歌單拿掉幾首(位置用空格或逗號分開)',
      options: [
        nameOption('歌單名稱'),
        {
          type: ApplicationCommandOptionType.String,
          name: 'positions',
          description: '第幾首,例如 3 或 1,4,7',
          required: true,
        },
      ],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'move',
      description: '把歌單裡第 n 首搬到第 m 位',
      options: [
        nameOption('歌單名稱'),
        positionOption('from', '第幾首'),
        positionOption('to', '搬到第幾位'),
      ],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'replace',
      description: '把歌單裡第 n 首換成另一首',
      options: [
        nameOption('歌單名稱'),
        positionOption('position', '第幾首'),
        queryOption('換成哪首(YouTube 網址或關鍵字)'),
      ],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'delete',
      description: '刪掉一個歌單',
      options: [nameOption('歌單名稱')],
    },
    {
      type: ApplicationCommandOptionType.Subcommand,
      name: 'clear',
      description: '一鍵刪掉我全部的歌單',
    },
  ],
};

export const PLAYLIST_SUBCOMMANDS = [
  'panel',
  'list',
  'create',
  'rename',
  'show',
  'add',
  'import',
  'insert',
  'play',
  'remove',
  'move',
  'replace',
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

/** 面板 / 彈窗互動都能 update / editReply;用同一個型別少寫一次。 */
type PanelInteraction = MessageComponentInteraction<'cached'> | ModalSubmitInteraction<'cached'>;

export class PlaylistCommands {
  readonly #panel: PlaylistPanel;
  readonly #manager: MusicManager;
  readonly #webBaseUrl: string;
  readonly #log: Logger;

  constructor(deps: PlaylistCommandsDeps) {
    this.#panel = new PlaylistPanel({ client: deps.client, manager: deps.manager, log: deps.log });
    this.#manager = deps.manager;
    this.#webBaseUrl = deps.webBaseUrl;
    this.#log = deps.log.child({ component: 'music-playlists' });
  }

  // ── 文字 / slash 子指令 ───────────────────────────────────────────────

  /** `args[0]` 是子指令,其餘依子指令解讀。沒有子指令就開面板。 */
  async run(ctx: CommandContext, args: readonly string[]): Promise<void> {
    const sub = (args[0] ?? 'panel').toLowerCase();
    if (!isSub(sub)) {
      await ctx.reply(errorEmbed(`沒有這個子指令。可用:${PLAYLIST_SUBCOMMANDS.join(' / ')}`), {
        ephemeral: true,
      });
      return;
    }
    const rest = args.slice(1);
    const member = ctx.member;
    try {
      switch (sub) {
        case 'panel': {
          if (!ctx.ephemeralCapable) {
            // `!` 指令的回覆是公開的;面板貼出來別人也能按。改請他走只有自己看得到的入口。
            await ctx.reply(
              infoEmbed('歌單管理面板只有你自己看得到:用 `/playlist` 或按播放面板的 📂 我的歌單。'),
            );
            return;
          }
          const view = await this.#panel.overview(member);
          await ctx.reply(view.embeds[0] as APIEmbed, {
            ephemeral: true,
            components: view.components,
          });
          return;
        }
        case 'list':
          await ctx.reply(await this.#listEmbed(member), { ephemeral: true });
          return;
        case 'create': {
          const name = rest.join(' ').trim();
          if (!name) return this.#usage(ctx, 'create <歌單名稱>');
          const playlist = await this.#panel.findOrCreate(member, name);
          await ctx.reply(
            infoEmbed(`📁 建好歌單「${playlist.name}」。播歌時按面板的 ❤️ 把歌存進去。`),
            { ephemeral: true },
          );
          return;
        }
        case 'rename': {
          const name = rest[0]?.trim() ?? '';
          const newName = rest.slice(1).join(' ').trim();
          if (!name || !newName) return this.#usage(ctx, 'rename <歌單名稱> <新名稱>');
          const playlist = await this.#find(member, name);
          const renamed = await this.#panel.rename(member, playlist.publicId, newName);
          await ctx.reply(infoEmbed(`✏️ 「${playlist.name}」改名為「${renamed.name}」。`), {
            ephemeral: true,
          });
          return;
        }
        case 'show': {
          const name = rest.join(' ').trim();
          if (!name) return this.#usage(ctx, 'show <歌單名稱>');
          const playlist = await this.#find(member, name);
          await ctx.reply(await this.#tracksEmbed(member, playlist), { ephemeral: true });
          return;
        }
        case 'add': {
          const name = rest.join(' ').trim();
          if (!name) return this.#usage(ctx, 'add <歌單名稱>');
          const track = this.#manager.get(member.guild.id)?.current;
          if (!track) {
            await ctx.reply(infoEmbed('現在沒有在播的歌可以存。'), { ephemeral: true });
            return;
          }
          const playlist = await this.#panel.findOrCreate(member, name);
          // 文字指令允許重複存(grill Q8)
          await this.#panel.save(member, playlist, track, { allowDuplicate: true });
          await ctx.reply(
            infoEmbed(
              `❤️ ${member.displayName} 把 **${track.title}** 存進了「${playlist.name}」`,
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
          const playlist = await this.#panel.findOrCreate(member, name);
          const result = await this.#panel.insert(member, playlist, url, 0);
          await ctx.reply(infoEmbed(importSummary(playlist, result), COLOR.queued), {
            ephemeral: true,
          });
          return;
        }
        case 'insert': {
          const name = rest[0]?.trim() ?? '';
          const last = rest[rest.length - 1] ?? '';
          const hasPosition = rest.length >= 3 && /^\d+$/.test(last);
          const query = rest
            .slice(1, hasPosition ? -1 : undefined)
            .join(' ')
            .trim();
          if (!name || !query) return this.#usage(ctx, 'insert <歌單名稱> <網址或關鍵字> [第幾位]');
          await ctx.defer();
          const playlist = await this.#find(member, name);
          const position = hasPosition ? (parsePosition(last, MAX_TRACKS) ?? 0) : 0;
          const result = await this.#panel.insert(member, playlist, query, position);
          await ctx.reply(infoEmbed(insertSummary(playlist, result, position), COLOR.queued), {
            ephemeral: true,
          });
          return;
        }
        case 'play': {
          const name = rest.join(' ').trim();
          if (!name) return this.#usage(ctx, 'play <歌單名稱>');
          await ctx.defer();
          const playlist = await this.#find(member, name);
          const tracks = await this.#panel.tracks(member, playlist.publicId);
          const embed = await this.#panel.enqueue(
            { member, channelId: ctx.channelId },
            tracks,
            playlist.name,
          );
          await ctx.reply(embed);
          return;
        }
        case 'remove': {
          const name = rest[0]?.trim() ?? '';
          const positions = parsePositions(rest.slice(1));
          if (!name || positions.length === 0)
            return this.#usage(ctx, 'remove <歌單名稱> <第幾首> [第幾首…]');
          const playlist = await this.#find(member, name);
          const n = await this.#panel.removeTracks(member, playlist.publicId, positions);
          await ctx.reply(infoEmbed(`🗑 已從「${playlist.name}」拿掉 ${n} 首。`), {
            ephemeral: true,
          });
          return;
        }
        case 'move': {
          const name = rest[0]?.trim() ?? '';
          const from = parsePosition(rest[1] ?? '', MAX_TRACKS);
          const to = parsePosition(rest[2] ?? '', MAX_TRACKS);
          if (!name || !from || !to)
            return this.#usage(ctx, 'move <歌單名稱> <第幾首> <搬到第幾位>');
          const playlist = await this.#find(member, name);
          await this.#panel.moveTrack(member, playlist.publicId, from, to);
          await ctx.reply(infoEmbed(`↕ 「${playlist.name}」第 ${from} 首搬到了第 ${to} 位。`), {
            ephemeral: true,
          });
          return;
        }
        case 'replace': {
          const name = rest[0]?.trim() ?? '';
          const position = parsePosition(rest[1] ?? '', MAX_TRACKS);
          const query = rest.slice(2).join(' ').trim();
          if (!name || !position || !query)
            return this.#usage(ctx, 'replace <歌單名稱> <第幾首> <網址或關鍵字>');
          await ctx.defer();
          const playlist = await this.#find(member, name);
          const resolution = await this.#manager.ytdlp.resolve(query);
          const track = resolution.tracks[0];
          if (!track) throw new MusicError('找不到這首歌。');
          await this.#panel.replaceTrack(member, playlist.publicId, position, track);
          await ctx.reply(
            infoEmbed(`🔁 「${playlist.name}」第 ${position} 首換成了 **${track.title}**。`),
            { ephemeral: true },
          );
          return;
        }
        case 'delete': {
          const name = rest.join(' ').trim();
          if (!name) return this.#usage(ctx, 'delete <歌單名稱>');
          const playlist = await this.#find(member, name);
          await this.#panel.deletePlaylist(member, playlist.publicId);
          await ctx.reply(infoEmbed(`🗑 刪掉了歌單「${playlist.name}」。`), { ephemeral: true });
          return;
        }
        case 'clear': {
          if (!ctx.ephemeralCapable) {
            // 公開訊息上的確認 / 取消按鈕別人也按得到;刪全部只走只有自己看得到的入口。
            await ctx.reply(
              infoEmbed('刪掉全部歌單請用 `/playlist clear`,或按播放面板的 📂 我的歌單。'),
            );
            return;
          }
          const lists = await this.#panel.playlists(member);
          if (lists.length === 0) {
            await ctx.reply(infoEmbed('你沒有任何歌單。'), { ephemeral: true });
            return;
          }
          const view = this.#panel.confirmClear(lists, member.id);
          await ctx.reply(view.embeds[0] as APIEmbed, {
            ephemeral: true,
            components: view.components,
          });
          return;
        }
        default:
          return;
      }
    } catch (err) {
      await this.#report(
        err,
        member,
        (embed, components) => ctx.reply(embed, { ephemeral: true, components }),
        ctx.ephemeralCapable,
      );
    }
  }

  // ── 面板按鈕(播放面板上的 📂 / ❤️,佇列的 ❤️) ──────────────────────

  /** 按 📂 我的歌單:開管理面板第一層。隨時能開,不需要 bot 在語音(grill Q1)。 */
  async handleMyList(interaction: ButtonInteraction<'cached'>): Promise<void> {
    const member = interaction.member;
    try {
      const view = await this.#panel.overview(member);
      await interaction.reply({ ...view, flags: MessageFlags.Ephemeral });
    } catch (err) {
      await this.#reportInteraction(err, interaction);
    }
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
    try {
      const view = await this.#panel.saveToView(interaction.member, 1);
      this.#panel.state(interaction.member).pendingSave = [track];
      await interaction.reply({
        embeds: [infoEmbed(`要把 **${track.title}** 存到哪個歌單?`)],
        components: view.components,
        flags: MessageFlags.Ephemeral,
      });
    } catch (err) {
      await this.#reportInteraction(err, interaction);
    }
  }

  /** 佇列檢視按 ❤️:勾佇列裡的歌再選歌單(grill Q8)。 */
  async handleQueueSave(
    interaction: ButtonInteraction<'cached'>,
    session: GuildSession,
    page: number,
  ): Promise<void> {
    const from = Math.max(0, (page - 1) * LIMITS.selectOptions);
    const view = this.#panel.queuePickView(session.queue.slice(from));
    await interaction.reply({ ...view, flags: MessageFlags.Ephemeral });
  }

  // ── 面板元件與彈窗 ─────────────────────────────────────────────────────

  /** `music:pl:*` 的元件。 */
  async handleComponent(
    interaction: MessageComponentInteraction<'cached'>,
    parsed: PlaylistComponent,
    session: GuildSession | undefined,
  ): Promise<void> {
    const member = interaction.member;
    const state = this.#panel.state(member);
    try {
      switch (parsed.action as (typeof PANEL_IDS)[keyof typeof PANEL_IDS]) {
        case PANEL_IDS.pick: {
          if (!interaction.isStringSelectMenu()) return;
          await interaction.deferUpdate();
          state.playlistId = interaction.values[0] ?? null;
          state.page = 1;
          state.selected = [];
          await this.#show(interaction, await this.#panel.detail(member));
          return;
        }
        case PANEL_IDS.back: {
          await interaction.deferUpdate();
          await this.#show(interaction, await this.#panel.overview(member));
          return;
        }
        case PANEL_IDS.new:
          await interaction.showModal(this.#panel.modal('new', {}));
          return;
        case PANEL_IDS.rename: {
          const playlist = await this.#panel.current(member);
          await interaction.showModal(
            this.#panel.modal('rename', {
              name: playlist.name,
              layer: panelLayerOf(interaction.customId) ?? 'overview',
            }),
          );
          return;
        }
        case PANEL_IDS.delete: {
          const playlist = await this.#panel.current(member);
          await interaction.update(this.#panel.confirmDelete(playlist));
          return;
        }
        case PANEL_IDS.deleteok: {
          await interaction.deferUpdate();
          const playlist = await this.#panel.current(member);
          if (parsed.arg && parsed.arg !== playlist.publicId) throw this.#panel.expired();
          await this.#panel.deletePlaylist(member, playlist.publicId);
          await this.#show(
            interaction,
            await this.#panel.overview(member, infoEmbed(`🗑 刪掉了歌單「${playlist.name}」。`)),
          );
          return;
        }
        case PANEL_IDS.clear: {
          if (!parsed.arg) {
            const lists = await this.#panel.playlists(member);
            if (lists.length === 0) throw new MusicError('你沒有任何歌單。');
            await interaction.update(this.#panel.confirmClear(lists, member.id));
            return;
          }
          if (parsed.arg !== member.id) {
            await interaction.reply({
              embeds: [errorEmbed('這是別人的確認,只有發起的人能按。')],
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          await interaction.deferUpdate();
          const n = await this.#panel.deleteAll(member);
          await this.#show(
            interaction,
            await this.#panel.overview(member, infoEmbed(`🧹 已刪掉 ${n} 個歌單。`)),
          );
          return;
        }
        case PANEL_IDS.cancel:
          await interaction.update({ embeds: [infoEmbed('已取消。')], components: [] });
          return;
        case PANEL_IDS.playall: {
          await interaction.deferUpdate();
          const playlist = await this.#panel.current(member);
          const tracks = await this.#panel.tracks(member, playlist.publicId);
          const embed = await this.#panel.enqueue(
            { member, channelId: interaction.channelId },
            tracks,
            playlist.name,
          );
          await this.#show(
            interaction,
            await this.#viewOf(member, embed, panelLayerOf(interaction.customId)),
          );
          return;
        }
        case PANEL_IDS.savecur: {
          await interaction.deferUpdate();
          const playlist = await this.#panel.current(member);
          const track = this.#manager.get(member.guild.id)?.current;
          if (!track) throw new MusicError('現在沒有在播的歌可以存。');
          const saved = await this.#panel.save(member, playlist, track);
          const notice = saved
            ? infoEmbed(`❤️ 已把 **${track.title}** 存進「${playlist.name}」`, COLOR.queued)
            : infoEmbed(`**${track.title}** 已經在「${playlist.name}」裡了。`);
          await this.#show(
            interaction,
            await this.#viewOf(member, notice, panelLayerOf(interaction.customId)),
          );
          return;
        }
        case PANEL_IDS.tracks: {
          if (!interaction.isStringSelectMenu()) return;
          await interaction.deferUpdate();
          state.selected = interaction.values
            .map((v) => Number.parseInt(v, 10))
            .filter((n) => Number.isInteger(n) && n >= 1)
            .sort((a, b) => a - b);
          await this.#show(interaction, await this.#panel.detail(member));
          return;
        }
        case PANEL_IDS.enqueue: {
          await interaction.deferUpdate();
          const playlist = await this.#panel.current(member);
          const picked = this.#picked(state);
          const tracks = (await this.#panel.tracks(member, playlist.publicId)).filter((t) =>
            picked.includes(t.position),
          );
          const embed = await this.#panel.enqueue(
            { member, channelId: interaction.channelId },
            tracks,
            `${playlist.name}(勾選 ${tracks.length} 首)`,
          );
          await this.#show(interaction, await this.#panel.detail(member, embed));
          return;
        }
        case PANEL_IDS.remove: {
          await interaction.deferUpdate();
          const playlist = await this.#panel.current(member);
          const picked = this.#picked(state);
          const titles = (await this.#panel.tracks(member, playlist.publicId))
            .filter((t) => picked.includes(t.position))
            .map((t) => t.title);
          const n = await this.#panel.removeTracks(member, playlist.publicId, picked);
          state.selected = [];
          await this.#show(
            interaction,
            await this.#panel.detail(member, infoEmbed(removedSummary(n, titles))),
          );
          return;
        }
        case PANEL_IDS.move: {
          const playlist = await this.#panel.current(member);
          const [from] = this.#picked(state, 1);
          const count = Number(playlist.trackCount);
          const title = await this.#titleAt(member, playlist.publicId, from as number);
          await interaction.showModal(this.#panel.modal('move', { title, max: count }));
          return;
        }
        case PANEL_IDS.top:
        case PANEL_IDS.bottom: {
          await interaction.deferUpdate();
          const playlist = await this.#panel.current(member);
          const [from] = this.#picked(state, 1);
          const to = parsed.action === PANEL_IDS.top ? 1 : MAX_TRACKS;
          await this.#panel.moveTrack(member, playlist.publicId, from as number, to);
          state.selected = [];
          state.page = parsed.action === PANEL_IDS.top ? 1 : state.page;
          await this.#show(
            interaction,
            await this.#panel.detail(
              member,
              infoEmbed(`↕ 第 ${from} 首移到了${to === 1 ? '最前面' : '最後面'}。`),
            ),
          );
          return;
        }
        case PANEL_IDS.replace: {
          const playlist = await this.#panel.current(member);
          const [position] = this.#picked(state, 1);
          const title = await this.#titleAt(member, playlist.publicId, position as number);
          await interaction.showModal(this.#panel.modal('replace', { title }));
          return;
        }
        case PANEL_IDS.insert: {
          const playlist = await this.#panel.current(member);
          await interaction.showModal(
            this.#panel.modal('insert', { max: Number(playlist.trackCount) }),
          );
          return;
        }
        case PANEL_IDS.pprev:
        case PANEL_IDS.pnext: {
          await interaction.deferUpdate();
          state.page += parsed.action === PANEL_IDS.pprev ? -1 : 1;
          await this.#show(interaction, await this.#panel.detail(member));
          return;
        }
        case PANEL_IDS.qpick: {
          if (!interaction.isStringSelectMenu()) return;
          await interaction.deferUpdate();
          const picked = interaction.values
            .map((v) => findTrack(session, v.slice(v.indexOf(':') + 1)))
            .filter((t): t is Track => t !== null);
          if (picked.length === 0) throw new MusicError('那些歌已經不在佇列裡了。');
          state.pendingSave = picked;
          await this.#show(interaction, await this.#panel.saveToView(member, picked.length));
          return;
        }
        case PANEL_IDS.qsaveto: {
          if (!interaction.isStringSelectMenu()) return;
          await interaction.deferUpdate();
          if (state.pendingSave.length === 0) throw this.#panel.expired();
          const choice = interaction.values[0] ?? '';
          const playlist =
            choice === '__new__'
              ? await this.#panel.findOrCreate(member, DEFAULT_PLAYLIST_NAME)
              : await this.#findById(member, choice);
          const { saved, dup } = await this.#panel.savePending(member, playlist);
          await interaction.editReply({
            embeds: [
              infoEmbed(
                `❤️ 存進「${playlist.name}」${saved} 首` +
                  (dup > 0 ? `,${dup} 首本來就在裡面,略過。` : '。'),
                COLOR.queued,
              ),
            ],
            components: [],
          });
          return;
        }
        default:
          await interaction.reply({
            embeds: [errorEmbed('這個元件我不認得。')],
            flags: MessageFlags.Ephemeral,
          });
      }
    } catch (err) {
      await this.#reportInteraction(err, interaction);
    }
  }

  /** `music:plm:*` 的彈窗送出。 */
  async handleModal(interaction: ModalSubmitInteraction<'cached'>): Promise<void> {
    const action = parseModalId(interaction.customId);
    const member = interaction.member;
    const state = this.#panel.state(member);
    if (!action) {
      await interaction.reply({
        embeds: [errorEmbed('這個彈窗我不認得。')],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const field = (id: string) => interaction.fields.getTextInputValue(id).trim();
    try {
      switch (action) {
        case 'new': {
          await this.#ack(interaction);
          const name = field('name');
          const playlist = await this.#panel.findOrCreate(member, name);
          state.playlistId = playlist.publicId;
          state.page = 1;
          state.selected = [];
          await this.#show(
            interaction,
            await this.#panel.detail(member, infoEmbed(`📁 建好歌單「${playlist.name}」。`)),
          );
          return;
        }
        case 'rename': {
          await this.#ack(interaction);
          const playlist = await this.#panel.current(member);
          const renamed = await this.#panel.rename(member, playlist.publicId, field('name'));
          await this.#show(
            interaction,
            await this.#viewOf(
              member,
              infoEmbed(`✏️ 「${playlist.name}」改名為「${renamed.name}」。`),
              panelLayerOf(interaction.customId),
            ),
          );
          return;
        }
        case 'move': {
          await this.#ack(interaction);
          const playlist = await this.#panel.current(member);
          const [from] = this.#picked(state, 1);
          const to = parsePosition(field('position'), MAX_TRACKS);
          if (!to) throw new MusicError('位置要是 1 以上的整數。');
          await this.#panel.moveTrack(member, playlist.publicId, from as number, to);
          state.selected = [];
          await this.#show(
            interaction,
            await this.#panel.detail(member, infoEmbed(`↕ 第 ${from} 首搬到了第 ${to} 位。`)),
          );
          return;
        }
        case 'replace': {
          await this.#ack(interaction, '🔎 解析中…');
          const playlist = await this.#panel.current(member);
          const [position] = this.#picked(state, 1);
          const resolution = await this.#manager.ytdlp.resolve(field('query'));
          const track = resolution.tracks[0];
          if (!track) throw new MusicError('找不到這首歌。');
          await this.#panel.replaceTrack(member, playlist.publicId, position as number, track);
          state.selected = [];
          await this.#show(
            interaction,
            await this.#panel.detail(
              member,
              infoEmbed(`🔁 第 ${position} 首換成了 **${track.title}**。`),
            ),
          );
          return;
        }
        case 'insert': {
          await this.#ack(interaction, '🔎 解析中…');
          const playlist = await this.#panel.current(member);
          const raw = field('position');
          const position = raw ? parsePosition(raw, MAX_TRACKS) : 0;
          if (position === null) throw new MusicError('位置要是 1 以上的整數,或留空。');
          const result = await this.#panel.insert(member, playlist, field('query'), position);
          state.selected = [];
          if (position > 0) state.page = Math.ceil(position / LIMITS.selectOptions);
          await this.#show(
            interaction,
            await this.#panel.detail(
              member,
              infoEmbed(insertSummary(playlist, result, position), COLOR.queued),
            ),
          );
          return;
        }
        default:
          return;
      }
    } catch (err) {
      await this.#reportInteraction(err, interaction);
    }
  }

  // ── 內部 ───────────────────────────────────────────────────────────────

  /** 彈窗送出的 ack:先讓原面板顯示一句進度(解析要幾秒),之後 editReply 換成結果。 */
  async #ack(interaction: ModalSubmitInteraction<'cached'>, progress?: string): Promise<void> {
    if (!interaction.isFromMessage()) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      return;
    }
    if (progress) {
      await interaction.update({ embeds: [infoEmbed(progress)], components: [] });
    } else {
      await interaction.deferUpdate();
    }
  }

  /** 把面板畫到原本那則(已 defer / update 過的)訊息上。 */
  async #show(interaction: PanelInteraction, view: PanelView): Promise<void> {
    await interaction.editReply({ embeds: view.embeds, components: view.components });
  }

  /**
   * 畫按鈕所在的那一層(層別由 custom_id 決定,見 panelLayerOf);
   * 第二層的歌單已經不在了就退回第一層。
   */
  async #viewOf(
    member: GuildMember,
    notice: APIEmbed,
    layer: PanelLayer | null,
  ): Promise<PanelView> {
    if (layer === 'detail' && this.#panel.state(member).playlistId) {
      return this.#panel.detail(member, notice);
    }
    return this.#panel.overview(member, notice);
  }

  /** 第二層勾選的位置;exact 給了就要剛好那麼多首。 */
  #picked(state: { selected: number[] }, exact?: number): number[] {
    if (state.selected.length === 0) throw new MusicError('先在下拉勾選歌曲。');
    if (exact !== undefined && state.selected.length !== exact)
      throw new MusicError(`這個動作一次只能勾 ${exact} 首。`);
    return state.selected;
  }

  async #titleAt(member: GuildMember, playlistId: string, position: number): Promise<string> {
    const hit = (await this.#panel.tracks(member, playlistId)).find((t) => t.position === position);
    if (!hit) throw new MusicError('那首歌已經不在歌單裡了,請重新勾選。');
    return `${position}. ${hit.title}`;
  }

  async #usage(ctx: CommandContext, pattern: string): Promise<void> {
    await ctx.reply(errorEmbed(`用法:\`/playlist ${pattern}\` 或 \`!pl ${pattern}\``), {
      ephemeral: true,
    });
  }

  async #find(member: GuildMember, name: string): Promise<MusicPlaylist> {
    const lists = await this.#panel.playlists(member);
    const wanted = name.trim().toLowerCase();
    const hit = lists.find((p) => p.name.toLowerCase() === wanted);
    if (!hit) {
      throw new MusicError(
        lists.length === 0
          ? '你還沒有任何歌單。用 `/playlist create <名稱>` 建一個。'
          : `沒有叫「${name}」的歌單。你的歌單:${lists.map((p) => p.name).join('、')}`,
      );
    }
    return hit;
  }

  async #findById(member: GuildMember, publicId: string): Promise<MusicPlaylist> {
    const hit = (await this.#panel.playlists(member)).find((p) => p.publicId === publicId);
    if (!hit) throw new MusicError('那個歌單已經不存在了。');
    return hit;
  }

  async #listEmbed(member: GuildMember): Promise<APIEmbed> {
    const lists = await this.#panel.playlists(member);
    if (lists.length === 0) {
      return infoEmbed(
        `你還沒有歌單。\n• \`/playlist create <名稱>\` 建一個,或按面板的 📂 開管理面板\n• 播歌時按面板的 ❤️,或 \`/playlist add <名稱>\` 存進去\n• \`/playlist import <名稱> <YouTube 清單網址>\` 整串匯入`,
      );
    }
    return {
      color: COLOR.neutral,
      title: `${member.displayName} 的歌單(${lists.length}/${MAX_PLAYLISTS})`,
      description: lists.map((p) => `**${p.name}** · ${playlistSummary(p)}`).join('\n'),
      footer: { text: '按面板的 📂 或 /playlist panel 開管理面板' },
    };
  }

  async #tracksEmbed(member: GuildMember, playlist: MusicPlaylist): Promise<APIEmbed> {
    const tracks = await this.#panel.tracks(member, playlist.publicId);
    const shown = tracks.slice(0, 25);
    const lines = shown.map(
      (t) =>
        `\`${String(t.position).padStart(2, ' ')}\` [${t.title.replace(/[[\]]/g, '')}](https://www.youtube.com/watch?v=${t.sourceId}) · ${formatDuration(Number(t.durationMs))}`,
    );
    if (tracks.length > shown.length) lines.push(`…還有 ${tracks.length - shown.length} 首`);
    return {
      color: COLOR.neutral,
      title: `${playlist.name}(${tracks.length}/${MAX_TRACKS})`,
      description: lines.length > 0 ? lines.join('\n') : '是空的。',
      footer: { text: '按面板的 📂 開管理面板可以插入 / 搬動 / 抽換 / 多選刪除' },
    };
  }

  /** 綁定指引:embed + 「前往登入頁」連結按鈕(Discord OAuth2,網頁端完成)。 */
  #bindPayload(): { embeds: APIEmbed[]; components: Rows } {
    const rendered = renderView(
      bindGuidanceView(this.#webBaseUrl, '歌單跟著平台帳號走,要先綁定'),
    ).payload;
    return { embeds: [...rendered.embeds], components: [...rendered.components] };
  }

  /** 面板 / 彈窗互動的錯誤:已經回過就 editReply,否則 update / reply。 */
  async #reportInteraction(err: unknown, interaction: PanelInteraction): Promise<void> {
    // 使用者層級的錯誤(先進語音、先勾歌……)留在面板上讓他繼續操作,不把按鈕清掉。
    // 從佇列存歌那則不是管理面板(panelLayerOf 回 null),錯誤照一般方式回。
    const layer = panelLayerOf(interaction.customId);
    if (err instanceof MusicError && layer) {
      // 會開彈窗的按鈕(搬動、抽換、插入、改名)在 showModal 之前出錯時還沒回覆過:
      // 先 defer 再疊回面板,否則整則面板會被換成沒有按鈕的錯誤訊息。
      if (!interaction.deferred && !interaction.replied && interaction.isMessageComponent()) {
        await interaction.deferUpdate().catch(() => undefined);
      }
      const view = await this.#viewOf(interaction.member, errorEmbed(err.message), layer).catch(
        () => null,
      );
      if (view) {
        await this.#show(interaction, view).catch(() => undefined);
        return;
      }
    }
    await this.#report(
      err,
      interaction.member,
      async (embed, components) => {
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({ embeds: [embed], components }).catch(() => undefined);
        } else if (interaction.isMessageComponent() || interaction.isFromMessage()) {
          await interaction.update({ embeds: [embed], components }).catch(() => undefined);
        } else {
          await interaction
            .reply({ embeds: [embed], components, flags: MessageFlags.Ephemeral })
            .catch(() => undefined);
        }
      },
      true,
    );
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
          return errorEmbed('沒有這個歌單或這個位置(或它不是你的)。');
        case Code.ResourceExhausted:
          return errorEmbed(`已達上限:每人 ${MAX_PLAYLISTS} 個歌單、每個歌單 ${MAX_TRACKS} 首。`);
        case Code.AlreadyExists:
          return errorEmbed('已經有同名的歌單了。');
        case Code.InvalidArgument:
          return errorEmbed('名稱或內容不合法(歌單名稱 1–40 字、位置 1 起算)。');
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

// ── 純函式 ───────────────────────────────────────────────────────────────

/** 按 ❤️ 當下的那首,可能已經換歌了:到佇列與歷史裡找。 */
function findTrack(session: GuildSession | undefined, id: string): Track | null {
  if (!session) return null;
  if (session.current?.id === id) return session.current;
  return session.queue.find((t) => t.id === id) ?? session.history.find((t) => t.id === id) ?? null;
}

/** `3 5,7` → [3, 5, 7];不合法的略過。 */
export function parsePositions(args: readonly string[]): number[] {
  return args
    .join(' ')
    .split(/[\s,]+/)
    .map((v) => Number.parseInt(v, 10))
    .filter((n) => Number.isInteger(n) && n >= 1);
}

type InsertResult = Awaited<ReturnType<PlaylistPanel['insert']>>;

function importSummary(playlist: MusicPlaylist, r: InsertResult): string {
  return [
    `📥 匯入「${playlist.name}」:加了 **${r.added}** 首` + (r.source ? `(來源:${r.source})` : ''),
    r.skipped > 0 ? `有 ${r.skipped} 首沒放進去:歌單上限每單 ${MAX_TRACKS} 首。` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

function insertSummary(playlist: MusicPlaylist, r: InsertResult, position: number): string {
  if (r.added === 0) return `沒有加進任何歌:「${playlist.name}」已經滿了(${MAX_TRACKS} 首)。`;
  const where = position > 0 ? `第 ${position} 位` : '最後';
  const what = r.added === 1 && r.first ? `**${r.first.title}**` : `**${r.added}** 首`;
  return [
    `➕ 把 ${what} 插進「${playlist.name}」${where}` + (r.source ? `(來源:${r.source})` : ''),
    r.skipped > 0 ? `有 ${r.skipped} 首沒放進去:歌單上限每單 ${MAX_TRACKS} 首。` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

function removedSummary(n: number, titles: readonly string[]): string {
  const shown = titles.slice(0, 10).map((t) => `• ${clamp(t, 60)}`);
  if (titles.length > shown.length) shown.push(`…還有 ${titles.length - shown.length} 首`);
  return `🗑 拿掉了 ${n} 首:\n${shown.join('\n')}`;
}
