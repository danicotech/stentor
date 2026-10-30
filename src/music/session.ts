// 一個伺服器的播放 session:從 bot 進語音頻道到離開為止。
//
// 這是 stentor「不存狀態」那條定位的刻意例外(notes/2026-10-31 grill Q1):
// 佇列與語音連線是 Discord 那一側的即時狀態,不是業務結果,bot 重啟後消失
// 是正常的。真正要留的東西(個人歌單)仍然在 hestia。
//
// 狀態轉移只有兩個入口:
//   - 使用者的操作(enqueue / skip / previous / pause / stop …)
//   - AudioPlayer 進入 Idle(一首播完或失敗)
// 兩者都收斂到 #advance(),所以「下一首是誰」的規則只寫一次。

import {
  AudioPlayerStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  type AudioPlayer,
  type AudioResource,
  type DiscordGatewayAdapterCreator,
  type VoiceConnection,
} from '@discordjs/voice';
import { EventEmitter } from 'node:events';

import type { Logger } from '../shared/log.ts';
import type { OpenStream, YtDlp } from './ytdlp.ts';
import {
  MAX_HISTORY,
  VOLUME_DEFAULT,
  VOLUME_MAX,
  VOLUME_MIN,
  type LoopMode,
  type Track,
} from './types.ts';

export type EndReason = 'stopped' | 'queue_empty' | 'channel_empty' | 'disconnected' | 'shutdown';

export interface SessionEvents {
  /** 任何會改變面板外觀的事:換歌、暫停、音量、佇列增減。 */
  change: [];
  trackStart: [track: Track];
  trackError: [track: Track, reason: string];
  ended: [reason: EndReason];
}

export interface SessionOptions {
  readonly guildId: string;
  readonly voiceChannelId: string;
  readonly textChannelId: string;
  readonly adapterCreator: DiscordGatewayAdapterCreator;
  readonly ytdlp: YtDlp;
  /** 佇列空或頻道沒人多久後離開。 */
  readonly idleLeaveMs: number;
  /** 進頻道當下、不含 bot 的人數。 */
  readonly humanCount: number;
  /** 進頻道當下、不含 bot 的成員 id(輪流點歌時用來判斷點歌人還在不在)。 */
  readonly humanIds?: readonly string[];
  readonly log: Logger;
}

/**
 * 輪流規則的核心:在 queue 裡挑下一首的索引。
 * 1. 只看點歌人還在語音頻道裡的歌(present 為空代表不知道,全都算在)
 * 2. 給最久沒輪到的人(從沒輪到過的最優先);同一人取他最早點的那首
 * 3. 在場的人都沒歌 → 退回看全部
 */
function pickNext(
  queue: readonly Track[],
  turns: ReadonlyMap<string, number>,
  present: ReadonlySet<string>,
): number {
  const choose = (filterPresent: boolean): number => {
    let best = -1;
    let bestTurn = Number.POSITIVE_INFINITY;
    for (let i = 0; i < queue.length; i += 1) {
      const id = (queue[i] as Track).requestedBy.id;
      if (filterPresent && present.size > 0 && !present.has(id)) continue;
      const turn = turns.get(id) ?? -1;
      if (turn < bestTurn) {
        best = i;
        bestTurn = turn;
      }
    }
    return best;
  };
  const picked = choose(true);
  return picked >= 0 ? picked : choose(false);
}

const CONNECT_TIMEOUT_MS = 20_000;
const RECONNECT_GRACE_MS = 5_000;

export class GuildSession extends EventEmitter<SessionEvents> {
  readonly guildId: string;
  /** 點歌的文字頻道;面板貼在這裡。 */
  textChannelId: string;

  readonly queue: Track[] = [];
  readonly history: Track[] = [];
  current: Track | null = null;
  volume = VOLUME_DEFAULT;
  loop: LoopMode = 'off';
  /** 面板訊息的 id;同一個 session 只有一則,換歌就地編輯。 */
  panelMessageId: string | null = null;
  /** 最近一次操作的描述(「小明 跳過了 …」),顯示在面板 footer 讓其他人知道是誰按的。 */
  lastAction: string | null = null;
  /**
   * session 結束當下還沒播完的歌(正在播的那首排第一)。
   * 給不帶參數的 `!p` / `/play` 用:把上次的拿出來接著播(2026-10-31 使用者要求)。
   */
  leftover: readonly Track[] = [];

  readonly #player: AudioPlayer;
  readonly #connection: VoiceConnection;
  readonly #ytdlp: YtDlp;
  readonly #idleLeaveMs: number;
  readonly #log: Logger;

  #resource: AudioResource<Track> | null = null;
  #stream: OpenStream | null = null;
  /**
   * 預抓的下一首(效能):yt-dlp 的抽取要 5–8 秒,換歌時最難熬的就是這段。
   * 目前這首一開始播,就把「接下來那首」的串流先開起來;ffmpeg 的 stdout 沒人讀,
   * OS 的 pipe 填滿後兩個子程序會自然停在那裡等,不會把整首歌抓完。
   * 真的輪到它時直接接上,換歌幾乎零等待。
   */
  #prefetch: { readonly track: Track; readonly opened: OpenStream } | null = null;
  #prefetchTimer: NodeJS.Timeout | null = null;
  #humans: number;
  /** 目前在語音頻道裡的人(不含 bot)。空集合代表「不知道」,那就不過濾。 */
  #presentIds = new Set<string>();
  /**
   * 公平輪流(2026-10-31 使用者規則):每個人的歌算在自己的清單上,一首播完就換
   * 下一位。實作:記每個點歌人上一次輪到的序號,下一首永遠給「最久沒輪到」的人,
   * 同一人的歌維持點歌順序;點歌人不在語音頻道時先跳過他,其他人都沒歌才回頭播。
   */
  readonly #lastTurn = new Map<string, number>();
  #turnCounter = 0;
  #idleTimer: NodeJS.Timeout | null = null;
  #destroyed = false;
  /** 我們自己叫 player.stop() 時設上,讓 Idle 事件知道這不是「播完了」。 */
  #ignoreNextIdle = false;
  /** 這一首已經失敗,播完(其實是沒播)之後不要因為單曲循環再播一次。 */
  #currentFailed = false;

  constructor(options: SessionOptions) {
    super();
    this.guildId = options.guildId;
    this.textChannelId = options.textChannelId;
    this.#ytdlp = options.ytdlp;
    this.#idleLeaveMs = options.idleLeaveMs;
    this.#humans = options.humanCount;
    if (options.humanIds) this.#presentIds = new Set(options.humanIds);
    this.#log = options.log.child({ component: 'music', guild_id: options.guildId });

    this.#player = createAudioPlayer({
      // 沒人訂閱時照播不停:語音連線重連的空檔不該把歌卡住。
      behaviors: { noSubscriber: NoSubscriberBehavior.Play },
    });
    this.#player.on('stateChange', (before, after) => {
      if (after.status === AudioPlayerStatus.Idle && before.status !== AudioPlayerStatus.Idle) {
        this.#onIdle();
        return;
      }
      if (
        after.status === AudioPlayerStatus.Paused ||
        after.status === AudioPlayerStatus.AutoPaused ||
        before.status === AudioPlayerStatus.Paused ||
        before.status === AudioPlayerStatus.AutoPaused
      ) {
        this.emit('change');
      }
    });
    this.#player.on('error', (err) => {
      const track = this.current;
      this.#log.warn('播放器錯誤', { error: err.message, track_id: track?.id });
      if (track && !this.#currentFailed) {
        this.#currentFailed = true;
        this.emit('trackError', track, '播放中斷:' + err.message);
      }
    });

    this.#connection = joinVoiceChannel({
      guildId: options.guildId,
      channelId: options.voiceChannelId,
      adapterCreator: options.adapterCreator,
      selfDeaf: true,
      selfMute: false,
    });
    this.#connection.subscribe(this.#player);
    this.on('change', () => this.#schedulePrefetch());
    this.#connection.on(VoiceConnectionStatus.Disconnected, () => {
      void this.#onDisconnected();
    });
    this.#connection.on('error', (err) => {
      this.#log.warn('語音連線錯誤', { error: err.message });
    });
  }

  /** 等到真的連上。失敗就把自己收掉,呼叫端只會看到例外。 */
  async connect(): Promise<void> {
    try {
      await entersState(this.#connection, VoiceConnectionStatus.Ready, CONNECT_TIMEOUT_MS);
    } catch (err) {
      this.destroy('disconnected');
      throw err instanceof Error ? err : new Error(String(err));
    }
    this.#reviewIdle();
  }

  get voiceChannelId(): string {
    return this.#connection.joinConfig.channelId ?? '';
  }

  /**
   * 搬到另一個語音頻道,佇列與正在播的歌都保留。
   *
   * 規則(2026-10-31):bot 無條件跟著點歌的人走,不管它現在在哪個頻道、
   * 有沒有在播。舞台頻道也一樣,發言權由 manager 在搬完之後處理。
   */
  async moveTo(channelId: string, humanCount: number, humanIds?: readonly string[]): Promise<void> {
    if (this.#destroyed || this.voiceChannelId === channelId) return;
    this.#connection.rejoin({ ...this.#connection.joinConfig, channelId });
    await entersState(this.#connection, VoiceConnectionStatus.Ready, CONNECT_TIMEOUT_MS);
    this.#humans = humanCount;
    if (humanIds) this.#presentIds = new Set(humanIds);
    this.#reviewIdle();
    this.emit('change');
  }

  get paused(): boolean {
    const status = this.#player.state.status;
    return status === AudioPlayerStatus.Paused || status === AudioPlayerStatus.AutoPaused;
  }

  get destroyed(): boolean {
    return this.#destroyed;
  }

  /** 目前這首播了多久。 */
  get elapsedMs(): number {
    return this.#resource?.playbackDuration ?? 0;
  }

  /** 佇列(不含正在播的)總長度。 */
  get queueDurationMs(): number {
    return this.queue.reduce((sum, t) => sum + t.durationMs, 0);
  }

  /** 回傳第一首在佇列裡的位置(1 起算);0 代表直接開始播了。 */
  enqueue(tracks: readonly Track[]): number {
    if (tracks.length === 0) return 0;
    const startsNow = this.current === null;
    this.queue.push(...tracks);
    if (startsNow) {
      this.#advance('ended');
      return 0;
    }
    this.emit('change');
    this.#reviewIdle();
    const first = tracks[0] as Track;
    return this.playOrder().indexOf(first) + 1;
  }

  /** 跳到下一首。沒有在播就回 false。 */
  skip(): boolean {
    if (!this.current) return false;
    this.#advance('skip');
    return true;
  }

  /** 回到上一首;正在播的那首塞回佇列最前面。沒有歷史就回 false。 */
  previous(): boolean {
    const prev = this.history.pop();
    if (!prev) return false;
    if (this.current) this.queue.unshift(this.current);
    this.#play(prev);
    return true;
  }

  /** 這一首從頭再播一次。沒有在播回 false。 */
  restart(): boolean {
    if (!this.current) return false;
    this.#play(this.current);
    return true;
  }

  /** 暫停 ↔ 繼續。回傳切換後的狀態;沒有在播回 null。 */
  togglePause(): 'paused' | 'playing' | null {
    if (!this.current) return null;
    if (this.paused) {
      this.#player.unpause();
      return 'playing';
    }
    this.#player.pause(true);
    return 'paused';
  }

  setVolume(value: number): number {
    const clamped = Math.max(VOLUME_MIN, Math.min(VOLUME_MAX, Math.round(value)));
    this.volume = clamped;
    this.#resource?.volume?.setVolume(clamped / 100);
    this.emit('change');
    return clamped;
  }

  shuffle(): number {
    for (let i = this.queue.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const a = this.queue[i] as Track;
      this.queue[i] = this.queue[j] as Track;
      this.queue[j] = a;
    }
    this.emit('change');
    return this.queue.length;
  }

  setLoop(mode: LoopMode): void {
    this.loop = mode;
    this.emit('change');
  }

  cycleLoop(): LoopMode {
    const next: Record<LoopMode, LoopMode> = { off: 'one', one: 'all', all: 'off' };
    this.setLoop(next[this.loop]);
    return this.loop;
  }

  /** 佇列裡拿掉第 n 首(1 起算)。 */
  removeAt(position: number): Track | null {
    const target = this.playOrder()[position - 1];
    if (!target) return null;
    const index = this.queue.indexOf(target);
    if (index >= 0) this.queue.splice(index, 1);
    this.emit('change');
    return target;
  }

  /** 直接播播放順序裡的第 n 首(1 起算);其他歌留在佇列裡,輪到再播。 */
  jumpTo(position: number): Track | null {
    const target = this.playOrder()[position - 1];
    if (!target) return null;
    const index = this.queue.indexOf(target);
    if (index >= 0) this.queue.splice(index, 1);
    if (this.current) this.#pushHistory(this.current);
    this.#play(target);
    return target;
  }

  /**
   * 實際的播放順序(輪流規則算出來的),給佇列檢視與「接下來」用。
   * 不改任何狀態:在副本上模擬。500 首是 O(n²),幾毫秒的事。
   */
  playOrder(): Track[] {
    const remaining = [...this.queue];
    const turns = new Map(this.#lastTurn);
    let counter = this.#turnCounter;
    const order: Track[] = [];
    while (remaining.length > 0) {
      const index = pickNext(remaining, turns, this.#presentIds);
      const [track] = remaining.splice(index, 1);
      if (!track) break;
      counter += 1;
      turns.set(track.requestedBy.id, counter);
      order.push(track);
    }
    return order;
  }

  clearQueue(): number {
    const n = this.queue.length;
    this.queue.length = 0;
    this.emit('change');
    return n;
  }

  /** 記下是誰做了什麼,並讓面板重畫。 */
  note(text: string): void {
    this.lastAction = text;
    this.emit('change');
  }

  /** 語音頻道人數變了(不含 bot)。0 就開始倒數離開。 */
  updateHumans(count: number, ids?: readonly string[]): void {
    this.#humans = count;
    if (ids) {
      this.#presentIds = new Set(ids);
      // 誰在不在會改變「下一首是誰」
      this.emit('change');
    }
    this.#reviewIdle();
  }

  /** 使用者按停止:清空、離開、結束 session。 */
  stop(): void {
    this.destroy('stopped');
  }

  destroy(reason: EndReason): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
    if (this.#prefetchTimer) clearTimeout(this.#prefetchTimer);
    this.#prefetchTimer = null;
    this.#dropPrefetch();
    this.#stopStream();
    this.#ignoreNextIdle = true;
    this.#player.stop(true);
    if (this.#connection.state.status !== VoiceConnectionStatus.Destroyed) {
      this.#connection.destroy();
    }
    this.leftover = this.current ? [this.current, ...this.playOrder()] : this.playOrder();
    this.queue.length = 0;
    this.history.length = 0;
    this.current = null;
    this.#log.info('session 結束', { reason, leftover: this.leftover.length });
    this.emit('ended', reason);
    this.removeAllListeners();
  }

  // ── 內部 ───────────────────────────────────────────────────────────────

  /**
   * 決定下一首。'ended' 是自然播完(單曲循環會重播),'skip' 是人為跳過。
   */
  #advance(reason: 'ended' | 'skip'): void {
    if (this.#destroyed) return;
    const finished = this.current;

    if (finished) {
      if (this.loop === 'one' && reason === 'ended' && !this.#currentFailed) {
        this.#play(finished);
        return;
      }
      this.#pushHistory(finished);
      if (this.loop === 'all' && !this.#currentFailed) this.queue.push(finished);
    }

    const nextIndex =
      this.queue.length > 0 ? pickNext(this.queue, this.#lastTurn, this.#presentIds) : -1;
    const next = nextIndex >= 0 ? this.queue.splice(nextIndex, 1)[0] : undefined;
    if (!next) {
      this.current = null;
      this.#stopStream();
      if (this.#player.state.status !== AudioPlayerStatus.Idle) {
        this.#ignoreNextIdle = true;
        this.#player.stop(true);
      }
      this.#resource = null;
      this.emit('change');
      this.#reviewIdle();
      return;
    }
    this.#play(next);
  }

  #play(track: Track): void {
    if (this.#destroyed) return;
    // 先開新串流、交給 player,最後才關舊的:順序反過來的話,舊串流一結束
    // player 就進 Idle,#advance 會搶在這裡之前再跳一首。
    const previous = this.#stream;
    const opened = this.#takePrefetched(track) ?? this.#ytdlp.openStream(track.url);
    this.#stream = opened;
    this.#currentFailed = false;

    const resource = createAudioResource<Track>(opened.stream, {
      inputType: StreamType.Raw,
      inlineVolume: true,
      metadata: track,
    });
    resource.volume?.setVolume(this.volume / 100);
    this.#resource = resource;
    this.current = track;
    this.#turnCounter += 1;
    this.#lastTurn.set(track.requestedBy.id, this.#turnCounter);
    // 換歌時如果本來是暫停的,先讓 player 知道新資源,再維持暫停會讓人困惑;
    // 使用者的直覺是「換了一首就該播」,所以一律從播放狀態開始。
    this.#player.play(resource);
    previous?.stop();

    this.#log.info('開始播放', { track_id: track.id, title: track.title });
    this.emit('trackStart', track);
    this.emit('change');
    this.#reviewIdle();

    void opened.failure.then((message) => {
      if (message === null || this.#destroyed || this.#stream !== opened) return;
      this.#currentFailed = true;
      this.#log.warn('曲目無法播放', { track_id: track.id, reason: message });
      this.emit('trackError', track, message);
    });
  }

  #onIdle(): void {
    if (this.#ignoreNextIdle) {
      this.#ignoreNextIdle = false;
      return;
    }
    this.#advance('ended');
  }

  #pushHistory(track: Track): void {
    this.history.push(track);
    if (this.history.length > MAX_HISTORY) this.history.shift();
  }

  /** 接下來會播誰:單曲循環就是自己,否則是佇列第一首。 */
  #upcoming(): Track | null {
    if (this.loop === 'one' && this.current) return this.current;
    if (this.queue.length === 0) return null;
    return this.queue[pickNext(this.queue, this.#lastTurn, this.#presentIds)] ?? null;
  }

  /**
   * 對準預抓目標。延遲一秒再動手:連續的佇列變動(例如一次排 500 首、打亂)
   * 只會開一次子程序;也讓正在播的那首先把自己的抽取跑完。
   */
  #schedulePrefetch(): void {
    if (this.#destroyed) return;
    if (this.#prefetchTimer) clearTimeout(this.#prefetchTimer);
    this.#prefetchTimer = setTimeout(() => {
      this.#prefetchTimer = null;
      this.#prefetchUpcoming();
    }, 1000);
    this.#prefetchTimer.unref();
  }

  #prefetchUpcoming(): void {
    if (this.#destroyed || !this.current) {
      this.#dropPrefetch();
      return;
    }
    const target = this.#upcoming();
    if (!target) {
      this.#dropPrefetch();
      return;
    }
    if (this.#prefetch?.track.id === target.id) return;
    this.#dropPrefetch();
    const opened = this.#ytdlp.openStream(target.url);
    const entry = { track: target, opened };
    this.#prefetch = entry;
    this.#log.debug('預抓下一首', { track_id: target.id });
    void opened.failure.then((message) => {
      // 預抓失敗就丟掉;輪到它時會重新開一次,錯誤那時再回報給使用者。
      if (message !== null && this.#prefetch === entry) this.#dropPrefetch();
    });
  }

  /** 要播的剛好是預抓的那首就直接拿來用。 */
  #takePrefetched(track: Track): OpenStream | null {
    const entry = this.#prefetch;
    if (!entry || entry.track.id !== track.id) return null;
    this.#prefetch = null;
    this.#log.debug('使用預抓的串流', { track_id: track.id });
    return entry.opened;
  }

  #dropPrefetch(): void {
    this.#prefetch?.opened.stop();
    this.#prefetch = null;
  }

  #stopStream(): void {
    this.#stream?.stop();
    this.#stream = null;
  }

  /** 沒東西播、或頻道裡只剩 bot → 開始倒數;反之取消倒數。 */
  #reviewIdle(): void {
    if (this.#destroyed) return;
    const shouldIdle = this.current === null || this.#humans === 0;
    if (shouldIdle && !this.#idleTimer) {
      this.#idleTimer = setTimeout(() => {
        this.#idleTimer = null;
        this.destroy(this.current === null ? 'queue_empty' : 'channel_empty');
      }, this.#idleLeaveMs);
      this.#idleTimer.unref();
    } else if (!shouldIdle && this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }

  /** 被踢、被移動、或網路斷線。給它幾秒看會不會自己回來,不會就收掉。 */
  async #onDisconnected(): Promise<void> {
    if (this.#destroyed) return;
    try {
      await Promise.race([
        entersState(this.#connection, VoiceConnectionStatus.Signalling, RECONNECT_GRACE_MS),
        entersState(this.#connection, VoiceConnectionStatus.Connecting, RECONNECT_GRACE_MS),
      ]);
      // 正在重連(多半是被移到別的頻道)。
    } catch {
      this.destroy('disconnected');
    }
  }
}
