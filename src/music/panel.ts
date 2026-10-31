// 「正在播放」面板。
//
// 規則(grill Q8):同一個 session 只有一則面板,換歌、暫停、音量全部就地編輯;
// session 結束後把面板改成「已結束」並拿掉按鈕,下一個 session 再貼新的。
//
// 2026-10-31 起用 Discord 的 Components V2(容器 + MediaGallery + 文字區塊):
// embed 裡的圖片會被縮到約 500px 寬,卡片看起來太小;MediaGallery 以接近訊息
// 全寬顯示,而且文字與按鈕都在同一個容器裡。一旦用了 V2 這則訊息就不能再放
// embed,所以結束訊息也用 V2 的文字區塊。
//
// 這支檔案訂閱 manager 的事件,是音樂模組裡唯一會主動往頻道發訊息的地方。
// 按鈕按下去的即時更新則由 commands.ts 透過 interaction.editReply 做,
// 兩邊都用這裡的 panelPayload(),所以長相只有一份。

import {
  AttachmentBuilder,
  ComponentType,
  MessageFlags,
  SeparatorSpacingSize,
  type APIContainerComponent,
  type APIEmbed,
  type APIMessageTopLevelComponent,
  type Client,
} from 'discord.js';

import type { Logger } from '../shared/log.ts';
import {
  CARD_FILENAME,
  IDLE_FILENAME,
  renderCard,
  renderIdleCard,
  resolveCardStyle,
  type CardChoice,
} from './card.ts';
import { panelComponents } from './components.ts';
import { COLOR, errorEmbed, formatDuration, loopLabel, trackLink } from './embeds.ts';
import type { MusicManager } from './manager.ts';
import type { EndReason, GuildSession } from './session.ts';

export interface PanelDeps {
  readonly client: Client;
  readonly manager: MusicManager;
  readonly log: Logger;
}

/** 連續的 change 事件(例如連按音量)合併成一次編輯,免得撞 Discord 的 rate limit。 */
const EDIT_DEBOUNCE_MS = 400;
/** 播放中每隔這麼久重畫一次,讓進度條與卡片會動。Discord 對同一則訊息的編輯約 5 次 / 5 秒,綽綽有餘。 */
const PROGRESS_TICK_MS = 20_000;

const END_TEXT: Record<EndReason, string> = {
  stopped: '已停止播放。',
  queue_empty: '佇列空了一陣子,我先離開語音頻道。',
  channel_empty: '頻道裡沒人了,我先離開語音頻道。',
  disconnected: '語音連線斷了,播放結束。',
  shutdown: 'Bot 重新啟動,播放結束。',
};

const BAR_SEGMENTS = 14;

export function progressBar(elapsedMs: number, totalMs: number): string {
  if (totalMs <= 0) return `🔴 直播 · ${formatDuration(elapsedMs)}`;
  const ratio = Math.max(0, Math.min(1, elapsedMs / totalMs));
  const knob = Math.round(ratio * (BAR_SEGMENTS - 1));
  const bar = '▬'.repeat(knob) + '🔘' + '▬'.repeat(BAR_SEGMENTS - 1 - knob);
  return `${bar}\n\`${formatDuration(elapsedMs)} / ${formatDuration(totalMs)}\``;
}

export interface PanelPayload {
  readonly flags: MessageFlags.IsComponentsV2;
  readonly components: APIMessageTopLevelComponent[];
  readonly files: AttachmentBuilder[];
}

function text(content: string) {
  return { type: ComponentType.TextDisplay as const, content };
}

function container(
  accent: number,
  components: APIContainerComponent['components'],
): APIMessageTopLevelComponent {
  return { type: ComponentType.Container, accent_color: accent, components };
}

/** 純文字的面板(結束、舊面板):一個容器、一段字、沒有按鈕。 */
export function noticePayload(content: string, accent: number = COLOR.neutral): PanelPayload {
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container(accent, [text(content)])],
    files: [],
  };
}

/**
 * 面板本體。畫卡片要抓封面與頭像,所以是 async;畫不出來就退回純文字(進度條寫在字裡)。
 */
export async function panelPayload(
  session: GuildSession,
  choice: CardChoice,
  log?: Logger,
): Promise<PanelPayload> {
  const track = session.current;
  const rows = panelComponents(session);
  const footer = session.lastAction ? [text(`-# ${session.lastAction}`)] : [];

  if (!track) {
    // 2026-10-31 使用者反映純文字太不明顯:放一張同尺寸的閒置圖,標題也放大。
    let idleFiles: AttachmentBuilder[] = [];
    let idleMedia: APIContainerComponent['components'] = [];
    try {
      const image = await renderIdleCard(session.guildId, session.lastAction ?? undefined, log);
      idleFiles = [new AttachmentBuilder(image, { name: IDLE_FILENAME })];
      idleMedia = [
        {
          type: ComponentType.MediaGallery,
          items: [{ media: { url: `attachment://${IDLE_FILENAME}` } }],
        },
      ];
    } catch (err) {
      log?.warn('閒置圖畫不出來,退回文字面板', {
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      });
    }
    return {
      flags: MessageFlags.IsComponentsV2,
      components: [
        container(COLOR.neutral, [
          text('## ⏸ 沒有在播的歌\n用 `/play` 或 `!p 關鍵字` 點歌,或按下面 📂 **我的歌單**。'),
          ...idleMedia,
          ...footer,
          { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
          ...rows,
        ]),
      ],
      files: idleFiles,
    };
  }

  const accent = session.paused ? COLOR.paused : COLOR.playing;
  const next = session.playOrder()[0];
  const header = text(
    [
      `### ${session.paused ? '⏸' : '▶'} ${trackLink(track)}`,
      track.uploader ? `**${track.uploader}**` : null,
      `-# ${track.requestedBy.name} 點的歌`,
    ]
      .filter(Boolean)
      .join('\n'),
  );
  const status = text(
    [
      `**音量** ${session.volume} · **循環** ${loopLabel(session.loop)} · **佇列** ${session.queue.length} 首`,
      `**接下來** ${next ? `${trackLink(next)} · ${next.requestedBy.name}` : '佇列是空的'}`,
    ].join('\n'),
  );
  const separator = {
    type: ComponentType.Separator as const,
    divider: true,
    spacing: SeparatorSpacingSize.Small,
  };

  let files: AttachmentBuilder[] = [];
  let media: APIContainerComponent['components'];
  try {
    const image = await renderCard(
      resolveCardStyle(choice, track.id),
      {
        track,
        elapsedMs: session.elapsedMs,
        paused: session.paused,
        volume: session.volume,
        queueLength: session.queue.length,
        loop: session.loop,
      },
      log,
    );
    files = [new AttachmentBuilder(image, { name: CARD_FILENAME })];
    media = [
      {
        type: ComponentType.MediaGallery,
        items: [{ media: { url: `attachment://${CARD_FILENAME}` } }],
      },
    ];
  } catch (err) {
    log?.warn('卡片畫不出來,退回文字面板', {
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    });
    media = [text(progressBar(session.elapsedMs, track.durationMs))];
  }

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container(accent, [header, ...media, status, ...footer, separator, ...rows])],
    files,
  };
}

export class MusicPanel {
  readonly #client: Client;
  readonly #manager: MusicManager;
  readonly #log: Logger;
  readonly #timers = new Map<string, NodeJS.Timeout>();

  constructor(deps: PanelDeps) {
    this.#client = deps.client;
    this.#manager = deps.manager;
    this.#log = deps.log.child({ component: 'music-panel' });

    deps.manager.on('trackStart', (session) => this.#schedule(session));
    deps.manager.on('change', (session) => this.#schedule(session));
    deps.manager.on('trackError', (session, track, reason) => {
      void this.#post(session, errorEmbed(`**${track.title}** 播不了:${reason}`));
    });
    deps.manager.on('ended', (session, reason) => {
      this.#cancel(session.guildId);
      void this.#finish(session, reason);
    });

    const ticker = setInterval(() => {
      for (const session of this.#manager.sessions()) {
        if (session.current && !session.paused) this.#schedule(session);
      }
    }, PROGRESS_TICK_MS);
    ticker.unref();
  }

  #schedule(session: GuildSession): void {
    this.#cancel(session.guildId);
    const timer = setTimeout(() => {
      this.#timers.delete(session.guildId);
      void this.#render(session);
    }, EDIT_DEBOUNCE_MS);
    timer.unref();
    this.#timers.set(session.guildId, timer);
  }

  #cancel(guildId: string): void {
    const timer = this.#timers.get(guildId);
    if (timer) clearTimeout(timer);
    this.#timers.delete(guildId);
  }

  async #render(session: GuildSession): Promise<void> {
    if (session.destroyed) return;
    const channel = await this.#textChannel(session);
    if (!channel) return;
    const payload = await panelPayload(
      session,
      this.#manager.cardStyleOf(session.guildId),
      this.#log,
    );
    if (session.destroyed) return;

    try {
      if (session.panelMessageId) {
        await channel.messages.edit(session.panelMessageId, { ...payload, attachments: [] });
        return;
      }
    } catch (err) {
      // 面板被人刪了:當作沒有,下面重貼一則。
      this.#log.debug('面板編輯失敗,改為重貼', { error: describe(err) });
      session.panelMessageId = null;
    }

    try {
      const sent = await channel.send(payload);
      session.panelMessageId = sent.id;
    } catch (err) {
      this.#log.warn('面板貼不出去', { guild_id: session.guildId, error: describe(err) });
    }
  }

  async #finish(session: GuildSession, reason: EndReason): Promise<void> {
    const channel = await this.#textChannel(session);
    if (!channel) return;
    const payload = noticePayload(`👋 ${END_TEXT[reason]}`);
    try {
      if (session.panelMessageId) {
        await channel.messages.edit(session.panelMessageId, { ...payload, attachments: [] });
      } else if (reason !== 'shutdown') {
        await channel.send(payload);
      }
    } catch (err) {
      this.#log.debug('結束訊息沒送出', { error: describe(err) });
    }
    session.panelMessageId = null;
  }

  async #post(session: GuildSession, embed: APIEmbed): Promise<void> {
    const channel = await this.#textChannel(session);
    if (!channel) return;
    try {
      await channel.send({ embeds: [embed] });
    } catch (err) {
      this.#log.debug('訊息沒送出', { error: describe(err) });
    }
  }

  async #textChannel(session: GuildSession) {
    try {
      const channel = await this.#client.channels.fetch(session.textChannelId);
      if (channel && channel.isTextBased() && 'send' in channel && !channel.isDMBased()) {
        return channel;
      }
    } catch (err) {
      this.#log.warn('找不到面板要貼的頻道', {
        channel_id: session.textChannelId,
        error: describe(err),
      });
    }
    return null;
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}
