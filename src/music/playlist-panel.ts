// 歌單管理面板(2026-10-31 歌單管理流程 grill):兩層、只有自己看得到。
//
//   第一層「我的歌單」:下拉選歌單 → 進第二層;➕ 新建、✏️ 改名、🗑 刪除、🧹 刪全部、
//                       ▶ 整個排進佇列、❤️ 存目前這首(後四個作用在記住的那個歌單上)
//   第二層「歌單內容」:一頁 25 首;**先勾歌再按動作**:▶ 排進佇列、🗑 刪除、↕ 搬動、🔁 抽換;
//                       ➕ 插入、⏫ 最前、⏬ 最後、翻頁、↩ 回總覽
//
// 設計原則是步驟越少越好:只有刪整個歌單 / 刪全部要二次確認,其餘直接做。
// 面板狀態(目前歌單、頁數、勾了哪些)放在這個 process 的記憶體,以人為鍵;
// Discord 的互動 token 只活 15 分鐘,過期的按鈕會回「面板已過期」。
//
// 這支檔案只管「畫面與動作」:歌單規則(上限、擁有權、同名)全在 hestia。

import type { Client } from '@connectrpc/connect';
import {
  ButtonStyle,
  ComponentType,
  TextInputStyle,
  type APIActionRowComponent,
  type APIButtonComponentWithCustomId,
  type APIComponentInMessageActionRow,
  type APIEmbed,
  type APIModalInteractionResponseCallbackData,
  type APITextInputComponent,
  type GuildMember,
} from 'discord.js';

import type {
  MusicPlaylist,
  MusicPlaylistService,
  MusicTrack,
} from '../gen/hestia/platform/v1/music_pb.ts';
import { actingHeaders } from '../platform/client.ts';
import { clamp, LIMITS } from '../render/limits.ts';
import type { Logger } from '../shared/log.ts';
import { COMPONENT_PREFIX } from './components.ts';
import { COLOR, formatDuration, infoEmbed, queuedEmbed } from './embeds.ts';
import { MusicError, type MusicManager } from './manager.ts';
import type { ResolvedTrack, Track } from './types.ts';

/** hestia 那邊定的上限(music.go);這裡只拿來寫提示文字,不做檢查。 */
export const MAX_PLAYLISTS = 10;
export const MAX_TRACKS = 100;
/** 「存進歌單」沒有歌單時自動建的名字。 */
export const DEFAULT_PLAYLIST_NAME = '我的最愛';
/** 第二層一頁幾首:跟下拉的 25 個選項對齊,勾選才能一頁全勾。 */
export const PANEL_PAGE_SIZE = LIMITS.selectOptions;
/** 面板狀態多久沒動就丟掉(Discord 的互動 token 本來就只活 15 分鐘)。 */
const STATE_TTL_MS = 30 * 60 * 1000;

export type Rows = APIActionRowComponent<APIComponentInMessageActionRow>[];
export interface PanelView {
  readonly embeds: APIEmbed[];
  readonly components: Rows;
}

/** `music:pl:<action>` 的 action 名(只允許小寫字母,parseComponentId 的 regex 如此)。 */
export const PANEL_IDS = {
  pick: 'pick',
  new: 'new',
  rename: 'rename',
  delete: 'delete',
  deleteok: 'deleteok',
  clear: 'clear',
  cancel: 'cancel',
  playall: 'playall',
  savecur: 'savecur',
  tracks: 'tracks',
  enqueue: 'enqueue',
  remove: 'remove',
  move: 'move',
  replace: 'replace',
  insert: 'insert',
  top: 'top',
  bottom: 'bottom',
  pprev: 'pprev',
  pnext: 'pnext',
  back: 'back',
  /** 從佇列存歌:先勾佇列裡的歌,再選歌單。 */
  qpick: 'qpick',
  qsaveto: 'qsaveto',
} as const;
export type PanelAction = (typeof PANEL_IDS)[keyof typeof PANEL_IDS];

/** 彈窗的 custom_id:`music:plm:<action>`。 */
export const MODAL_PREFIX = `${COMPONENT_PREFIX}plm:`;
export type ModalAction = 'new' | 'rename' | 'move' | 'replace' | 'insert';

export function panelId(action: PanelAction, arg?: string): string {
  return arg ? `${COMPONENT_PREFIX}pl:${action}:${arg}` : `${COMPONENT_PREFIX}pl:${action}`;
}

export function parseModalId(customId: string): ModalAction | null {
  const m = /^music:plm:(new|rename|move|replace|insert)(?::d)?$/.exec(customId);
  return (m?.[1] as ModalAction | undefined) ?? null;
}

export type PanelLayer = 'overview' | 'detail';

/**
 * 按鈕 / 彈窗所在的那一層,從 custom_id 判斷 —— 不存在共用狀態裡:
 * 同一個人可能同時開著兩個面板,一個在第一層、一個在第二層。
 * 兩層都有的按鈕(改名、整個排進佇列、存目前這首)在第二層帶 `:d`。
 * 回 null = 不是管理面板的訊息(從佇列存歌那則),錯誤不能畫成面板。
 */
export const DETAIL_ARG = 'd';
const DETAIL_ONLY: ReadonlySet<string> = new Set([
  PANEL_IDS.tracks,
  PANEL_IDS.enqueue,
  PANEL_IDS.remove,
  PANEL_IDS.move,
  PANEL_IDS.replace,
  PANEL_IDS.insert,
  PANEL_IDS.top,
  PANEL_IDS.bottom,
  PANEL_IDS.pprev,
  PANEL_IDS.pnext,
]);
const NOT_PANEL: ReadonlySet<string> = new Set([PANEL_IDS.qpick, PANEL_IDS.qsaveto]);

export function panelLayerOf(customId: string): PanelLayer | null {
  const modal = /^music:plm:([a-z]+)(:d)?$/.exec(customId);
  if (modal) {
    if (modal[2] || ['move', 'replace', 'insert'].includes(modal[1] as string)) return 'detail';
    return 'overview';
  }
  const pl = /^music:pl:([a-z]+)(?::(.*))?$/.exec(customId);
  if (!pl) return null;
  const action = pl[1] as string;
  if (NOT_PANEL.has(action)) return null;
  if (DETAIL_ONLY.has(action) || pl[2] === DETAIL_ARG) return 'detail';
  return 'overview';
}

interface PanelState {
  playlistId: string | null;
  page: number;
  /** 第二層勾選的位置(1 起算)。 */
  selected: number[];
  /** 從佇列存歌時勾選的曲目,等著選歌單。 */
  pendingSave: Track[];
  touchedAt: number;
}

export interface PlaylistPanelDeps {
  readonly client: Client<typeof MusicPlaylistService>;
  readonly manager: MusicManager;
  readonly log: Logger;
}

/** 一次「排進佇列」需要的東西;由呼叫端(拿得到 interaction 的那層)提供。 */
export interface EnqueueTarget {
  readonly member: GuildMember;
  readonly channelId: string;
}

export class PlaylistPanel {
  readonly #client: Client<typeof MusicPlaylistService>;
  readonly #manager: MusicManager;
  readonly #log: Logger;
  readonly #states = new Map<string, PanelState>();

  constructor(deps: PlaylistPanelDeps) {
    this.#client = deps.client;
    this.#manager = deps.manager;
    this.#log = deps.log.child({ component: 'music-playlist-panel' });
  }

  // ── 狀態 ───────────────────────────────────────────────────────────────

  state(member: GuildMember): PanelState {
    const key = `${member.guild.id}:${member.id}`;
    const now = Date.now();
    let s = this.#states.get(key);
    if (!s || now - s.touchedAt > STATE_TTL_MS) {
      s = {
        playlistId: null,
        page: 1,
        selected: [],
        pendingSave: [],
        touchedAt: now,
      };
      this.#states.set(key, s);
      this.#sweep(now);
    }
    s.touchedAt = now;
    return s;
  }

  #sweep(now: number): void {
    if (this.#states.size < 200) return;
    for (const [k, v] of this.#states) if (now - v.touchedAt > STATE_TTL_MS) this.#states.delete(k);
  }

  #opts(member: GuildMember): { headers: Record<string, string> } {
    return { headers: actingHeaders(member.id) };
  }

  // ── 資料 ───────────────────────────────────────────────────────────────

  async playlists(member: GuildMember): Promise<MusicPlaylist[]> {
    return (await this.#client.listPlaylists({}, this.#opts(member))).playlists;
  }

  async tracks(member: GuildMember, playlistId: string): Promise<MusicTrack[]> {
    return (await this.#client.listTracks({ playlistPublicId: playlistId }, this.#opts(member)))
      .tracks;
  }

  /** 記住的那個歌單;沒有或已經不存在就丟 MusicError 叫使用者先選。 */
  async current(member: GuildMember): Promise<MusicPlaylist> {
    const s = this.state(member);
    if (!s.playlistId) throw new MusicError('先從下拉選一個歌單。');
    const hit = (await this.playlists(member)).find((p) => p.publicId === s.playlistId);
    if (!hit) {
      s.playlistId = null;
      throw new MusicError('那個歌單已經不存在了,請重新選一個。');
    }
    return hit;
  }

  async findOrCreate(member: GuildMember, name: string): Promise<MusicPlaylist> {
    const wanted = name.trim().toLowerCase();
    const hit = (await this.playlists(member)).find((p) => p.name.toLowerCase() === wanted);
    if (hit) return hit;
    const created = await this.#client.createPlaylist({ name: name.trim() }, this.#opts(member));
    if (!created.playlist) throw new MusicError('建歌單時 hestia 沒有回資料。');
    return created.playlist;
  }

  /**
   * 存一首進歌單。面板上的存歌遇到同一首已在歌單裡會停下(grill Q8);
   * 文字指令要重複存就傳 allowDuplicate。回 true = 真的存了。
   */
  async save(
    member: GuildMember,
    playlist: MusicPlaylist,
    track: ResolvedTrack,
    options: { readonly allowDuplicate?: boolean; readonly position?: number } = {},
  ): Promise<boolean> {
    if (!options.allowDuplicate) {
      const existing = await this.tracks(member, playlist.publicId);
      if (existing.some((t) => t.sourceId === track.id)) return false;
    }
    await this.#client.addTrack(
      {
        ...toProtoTrack(track),
        playlistPublicId: playlist.publicId,
        position: options.position ?? 0,
      },
      this.#opts(member),
    );
    return true;
  }

  async rename(member: GuildMember, playlistId: string, name: string): Promise<MusicPlaylist> {
    const res = await this.#client.renamePlaylist(
      { playlistPublicId: playlistId, name },
      this.#opts(member),
    );
    if (!res.playlist) throw new MusicError('改名時 hestia 沒有回資料。');
    return res.playlist;
  }

  async deletePlaylist(member: GuildMember, playlistId: string): Promise<void> {
    await this.#client.deletePlaylist({ playlistPublicId: playlistId }, this.#opts(member));
    const s = this.state(member);
    if (s.playlistId === playlistId) {
      s.playlistId = null;
      s.selected = [];
      s.page = 1;
    }
  }

  async deleteAll(member: GuildMember): Promise<number> {
    const lists = await this.playlists(member);
    for (const p of lists) {
      await this.#client.deletePlaylist({ playlistPublicId: p.publicId }, this.#opts(member));
    }
    const s = this.state(member);
    s.playlistId = null;
    s.selected = [];
    s.page = 1;
    return lists.length;
  }

  async removeTracks(
    member: GuildMember,
    playlistId: string,
    positions: number[],
  ): Promise<number> {
    const res = await this.#client.removeTracks(
      { playlistPublicId: playlistId, positions },
      this.#opts(member),
    );
    return res.removed;
  }

  async moveTrack(
    member: GuildMember,
    playlistId: string,
    from: number,
    to: number,
  ): Promise<void> {
    await this.#client.moveTrack(
      { playlistPublicId: playlistId, fromPosition: from, toPosition: to },
      this.#opts(member),
    );
  }

  async replaceTrack(
    member: GuildMember,
    playlistId: string,
    position: number,
    track: ResolvedTrack,
  ): Promise<void> {
    await this.#client.replaceTrack(
      { ...toProtoTrack(track), playlistPublicId: playlistId, position },
      this.#opts(member),
    );
  }

  /**
   * 解析網址 / 關鍵字 / 播放清單,插進指定位置(0 = 最後)。
   * 播放清單整份依序插入,受 100 首上限;回加了幾首與被略過幾首。
   */
  async insert(
    member: GuildMember,
    playlist: MusicPlaylist,
    query: string,
    position: number,
  ): Promise<{
    added: number;
    skipped: number;
    first: ResolvedTrack | null;
    source: string | null;
  }> {
    const resolution = await this.#manager.ytdlp.resolve(query);
    const count = (await this.tracks(member, playlist.publicId)).length;
    const room = Math.max(0, MAX_TRACKS - count);
    const candidates = resolution.tracks.slice(0, room);
    let added = 0;
    for (const t of candidates) {
      const at = position > 0 ? position + added : 0;
      await this.#client.addTrack(
        { ...toProtoTrack(t), playlistPublicId: playlist.publicId, position: at },
        this.#opts(member),
      );
      added += 1;
    }
    return {
      added,
      skipped: resolution.tracks.length - added,
      first: resolution.tracks[0] ?? null,
      source: resolution.playlistTitle,
    };
  }

  /** 把一批曲目排進佇列(整個歌單或勾選的),全算操作者點的。 */
  async enqueue(
    target: EnqueueTarget,
    tracks: readonly MusicTrack[],
    label: string,
  ): Promise<APIEmbed> {
    const { member } = target;
    const voiceChannel = member.voice.channel;
    if (!voiceChannel) throw new MusicError('先進一個語音頻道,我再把歌排進去播。');
    if (tracks.length === 0) throw new MusicError(`「${label}」是空的。`);
    const requester = {
      id: member.id,
      name: member.displayName,
      avatarUrl: member.displayAvatarURL({ extension: 'png', size: 128 }),
    };
    const outcome = await this.#manager.enqueueResolved(
      { guild: member.guild, voiceChannel, textChannelId: target.channelId, requester },
      tracks.map((t) => toTrack(t, requester)),
    );
    return queuedEmbed(outcome.tracks, outcome.position, label);
  }

  // ── 第一層:我的歌單 ───────────────────────────────────────────────────

  async overview(member: GuildMember, notice?: APIEmbed): Promise<PanelView> {
    const s = this.state(member);
    const lists = await this.playlists(member);
    if (s.playlistId && !lists.some((p) => p.publicId === s.playlistId)) s.playlistId = null;
    const picked = lists.find((p) => p.publicId === s.playlistId) ?? null;
    const playing = this.#manager.get(member.guild.id)?.current ?? null;

    const embed: APIEmbed =
      lists.length === 0
        ? infoEmbed(
            `你還沒有歌單。按 **➕ 新建** 建一個,之後播歌時按面板的 ❤️ 就能存進去。\n也可以 \`/playlist import <名稱> <YouTube 清單網址>\` 整串匯入。`,
          )
        : {
            color: COLOR.neutral,
            title: `📂 ${member.displayName} 的歌單(${lists.length}/${MAX_PLAYLISTS})`,
            description: lists
              .map(
                (p) =>
                  `${p.publicId === picked?.publicId ? '▸' : '•'} **${p.name}** · ${playlistSummary(p)}`,
              )
              .join('\n'),
            footer: {
              text: picked
                ? `目前選的是「${picked.name}」;從下拉選一個就會進去看內容`
                : '從下拉選一個歌單進去看內容;下面的按鈕作用在選中的歌單上',
            },
          };

    const rows: Rows = [];
    if (lists.length > 0) {
      rows.push({
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.StringSelect,
            custom_id: panelId(PANEL_IDS.pick),
            placeholder: '選一個歌單,進去看內容…',
            min_values: 1,
            max_values: 1,
            options: lists.slice(0, LIMITS.selectOptions).map((p) => ({
              value: p.publicId,
              label: clamp(p.name, LIMITS.selectOptionLabel),
              description: clamp(`${playlistSummary(p)}`, LIMITS.selectOptionDescription),
            })),
          },
        ],
      });
    }
    rows.push(
      row([
        button(PANEL_IDS.new, '➕', '新建', ButtonStyle.Success, lists.length >= MAX_PLAYLISTS),
        button(PANEL_IDS.playall, '▶', '整個排進佇列', ButtonStyle.Primary, !picked),
        button(PANEL_IDS.savecur, '❤️', '存目前這首', ButtonStyle.Secondary, !picked || !playing),
      ]),
      row([
        button(PANEL_IDS.rename, '✏️', '改名', ButtonStyle.Secondary, !picked),
        button(PANEL_IDS.delete, '🗑', '刪除這個歌單', ButtonStyle.Danger, !picked),
        button(PANEL_IDS.clear, '🧹', '刪掉全部歌單', ButtonStyle.Danger, lists.length === 0),
      ]),
    );
    return { embeds: notice ? [notice, embed] : [embed], components: rows };
  }

  // ── 第二層:歌單內容 ───────────────────────────────────────────────────

  async detail(member: GuildMember, notice?: APIEmbed): Promise<PanelView> {
    const s = this.state(member);
    const playlist = await this.current(member);
    const tracks = await this.tracks(member, playlist.publicId);
    const pages = Math.max(1, Math.ceil(tracks.length / PANEL_PAGE_SIZE));
    s.page = Math.min(Math.max(1, s.page), pages);
    // 勾選只保留還存在的位置
    s.selected = s.selected.filter((p) => p >= 1 && p <= tracks.length);
    const pageTracks = tracks.slice((s.page - 1) * PANEL_PAGE_SIZE, s.page * PANEL_PAGE_SIZE);
    const playing = this.#manager.get(member.guild.id)?.current ?? null;

    const width = String(tracks.length).length;
    // 標題截到 60 字:hestia 允許 200 字,25 行不截會超過 embed description 的 4096
    const lines = pageTracks.map(
      (t) =>
        `${s.selected.includes(t.position) ? '☑' : '▫'} \`${String(t.position).padStart(width, ' ')}\` [${clamp(t.title.replace(/[[\]]/g, ''), 60)}](https://www.youtube.com/watch?v=${t.sourceId}) · ${formatDuration(Number(t.durationMs))}`,
    );
    const embed: APIEmbed = {
      color: COLOR.neutral,
      title: `🎵 ${playlist.name}(${tracks.length}/${MAX_TRACKS})`,
      description: lines.length > 0 ? lines.join('\n') : '是空的。按 **➕ 插入** 加歌。',
      footer: {
        text:
          `第 ${s.page}/${pages} 頁` +
          (s.selected.length > 0 ? ` · 勾了 ${s.selected.length} 首` : ' · 先在下拉勾歌,再按動作'),
      },
    };

    const rows: Rows = [];
    if (pageTracks.length > 0) {
      rows.push({
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.StringSelect,
            custom_id: panelId(PANEL_IDS.tracks),
            placeholder: '勾選歌曲(可多選)…',
            min_values: 0,
            max_values: pageTracks.length,
            options: pageTracks.map((t) => ({
              value: String(t.position),
              label: clamp(`${t.position}. ${t.title}`, LIMITS.selectOptionLabel),
              description: clamp(
                `${t.uploader || 'YouTube'} · ${formatDuration(Number(t.durationMs))}`,
                LIMITS.selectOptionDescription,
              ),
              default: s.selected.includes(t.position),
            })),
          },
        ],
      });
    }
    const none = s.selected.length === 0;
    const notOne = s.selected.length !== 1;
    rows.push(
      row([
        button(PANEL_IDS.enqueue, '▶', '排進佇列', ButtonStyle.Primary, none),
        button(PANEL_IDS.remove, '🗑', '刪除', ButtonStyle.Danger, none),
        button(PANEL_IDS.move, '↕', '搬動', ButtonStyle.Secondary, notOne),
        button(PANEL_IDS.replace, '🔁', '抽換', ButtonStyle.Secondary, notOne),
        button(PANEL_IDS.insert, '➕', '插入', ButtonStyle.Success, tracks.length >= MAX_TRACKS),
      ]),
      row([
        button(PANEL_IDS.top, '⏫', '移到最前', ButtonStyle.Secondary, notOne),
        button(PANEL_IDS.bottom, '⏬', '移到最後', ButtonStyle.Secondary, notOne),
        button(PANEL_IDS.pprev, '◀', '上一頁', ButtonStyle.Secondary, s.page <= 1),
        button(PANEL_IDS.pnext, '▶', '下一頁', ButtonStyle.Secondary, s.page >= pages),
        button(PANEL_IDS.back, '↩', '回總覽', ButtonStyle.Secondary),
      ]),
      row([
        button(
          PANEL_IDS.playall,
          '▶',
          '整個排進佇列',
          ButtonStyle.Secondary,
          tracks.length === 0,
          DETAIL_ARG,
        ),
        button(PANEL_IDS.savecur, '❤️', '存目前這首', ButtonStyle.Secondary, !playing, DETAIL_ARG),
        button(PANEL_IDS.rename, '✏️', '改名', ButtonStyle.Secondary, false, DETAIL_ARG),
        button(PANEL_IDS.delete, '🗑', '刪除這個歌單', ButtonStyle.Danger),
      ]),
    );
    return { embeds: notice ? [notice, embed] : [embed], components: rows };
  }

  /** 刪整個歌單的二次確認(grill Q9:只有這個和刪全部要確認)。 */
  confirmDelete(playlist: MusicPlaylist): PanelView {
    return {
      embeds: [
        {
          color: COLOR.error,
          title: `確定要刪掉「${playlist.name}」?`,
          description: `裡面的 ${playlist.trackCount} 首會一起消失,不能復原。`,
        },
      ],
      components: [
        row([
          button(PANEL_IDS.deleteok, '🗑', '刪掉', ButtonStyle.Danger, false, playlist.publicId),
          button(PANEL_IDS.back, '↩', '取消', ButtonStyle.Secondary),
        ]),
      ],
    };
  }

  /** ownerId:只有發起的人能按「全部刪掉」。`!pl clear` 的確認訊息是公開的,別人按了不能刪到自己的歌單。 */
  confirmClear(lists: readonly MusicPlaylist[], ownerId: string): PanelView {
    return {
      embeds: [
        {
          color: COLOR.error,
          title: '確定要刪掉全部歌單?',
          description:
            lists.map((p) => `• ${p.name}(${p.trackCount} 首)`).join('\n') +
            '\n\n這個動作不能復原。',
        },
      ],
      components: [
        row([
          button(PANEL_IDS.clear, '🧹', '全部刪掉', ButtonStyle.Danger, false, ownerId),
          button(PANEL_IDS.back, '↩', '取消', ButtonStyle.Secondary),
        ]),
      ],
    };
  }

  // ── 從佇列存歌(grill Q8) ─────────────────────────────────────────────

  /** 佇列檢視按 ❤️:勾佇列裡的歌(最多 25 首)。 */
  queuePickView(tracks: readonly Track[]): PanelView {
    const shown = tracks.slice(0, LIMITS.selectOptions);
    if (shown.length === 0) {
      return { embeds: [infoEmbed('佇列裡沒有歌可以存。')], components: [] };
    }
    return {
      embeds: [
        infoEmbed(
          `勾選要存進歌單的歌(這一頁最多 ${LIMITS.selectOptions} 首)。` +
            (tracks.length > shown.length
              ? `\n後面 ${tracks.length - shown.length} 首請翻頁再存。`
              : ''),
        ),
      ],
      components: [
        {
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.StringSelect,
              custom_id: panelId(PANEL_IDS.qpick),
              placeholder: '勾選歌曲(可多選)…',
              min_values: 1,
              max_values: shown.length,
              options: shown.map((t, i) => ({
                value: `${i}:${t.id}`,
                label: clamp(t.title, LIMITS.selectOptionLabel),
                description: clamp(
                  `${t.requestedBy.name} 點的 · ${formatDuration(t.durationMs)}`,
                  LIMITS.selectOptionDescription,
                ),
              })),
            },
          ],
        },
      ],
    };
  }

  /** 勾完歌後:選要存進哪個歌單(含「建新的」)。 */
  async saveToView(member: GuildMember, count: number): Promise<PanelView> {
    const lists = await this.playlists(member);
    const options = lists.slice(0, LIMITS.selectOptions - 1).map((p) => ({
      value: p.publicId,
      label: clamp(p.name, LIMITS.selectOptionLabel),
      description: clamp(`${playlistSummary(p)}`, LIMITS.selectOptionDescription),
    }));
    options.push({
      value: '__new__',
      label: `➕ 建立「${DEFAULT_PLAYLIST_NAME}」並存入`,
      description: '還沒有合適的歌單時用這個',
    });
    return {
      embeds: [infoEmbed(`要把這 **${count}** 首存到哪個歌單?`)],
      components: [
        {
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.StringSelect,
              custom_id: panelId(PANEL_IDS.qsaveto),
              placeholder: '選一個歌單…',
              min_values: 1,
              max_values: 1,
              options,
            },
          ],
        },
      ],
    };
  }

  /** 把 pendingSave 的歌全部存進歌單,已在歌單裡的略過。 */
  async savePending(
    member: GuildMember,
    playlist: MusicPlaylist,
  ): Promise<{ saved: number; dup: number }> {
    const s = this.state(member);
    const pending = s.pendingSave;
    s.pendingSave = [];
    const existing = new Set((await this.tracks(member, playlist.publicId)).map((t) => t.sourceId));
    let saved = 0;
    let dup = 0;
    for (const t of pending) {
      if (existing.has(t.id)) {
        dup += 1;
        continue;
      }
      await this.#client.addTrack(
        { ...toProtoTrack(t), playlistPublicId: playlist.publicId, position: 0 },
        this.#opts(member),
      );
      existing.add(t.id);
      saved += 1;
    }
    return { saved, dup };
  }

  // ── 彈窗 ───────────────────────────────────────────────────────────────

  modal(
    action: ModalAction,
    context: { name?: string; max?: number; title?: string; layer?: PanelLayer },
  ): APIModalInteractionResponseCallbackData {
    const input = (
      id: string,
      label: string,
      options: {
        placeholder?: string;
        value?: string | undefined;
        required?: boolean;
        max?: number;
      },
    ): APIActionRowComponent<APITextInputComponent> => {
      const field: APITextInputComponent = {
        type: ComponentType.TextInput,
        custom_id: id,
        label: clamp(label, LIMITS.modalInputLabel),
        style: TextInputStyle.Short,
        required: options.required ?? true,
      };
      if (options.placeholder) field.placeholder = options.placeholder;
      if (options.value) field.value = options.value;
      if (options.max) field.max_length = options.max;
      return { type: ComponentType.ActionRow, components: [field] };
    };
    switch (action) {
      case 'new':
        return {
          custom_id: `${MODAL_PREFIX}new`,
          title: '新建歌單',
          components: [input('name', '歌單名稱(1–40 字)', { max: 40 })],
        };
      case 'rename':
        return {
          custom_id: `${MODAL_PREFIX}rename${context.layer === 'detail' ? `:${DETAIL_ARG}` : ''}`,
          title: clamp(`改名:${context.name ?? ''}`, LIMITS.modalTitle),
          components: [input('name', '新名稱(1–40 字)', { max: 40, value: context.name })],
        };
      case 'move':
        return {
          custom_id: `${MODAL_PREFIX}move`,
          title: clamp(`搬動:${context.title ?? ''}`, LIMITS.modalTitle),
          components: [
            input('position', `放到第幾位(1–${context.max ?? MAX_TRACKS})`, {
              placeholder: '1 = 最前面',
              max: 3,
            }),
          ],
        };
      case 'replace':
        return {
          custom_id: `${MODAL_PREFIX}replace`,
          title: clamp(`抽換:${context.title ?? ''}`, LIMITS.modalTitle),
          components: [
            input('query', '換成哪首(YouTube 網址或關鍵字)', {
              placeholder: '關鍵字會取搜尋第一筆',
              max: 300,
            }),
          ],
        };
      case 'insert':
        return {
          custom_id: `${MODAL_PREFIX}insert`,
          title: '插入歌曲',
          components: [
            input('query', '要插哪首(網址、關鍵字或播放清單網址)', {
              placeholder: '播放清單會整份依序插入',
              max: 300,
            }),
            input('position', '插在第幾位(留空 = 最後)', {
              placeholder: `1–${(context.max ?? 0) + 1}`,
              required: false,
              max: 3,
            }),
          ],
        };
      default:
        throw new MusicError('沒有這種彈窗。');
    }
  }

  // ── 小工具 ─────────────────────────────────────────────────────────────

  expired(): MusicError {
    return new MusicError('面板已過期,請重開 📂 我的歌單。');
  }

  warn(message: string, fields: Record<string, unknown>): void {
    this.#log.warn(message, fields);
  }
}

// ── 轉換 ─────────────────────────────────────────────────────────────────

export function toProtoTrack(t: ResolvedTrack): {
  source: string;
  sourceId: string;
  title: string;
  uploader: string;
  durationMs: bigint;
  thumbnailUrl: string;
} {
  return {
    source: 'youtube',
    sourceId: t.id,
    title: t.title,
    uploader: t.uploader,
    durationMs: BigInt(t.durationMs),
    thumbnailUrl: t.thumbnailUrl,
  };
}

export function toTrack(t: MusicTrack, requestedBy: Track['requestedBy']): Track {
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

/**
 * 歌單的「幾首 · 總長」。空歌單只寫 0 首:formatDuration(0) 是給單曲用的「直播」,
 * 放在總長上會讓空歌單看起來像一場直播。
 */
export function playlistSummary(p: Pick<MusicPlaylist, 'trackCount' | 'totalDurationMs'>): string {
  const count = Number(p.trackCount);
  if (count === 0) return '0 首';
  return `${count} 首 · ${formatDuration(Number(p.totalDurationMs))}`;
}

export function parsePosition(raw: string, max: number): number | null {
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(n) || n < 1) return null;
  return Math.min(n, max);
}

function row(components: APIButtonComponentWithCustomId[]): Rows[number] {
  return { type: ComponentType.ActionRow, components };
}

function button(
  action: PanelAction,
  emoji: string,
  label: string,
  style: ButtonStyle.Primary | ButtonStyle.Secondary | ButtonStyle.Success | ButtonStyle.Danger,
  disabled = false,
  arg?: string,
): APIButtonComponentWithCustomId {
  return {
    type: ComponentType.Button,
    custom_id: panelId(action, arg),
    style,
    emoji: { name: emoji },
    label,
    disabled,
  };
}
