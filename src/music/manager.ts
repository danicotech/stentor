// 所有伺服器的 session 總表,以及「誰可以操作」的規則。
//
// 指令層與面板層只跟這裡講話,不直接 new GuildSession。
// 事件往外轉發時帶著 session,訂閱者(面板)用它找回要編輯哪則訊息。

import {
  ChannelType,
  PermissionFlagsBits,
  type Guild,
  type GuildMember,
  type VoiceBasedChannel,
} from 'discord.js';
import { EventEmitter } from 'node:events';

import type { Logger } from '../shared/log.ts';
import { DEFAULT_CARD_CHOICE, type CardChoice } from './card.ts';
import { GuildSession, type EndReason } from './session.ts';
import type { Requester, Track } from './types.ts';
import type { YtDlp } from './ytdlp.ts';

export interface ManagerEvents {
  change: [session: GuildSession];
  trackStart: [session: GuildSession, track: Track];
  trackError: [session: GuildSession, track: Track, reason: string];
  ended: [session: GuildSession, reason: EndReason];
}

export interface PlayRequest {
  readonly guild: Guild;
  readonly voiceChannel: VoiceBasedChannel;
  readonly textChannelId: string;
  readonly query: string;
  readonly requester: Requester;
}

export interface PlayResult {
  readonly tracks: readonly Track[];
  /** 第一首在佇列裡的位置(1 起算);0 = 立刻開始播。 */
  readonly position: number;
  readonly playlistTitle: string | null;
  readonly session: GuildSession;
}

export class MusicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MusicError';
  }
}

export interface ManagerOptions {
  readonly ytdlp: YtDlp;
  readonly idleLeaveMs: number;
  readonly log: Logger;
}

export function humanCountOf(channel: VoiceBasedChannel): number {
  return channel.members.filter((m) => !m.user.bot).size;
}

export function humanIdsOf(channel: VoiceBasedChannel): string[] {
  return channel.members.filter((m) => !m.user.bot).map((m) => m.id);
}

export class MusicManager extends EventEmitter<ManagerEvents> {
  readonly #sessions = new Map<string, GuildSession>();
  /** 每個伺服器上一次 session 結束時沒播完的歌;不帶參數的 /play 會拿回來繼續。 */
  readonly #leftovers = new Map<string, readonly Track[]>();
  /** 每個伺服器的卡片樣板。存記憶體,重啟回預設(grill Q9)。 */
  readonly #cardStyles = new Map<string, CardChoice>();
  readonly #ytdlp: YtDlp;
  readonly #idleLeaveMs: number;
  readonly #log: Logger;

  constructor(options: ManagerOptions) {
    super();
    this.#ytdlp = options.ytdlp;
    this.#idleLeaveMs = options.idleLeaveMs;
    this.#log = options.log;
  }

  get(guildId: string): GuildSession | undefined {
    return this.#sessions.get(guildId);
  }

  get ytdlp(): YtDlp {
    return this.#ytdlp;
  }

  sessions(): Iterable<GuildSession> {
    return this.#sessions.values();
  }

  /** 看一眼上一次沒播完的歌(不拿走)。沒在播的時候 `!q` 顯示這份。 */
  peekLeftover(guildId: string): readonly Track[] {
    return this.#leftovers.get(guildId) ?? [];
  }

  /** 拿走上一次沒播完的歌(拿走就清掉,免得同一批被接兩次)。 */
  takeLeftover(guildId: string): readonly Track[] {
    const tracks = this.#leftovers.get(guildId) ?? [];
    this.#leftovers.delete(guildId);
    return tracks;
  }

  cardStyleOf(guildId: string): CardChoice {
    return this.#cardStyles.get(guildId) ?? DEFAULT_CARD_CHOICE;
  }

  setCardStyle(guildId: string, style: CardChoice): void {
    this.#cardStyles.set(guildId, style);
    const session = this.#sessions.get(guildId);
    if (session) session.emit('change');
  }

  /**
   * 操作權限(2026-10-31 改,取代 grill Q6):只有**正在播這首歌的點歌人**或管理員
   * (Manage Guild)能操作面板與控制指令;同一語音頻道的其他人不行。
   * 沒有在播的時候沒東西好保護,誰都可以。
   */
  canControl(session: GuildSession, member: GuildMember): boolean {
    if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return true;
    const current = session.current;
    if (!current) return true;
    return current.requestedBy.id === member.id;
  }

  async play(request: PlayRequest): Promise<PlayResult> {
    const resolution = await this.#ytdlp.resolve(request.query);
    const tracks: Track[] = resolution.tracks.map((t) => ({
      ...t,
      requestedBy: request.requester,
    }));

    const session = await this.#sessionFor(request);
    const position = session.enqueue(tracks);
    return { tracks, position, playlistTitle: resolution.playlistTitle, session };
  }

  /** 把已經解析好的曲目(例如歌單)排進去。 */
  async enqueueResolved(
    request: Omit<PlayRequest, 'query'>,
    tracks: readonly Track[],
  ): Promise<PlayResult> {
    const session = await this.#sessionFor(request);
    const position = session.enqueue(tracks);
    return { tracks, position, playlistTitle: null, session };
  }

  /** 語音狀態變了:重算 bot 所在頻道的人數。 */
  onVoiceStateUpdate(guild: Guild): void {
    const session = this.#sessions.get(guild.id);
    if (!session) return;
    const channel = guild.channels.cache.get(session.voiceChannelId);
    if (!channel || !channel.isVoiceBased()) return;
    session.updateHumans(humanCountOf(channel), humanIdsOf(channel));
  }

  destroyAll(): void {
    for (const session of [...this.#sessions.values()]) session.destroy('shutdown');
    this.#sessions.clear();
  }

  async #sessionFor(request: Omit<PlayRequest, 'query'>): Promise<GuildSession> {
    const existing = this.#sessions.get(request.guild.id);
    if (existing && !existing.destroyed) {
      existing.textChannelId = request.textChannelId;
      if (existing.voiceChannelId !== request.voiceChannel.id) {
        // 無條件跟著點歌的人走(2026-10-31):正在播也搬,佇列不動。
        try {
          await existing.moveTo(
            request.voiceChannel.id,
            humanCountOf(request.voiceChannel),
            humanIdsOf(request.voiceChannel),
          );
        } catch (err) {
          this.#log.warn('搬到新語音頻道失敗', {
            guild_id: request.guild.id,
            error: err instanceof Error ? err.message : String(err),
          });
          throw new MusicError('搬不進你的語音頻道。檢查一下我有沒有那裡的「連接」權限。');
        }
        await this.#ensureSpeaking(request.guild, request.voiceChannel);
      }
      return existing;
    }

    const session = new GuildSession({
      guildId: request.guild.id,
      voiceChannelId: request.voiceChannel.id,
      textChannelId: request.textChannelId,
      adapterCreator: request.guild.voiceAdapterCreator,
      ytdlp: this.#ytdlp,
      idleLeaveMs: this.#idleLeaveMs,
      humanCount: humanCountOf(request.voiceChannel),
      humanIds: humanIdsOf(request.voiceChannel),
      log: this.#log,
    });
    this.#sessions.set(request.guild.id, session);

    session.on('change', () => this.emit('change', session));
    session.on('trackStart', (track) => this.emit('trackStart', session, track));
    session.on('trackError', (track, reason) => this.emit('trackError', session, track, reason));
    session.on('ended', (reason) => {
      if (this.#sessions.get(request.guild.id) === session) this.#sessions.delete(request.guild.id);
      if (session.leftover.length > 0) this.#leftovers.set(request.guild.id, session.leftover);
      this.emit('ended', session, reason);
    });

    try {
      await session.connect();
    } catch (err) {
      this.#log.error('進語音頻道失敗', {
        guild_id: request.guild.id,
        error: err instanceof Error ? err.message : String(err),
      });
      throw new MusicError('進不去語音頻道。檢查一下我有沒有「連接」與「說話」的權限。');
    }
    await this.#ensureSpeaking(request.guild, request.voiceChannel);
    return session;
  }

  /**
   * 舞台頻道:進去之後預設是觀眾(suppressed),沒人聽得到。
   * 有「管理舞台」權限就直接解除靜音;沒有就舉手申請,等主持人放行。
   */
  async #ensureSpeaking(guild: Guild, channel: VoiceBasedChannel): Promise<void> {
    if (channel.type !== ChannelType.GuildStageVoice) return;
    try {
      const me = await guild.members.fetchMe();
      try {
        await me.voice.setSuppressed(false);
      } catch {
        await me.voice.setRequestToSpeak(true);
        this.#log.info('舞台頻道:已舉手申請發言,等主持人放行', { guild_id: guild.id });
      }
    } catch (err) {
      this.#log.warn('舞台頻道發言權處理失敗', {
        guild_id: guild.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
