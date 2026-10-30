// yt-dlp 與 ffmpeg 子程序的封裝。
//
// 為什麼不用 discord-player / DisTube / Lavalink:2026-10 的調查結論是
// discord-player 官方放棄 YouTube、play-dl 與 ytdl-core 已停更、Lavalink 的
// youtube-source 正式版壞著;yt-dlp 是整個生態裡唯一被最多人、最快修的
// YouTube 抽取器。所以這裡直接 spawn yt-dlp,把音訊從 stdout 餵給 ffmpeg
// 轉成 48kHz 立體聲 PCM,再交給 @discordjs/voice 編成 opus。
//
// 兩個子程序都用 `windowsHide: true`,否則在 Windows 上每播一首就跳一個黑視窗。

import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

import type { Logger } from '../shared/log.ts';
import { MAX_PLAYLIST_IMPORT, type ResolvedTrack } from './types.ts';

export class YtDlpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'YtDlpError';
  }
}

export interface Resolution {
  readonly tracks: readonly ResolvedTrack[];
  /** 來源是播放清單時的清單名稱;單曲或搜尋為 null。 */
  readonly playlistTitle: string | null;
}

export interface OpenStream {
  /** 48kHz、2 聲道、s16le 的 PCM。 */
  readonly stream: Readable;
  /** yt-dlp 結束時解析:null = 正常,字串 = 給使用者看的失敗原因。 */
  readonly failure: Promise<string | null>;
  stop(): void;
}

export interface YtDlpOptions {
  readonly ytDlpPath: string;
  readonly ffmpegPath: string;
  readonly log: Logger;
  /** 解析(搜尋 / 讀 metadata)的逾時。 */
  readonly resolveTimeoutMs?: number;
}

/** yt-dlp `--dump-single-json` 的輸出,只列我們會看的欄位。 */
interface RawEntry {
  readonly _type?: string;
  readonly ie_key?: string;
  readonly id?: string;
  readonly title?: string;
  readonly duration?: number | null;
  readonly uploader?: string | null;
  readonly channel?: string | null;
  readonly url?: string;
  readonly webpage_url?: string;
  readonly entries?: readonly (RawEntry | null)[];
}

const DEFAULT_RESOLVE_TIMEOUT_MS = 30_000;
/** 留 stderr 的尾巴給錯誤訊息用;整段留著會把 log 塞爆。 */
const STDERR_TAIL_BYTES = 4096;

function baseArgs(): string[] {
  return [
    '--ignore-config',
    '--no-warnings',
    '--no-progress',
    '--no-check-certificates',
    '--socket-timeout',
    '10',
    '--retries',
    '2',
    // yt-dlp 需要 JS runtime 解 YouTube 的 n-challenge,預設找 Deno;
    // 指到自己這顆 node 就不用另外裝東西(Node ≥ 22 可用)。
    '--js-runtimes',
    `node:${process.execPath}`,
  ];
}

export function isUrl(query: string): boolean {
  return /^https?:\/\//i.test(query.trim());
}

/** 把 yt-dlp 的 stderr 翻成使用者看得懂的一句話。 */
export function explainFailure(stderr: string): string {
  const text = stderr.toLowerCase();
  if (text.includes('sign in to confirm')) {
    return 'YouTube 要求登入才給這部影片(bot 檢查),目前播不了';
  }
  if (text.includes('age-restricted') || text.includes('age restricted')) {
    return '這部影片有年齡限制,要登入才能播';
  }
  if (text.includes('private video')) return '這是私人影片';
  if (text.includes('video unavailable') || text.includes('not available')) {
    return '影片不存在、已被移除,或這個地區看不到';
  }
  if (text.includes('is live') || text.includes('live event')) {
    return '直播還沒開始';
  }
  if (text.includes('no video results') || text.includes('did not return any')) {
    return '找不到符合的影片';
  }
  const last = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('ERROR'))
    .pop();
  return last ? last.replace(/^ERROR:\s*/, '').slice(0, 200) : '取得影片資訊失敗';
}

function thumbnailOf(id: string): string {
  // 固定用 hqdefault:每部影片都有,maxresdefault 不一定存在。
  // 卡片要高解析時自己試 maxres,失敗再退回這個。
  return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

function toTrack(entry: RawEntry): ResolvedTrack | null {
  if (entry.ie_key && entry.ie_key !== 'Youtube') return null;
  const id = entry.id;
  if (!id) return null;
  const url = entry.webpage_url ?? entry.url ?? `https://www.youtube.com/watch?v=${id}`;
  const seconds =
    typeof entry.duration === 'number' && Number.isFinite(entry.duration) ? entry.duration : 0;
  return {
    id,
    url,
    title: entry.title?.trim() || '(無標題)',
    uploader: entry.uploader?.trim() || entry.channel?.trim() || '',
    durationMs: Math.max(0, Math.round(seconds * 1000)),
    thumbnailUrl: thumbnailOf(id),
  };
}

export class YtDlp {
  readonly #ytDlpPath: string;
  readonly #ffmpegPath: string;
  readonly #log: Logger;
  readonly #resolveTimeoutMs: number;

  constructor(options: YtDlpOptions) {
    this.#ytDlpPath = options.ytDlpPath;
    this.#ffmpegPath = options.ffmpegPath;
    this.#log = options.log.child({ component: 'ytdlp' });
    this.#resolveTimeoutMs = options.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
  }

  /**
   * 網址 → 單曲或播放清單;其他文字 → YouTube 搜尋第一筆。
   *
   * 一律 `--flat-playlist`:清單只要 id / 標題 / 長度就夠排進佇列,
   * 真正的串流資訊等到要播那一刻再抓(那時才知道 YouTube 現在給不給)。
   */
  async resolve(query: string): Promise<Resolution> {
    const trimmed = query.trim();
    const target = isUrl(trimmed) ? trimmed : `ytsearch1:${trimmed}`;
    const args = [
      ...baseArgs(),
      '--dump-single-json',
      '--flat-playlist',
      '--playlist-end',
      String(MAX_PLAYLIST_IMPORT),
      target,
    ];

    const result = await this.#run(args);
    if (result.code !== 0) {
      this.#log.warn('yt-dlp 解析失敗', { query: trimmed, stderr: result.stderr.slice(-500) });
      throw new YtDlpError(explainFailure(result.stderr));
    }

    let raw: RawEntry;
    try {
      raw = JSON.parse(result.stdout) as RawEntry;
    } catch {
      throw new YtDlpError('yt-dlp 回了看不懂的東西');
    }

    if (raw._type === 'playlist' && raw.entries) {
      const tracks = raw.entries
        .map((e) => (e ? toTrack(e) : null))
        .filter((t): t is ResolvedTrack => t !== null);
      if (tracks.length === 0) throw new YtDlpError('找不到符合的影片');
      // ytsearch 的結果在 yt-dlp 眼裡也是 playlist,但對使用者而言不是。
      const isSearch = !isUrl(trimmed);
      return { tracks, playlistTitle: isSearch ? null : (raw.title ?? null) };
    }

    const single = toTrack(raw);
    if (!single) throw new YtDlpError('這個網址不是 YouTube 影片');
    return { tracks: [single], playlistTitle: null };
  }

  /** 開一條 PCM 串流。失敗不丟例外 —— 失敗原因由 `failure` 回報,串流會提早結束。 */
  openStream(url: string): OpenStream {
    const ytArgs = [...baseArgs(), '-f', 'bestaudio[acodec=opus]/bestaudio/best', '-o', '-', url];
    const ffArgs = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-f',
      's16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      'pipe:1',
    ];

    const yt = spawn(this.#ytDlpPath, ytArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const ff = spawn(this.#ffmpegPath, ffArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stderrTail = '';
    yt.stderr.setEncoding('utf8');
    yt.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
    });
    ff.stderr.setEncoding('utf8');
    ff.stderr.on('data', (chunk: string) => {
      this.#log.debug('ffmpeg stderr', { text: chunk.trim().slice(0, 300) });
    });

    // 任何一端先死,另一端的 pipe 會 EPIPE;那不是錯誤,是正常收尾。
    const swallow = (): void => undefined;
    yt.stdout.on('error', swallow);
    ff.stdin.on('error', swallow);
    ff.stdout.on('error', swallow);
    yt.on('error', (err) => this.#log.error('yt-dlp 啟動失敗', { error: err.message }));
    ff.on('error', (err) => this.#log.error('ffmpeg 啟動失敗', { error: err.message }));

    yt.stdout.pipe(ff.stdin);

    let stopped = false;
    const failure = new Promise<string | null>((resolve) => {
      yt.once('exit', (code) => {
        if (stopped || code === 0 || code === null) {
          resolve(null);
          return;
        }
        resolve(explainFailure(stderrTail));
      });
      yt.once('error', () => resolve('yt-dlp 無法啟動,請檢查 YTDLP_PATH'));
    });

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      kill(yt);
      kill(ff);
    };
    ff.once('exit', () => {
      // ffmpeg 自己結束(串流播完)時也把 yt-dlp 收掉,不留殭屍。
      if (!stopped) kill(yt);
    });

    return { stream: ff.stdout, failure, stop };
  }

  #run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn(this.#ytDlpPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c: string) => (stdout += c));
      child.stderr.on('data', (c: string) => (stderr = (stderr + c).slice(-STDERR_TAIL_BYTES)));

      const timer = setTimeout(() => {
        kill(child);
        stderr += '\nERROR: 解析逾時';
      }, this.#resolveTimeoutMs);
      timer.unref();

      child.once('error', (err) => {
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: `ERROR: yt-dlp 無法啟動(${err.message})` });
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }
}

type Child =
  ChildProcessByStdio<null, Readable, Readable> | ChildProcessByStdio<Writable, Readable, Readable>;

function kill(child: Child): void {
  if (child.exitCode !== null || child.killed) return;
  try {
    child.kill();
  } catch {
    // 已經死了就算了。
  }
}
