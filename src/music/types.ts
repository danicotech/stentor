// 音樂模組的純資料型別。
//
// 這裡沒有 discord.js、沒有子程序、沒有 I/O:session、指令層、卡片繪製
// 都只透過這幾個型別溝通,所以佇列邏輯可以在沒有 Discord 的情況下測。

/** 點歌的人。拿來標在面板與卡片上,也是「點歌者可以控制自己的歌」的依據。 */
export interface Requester {
  readonly id: string;
  readonly name: string;
  readonly avatarUrl: string;
}

/** yt-dlp 解析出來、還沒有人認領的曲目。 */
export interface ResolvedTrack {
  /** YouTube 影片 id。 */
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly uploader: string;
  /** 直播或未知時為 0。 */
  readonly durationMs: number;
  readonly thumbnailUrl: string;
}

export interface Track extends ResolvedTrack {
  readonly requestedBy: Requester;
}

export type LoopMode = 'off' | 'one' | 'all';

export const VOLUME_MIN = 0;
export const VOLUME_MAX = 200;
/** 2026-10-31 使用者兩次調降:100 太大聲改 50,再改 5。 */
export const VOLUME_DEFAULT = 5;
/** 2026-10-31 使用者要求下拉每 5% 一格;+/- 指令也跟著用這個。 */
export const VOLUME_STEP = 5;

/** 一次最多從 YouTube 播放清單排幾首進佇列。flat 解析 500 首約 10 秒,再多就不像「點歌」了。 */
export const MAX_PLAYLIST_IMPORT = 500;

/** 「上一首」最多能退幾首。 */
export const MAX_HISTORY = 50;
