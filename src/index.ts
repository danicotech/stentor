// 進入點。
//
// 順序就是 CLAUDE.md 寫的那三件事:
//   1. 讀設定(含 ACTIVITY_ROUTES 的前綴註冊表)
//   2. 建 Discord client,把 interaction 交給 gateway/
//   3. 起 outbox consumer,把事件送到頻道
//
// 這裡不該出現任何活動規則。判準見 scripts/check-boundaries.mjs。

import { startHealthServer } from './shared/health.ts';
import { loadConfig, redact } from './config/env.ts';
import { createLogger } from './shared/log.ts';
import { buildRegistry } from './routing/bootstrap.ts';
import { createPlatformClients } from './platform/client.ts';
import { PlatformBackend } from './commands/platform-backend.ts';
import { ActivityBackend } from './activity/backend.ts';
import { Dispatcher } from './gateway/dispatcher.ts';
import { createGateway } from './gateway/discord.ts';
import { VoiceRecorder } from './activitylog/voice.ts';
import { MessageRecorder } from './activitylog/messages.ts';
import { AnnouncementDispatcher } from './consumers/announcements.ts';
import { AnnouncementPuller } from './consumers/puller.ts';
import { builtinCommands, collectCommands, registerCommands } from './commands/register.ts';
import type { HelpCatalog } from './commands/help.ts';
import { GuessCommands } from './guess/commands.ts';
import { YtDlp } from './music/ytdlp.ts';
import { MusicManager } from './music/manager.ts';
import { MusicCommands } from './music/commands.ts';
import { MusicPanel } from './music/panel.ts';
import { PlaylistCommands } from './music/playlists.ts';

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger({ level: config.logLevel }, { service: 'stentor' });
  log.info('設定載入完成', redact(config));

  const registry = buildRegistry(config.activityRoutes);
  log.info('路由註冊完成', { prefixes: registry.prefixes() });

  const clients = createPlatformClients({
    baseUrl: config.platformApiUrl,
    serviceToken: config.platformServiceToken,
    timeoutMs: config.backendTimeoutMs,
  });

  const activity = new ActivityBackend({
    serviceToken: config.platformServiceToken,
    timeoutMs: config.backendTimeoutMs,
  });

  const dispatcher = new Dispatcher({
    registry,
    backends: {
      platform: new PlatformBackend({
        clients,
        webBaseUrl: config.webBaseUrl,
      }),
      activity,
    },
    log,
  });

  const voice = new VoiceRecorder({ clients, log });
  const messages = new MessageRecorder({
    clients,
    log,
    batchSize: config.messageBatchSize,
    contentEnabled: config.messageContentIntent,
  });

  // 音樂:佇列與語音連線住在這個 process 裡(notes/2026-10-31 grill Q1 的刻意例外)。
  const musicManager = new MusicManager({
    ytdlp: new YtDlp({ ytDlpPath: config.ytDlpPath, ffmpegPath: config.ffmpegPath, log }),
    idleLeaveMs: config.musicIdleLeaveMs,
    log,
  });
  const playlists = new PlaylistCommands({
    client: clients.music,
    manager: musicManager,
    webBaseUrl: config.webBaseUrl,
    log,
  });
  let help: HelpCatalog = {
    commands: builtinCommands(),
    ids: new Map(),
    typing: config.musicPrefixEnabled,
  };
  const musicCommands = new MusicCommands({
    manager: musicManager,
    playlists,
    help: () => help,
    log,
  });

  // 猜人名:一場遊戲的狀態也只活在這個 process 裡,不碰點數、不進 hestia。
  const guess = new GuessCommands({ log });

  const gateway = createGateway({
    config,
    dispatcher,
    voice,
    messages,
    music: { commands: musicCommands, manager: musicManager },
    guess,
    log,
  });
  new MusicPanel({ client: gateway.client, manager: musicManager, log });
  let pullerRunning = false;
  const healthPort = process.env.STENTOR_HEALTH_PORT;
  const health =
    healthPort === undefined
      ? undefined
      : await startHealthServer(
          Number(healthPort),
          () => gateway.client.isReady() && pullerRunning,
        );

  const announcements = new AnnouncementDispatcher({
    publisher: gateway.publisher,
    log,
  });
  // 開機時自動貼規則公告的那段已移除:頻道對應現在存在 hestia 的
  // space_channel_purposes,閘道沒有(也不該有)查表的能力。
  // 文案仍在 announce/rules.ts,由 /privacy notice 使用;要自動貼的話
  // 應該由 hestia 發一則帶頻道的 outbox 事件,而不是讓閘道自己決定貼哪裡。

  // 真正的 outbox 公告從 hestia 的 NotificationService 拉。
  // 迴圈不 await:它跑到關機為止,await 會讓 main 永遠回不來。
  const puller = new AnnouncementPuller({
    client: clients.notification,
    dispatcher: announcements,
    log,
  });

  const flushTimer = setInterval(() => {
    void messages.flush();
  }, config.messageFlushMs);
  flushTimer.unref();

  await gateway.login();

  // 指令註冊放在登入之後:活動服務的 DescribeCommands 可能要等它們先起來。
  const collected = await collectCommands(registry, activity, log);
  for (const problem of collected.problems) log.error('指令註冊檢查', { problem });
  if (collected.problems.length === 0) {
    help = { ...help, commands: collected.commands };
    // 註冊失敗時 Discord 上還留著上一次的指令,照樣能用,不值得讓整個 Bot 停掉。
    try {
      help = { ...help, ids: await registerCommands(config, collected.commands, log) };
    } catch (err) {
      log.error('指令註冊失敗,沿用上次註冊的', { error: String(err) });
    }
  } else {
    log.error('指令有問題,這輪不註冊(避免蓋掉線上正確的定義)');
  }

  // 取貨迴圈放在最後:先確定 Discord 連上、頻道可用,再開始認領事件。
  // 反過來的話,認領到的公告會因為還沒登入而貼不出去,白白吃掉一次可見性逾時。
  pullerRunning = true;
  void puller.run().catch((err: unknown) => {
    pullerRunning = false;
    log.error('公告取貨迴圈異常結束', {
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    });
  });

  const shutdown = (signal: string): void => {
    log.info('收到關機訊號', { signal });
    pullerRunning = false;
    health?.close();
    clearInterval(flushTimer);
    puller.stop();
    musicManager.destroyAll();
    guess.destroyAll();
    void messages
      .flush()
      .catch(() => undefined)
      .then(() => gateway.destroy())
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  process.stderr.write(`stentor 啟動失敗:${message}\n`);
  process.exit(1);
});
