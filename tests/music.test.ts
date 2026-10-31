// 音樂模組裡不碰 Discord、不碰子程序的部分。
// session / manager 需要真的語音連線,留給煙霧測試。

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { buttonId, parseComponentId, QUEUE_PREFIX } from '../src/music/components.ts';
import { formatDuration } from '../src/music/embeds.ts';
import { progressBar } from '../src/music/panel.ts';
import {
  panelId,
  panelLayerOf,
  parseModalId,
  parsePosition,
  playlistSummary,
} from '../src/music/playlist-panel.ts';
import { parsePositions } from '../src/music/playlists.ts';
import { explainFailure, isUrl } from '../src/music/ytdlp.ts';

describe('music/components custom_id', () => {
  test('按鈕 id 來回一致', () => {
    assert.deepEqual(parseComponentId(buttonId('skip')), { kind: 'button', action: 'skip' });
    assert.deepEqual(parseComponentId(buttonId('voldown')), { kind: 'button', action: 'voldown' });
  });

  test('佇列翻頁元件帶著頁數', () => {
    assert.deepEqual(parseComponentId(`${QUEUE_PREFIX}next:3`), {
      kind: 'queue',
      action: 'next',
      page: 3,
    });
    assert.deepEqual(parseComponentId(`${QUEUE_PREFIX}page`), {
      kind: 'queue',
      action: 'page',
      page: 0,
    });
    assert.deepEqual(parseComponentId(`${QUEUE_PREFIX}clear`), {
      kind: 'queue',
      action: 'clear',
      page: 0,
    });
    assert.deepEqual(parseComponentId(`${QUEUE_PREFIX}save:2`), {
      kind: 'queue',
      action: 'save',
      page: 2,
    });
    assert.equal(parseComponentId(`${QUEUE_PREFIX}nuke`), null);
  });

  test('不認得的動作回 null,不會被當成別的', () => {
    assert.equal(parseComponentId('music:btn:nuke'), null);
    assert.equal(parseComponentId('music:btn:'), null);
    assert.equal(parseComponentId('shop:btn:skip'), null);
  });

  test('全部按鈕 id 都在 Discord 的 100 bytes 上限內', () => {
    for (const action of [
      'prev',
      'pause',
      'skip',
      'stop',
      'voldown',
      'volup',
      'shuffle',
      'loop',
      'queue',
      'save',
    ] as const) {
      assert.ok(Buffer.byteLength(buttonId(action)) <= 100);
    }
  });
});

describe('music/playlist-panel ids and positions', () => {
  test('panel ids round-trip through parseComponentId', () => {
    assert.deepEqual(parseComponentId(panelId('pick')), {
      kind: 'playlist',
      action: 'pick',
      arg: '',
    });
    assert.deepEqual(parseComponentId(panelId('deleteok', '01ABC')), {
      kind: 'playlist',
      action: 'deleteok',
      arg: '01ABC',
    });
  });

  test('modal ids only accept the five known actions', () => {
    assert.equal(parseModalId('music:plm:insert'), 'insert');
    assert.equal(parseModalId('music:plm:rename'), 'rename');
    assert.equal(parseModalId('music:plm:nuke'), null);
    assert.equal(parseModalId('music:pl:insert'), null);
  });

  test('panelLayerOf reads the layer from the custom_id, not shared state', () => {
    assert.equal(panelLayerOf('music:pl:rename'), 'overview');
    assert.equal(panelLayerOf('music:pl:rename:d'), 'detail');
    assert.equal(panelLayerOf('music:pl:playall:d'), 'detail');
    assert.equal(panelLayerOf('music:pl:tracks'), 'detail');
    assert.equal(panelLayerOf('music:pl:pick'), 'overview');
    assert.equal(panelLayerOf('music:pl:qsaveto'), null);
    assert.equal(panelLayerOf('music:plm:rename:d'), 'detail');
    assert.equal(panelLayerOf('music:plm:rename'), 'overview');
    assert.equal(panelLayerOf('music:plm:insert'), 'detail');
    assert.equal(parseModalId('music:plm:rename:d'), 'rename');
    assert.equal(panelLayerOf('music:btn:skip'), null);
  });

  test('parsePosition clamps to max and rejects junk', () => {
    assert.equal(parsePosition('3', 100), 3);
    assert.equal(parsePosition(' 7 ', 5), 5);
    assert.equal(parsePosition('0', 100), null);
    assert.equal(parsePosition('abc', 100), null);
    assert.equal(parsePosition('', 100), null);
  });

  test('playlistSummary does not call an empty playlist a live stream', () => {
    assert.equal(playlistSummary({ trackCount: 0n, totalDurationMs: 0n }), '0 首');
    assert.equal(playlistSummary({ trackCount: 2n, totalDurationMs: 125_000n }), '2 首 · 2:05');
  });

  test('parsePositions accepts spaces and commas, drops junk', () => {
    assert.deepEqual(parsePositions(['1,4', '7']), [1, 4, 7]);
    assert.deepEqual(parsePositions(['3']), [3]);
    assert.deepEqual(parsePositions(['x', '0']), []);
  });
});

describe('music/embeds formatDuration', () => {
  test('分:秒', () => {
    assert.equal(formatDuration(319_000), '5:19');
    assert.equal(formatDuration(5_000), '0:05');
  });
  test('時:分:秒,分要補零', () => {
    assert.equal(formatDuration(3_725_000), '1:02:05');
  });
  test('0 或負數是直播', () => {
    assert.equal(formatDuration(0), '直播');
  });
});

describe('music/panel progressBar', () => {
  test('開頭與結尾的圓點位置', () => {
    assert.ok(progressBar(0, 100_000).startsWith('🔘▬'));
    assert.ok(progressBar(100_000, 100_000).startsWith('▬'.repeat(13) + '🔘'));
  });
  test('超過總長不會爆掉', () => {
    assert.ok(progressBar(250_000, 100_000).includes('🔘'));
  });
  test('直播沒有進度條', () => {
    assert.ok(progressBar(12_000, 0).includes('直播'));
  });
});

describe('music/ytdlp', () => {
  test('isUrl', () => {
    assert.equal(isUrl('https://youtu.be/x'), true);
    assert.equal(isUrl('周杰倫 晴天'), false);
    assert.equal(isUrl('  http://a.b '), true);
  });

  test('bot 檢查翻成人話', () => {
    assert.match(explainFailure("ERROR: [youtube] x: Sign in to confirm you're not a bot"), /登入/);
  });

  test('沒對到任何已知訊息時取最後一行 ERROR', () => {
    assert.equal(explainFailure('WARNING: foo\nERROR: something odd\n'), 'something odd');
  });

  test('完全沒有 ERROR 行就給通用訊息', () => {
    assert.equal(explainFailure(''), '取得影片資訊失敗');
  });
});

describe('music/card styles', () => {
  test('樣板清單與標籤一一對應', async () => {
    const { CARD_STYLES, CARD_STYLE_LABEL, isCardStyle, isCardChoice, DEFAULT_CARD_CHOICE } =
      await import('../src/music/card.ts');
    for (const style of CARD_STYLES) {
      assert.ok(CARD_STYLE_LABEL[style].length > 0);
      assert.equal(isCardStyle(style), true);
      assert.equal(isCardChoice(style), true);
    }
    assert.equal(isCardStyle('nope'), false);
    assert.equal(isCardChoice('random'), true);
    assert.ok(isCardChoice(DEFAULT_CARD_CHOICE));
    // Discord 的指令選項最多 25 個(含 random)
    assert.ok(CARD_STYLES.length + 1 <= 25);
  });

  test('random 依曲目 id 固定,換曲才換款', async () => {
    const { CARD_STYLES, resolveCardStyle } = await import('../src/music/card.ts');
    assert.equal(resolveCardStyle('random', 'abc'), resolveCardStyle('random', 'abc'));
    assert.equal(resolveCardStyle('vinyl', 'abc'), 'vinyl');
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) seen.add(resolveCardStyle('random', `id-${i}`));
    assert.equal(seen.size, CARD_STYLES.length);
  });
});
