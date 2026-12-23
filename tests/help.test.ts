import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { ApplicationCommandOptionType } from 'discord.js';
import type { RESTPostAPIApplicationCommandsJSONBody } from 'discord.js';

import { helpEmbed } from '../src/commands/help.ts';
import { builtinCommands } from '../src/commands/register.ts';
import { aliasesOf } from '../src/music/commands.ts';

const commands = builtinCommands();
const ids = new Map(commands.map((c, i) => [c.name, `11474362511426929${10 + i}`]));

describe('/help', () => {
  test('內建指令都有歸組,帶上連結仍放得進一則訊息', () => {
    const text = helpEmbed({ commands, ids, typing: true }, aliasesOf).description ?? '';
    for (const { name } of commands) {
      assert.match(text, new RegExp(`</${name}[ :]`), name);
    }
    assert.doesNotMatch(text, /活動/);
    assert.ok(text.length <= 4096, `${text.length} 字`);
  });

  test('有子指令的連結指到子指令:光有指令名的連結點不動', () => {
    const text = helpEmbed({ commands, ids, typing: true }, aliasesOf).description ?? '';
    assert.match(text, /<\/pet list:\d+>/);
    assert.match(text, /<\/playlist panel:\d+>/);
    assert.doesNotMatch(text, /<\/(pet|privacy|playlist):/);
  });

  test('還沒註冊完就只寫指令名;打字的寫法跟在後面', () => {
    const text = helpEmbed({ commands, ids: new Map(), typing: true }, aliasesOf).description ?? '';
    assert.doesNotMatch(text, /<\//);
    assert.match(text, /\*\*\/skip\*\* 下一首 `!s !skip !next !n`/);
  });

  test('活動自己交出來的指令會出現在最後一組', () => {
    const cup = { name: 'summer-cup', description: '夏季盃' };
    const text =
      helpEmbed({ commands: [...commands, cup], ids, typing: true }, aliasesOf).description ?? '';
    assert.match(text, /活動\n\*\*\/summer-cup\*\* 夏季盃$/);
  });

  test('活動用了子指令群組:每一條都列到,連結指到最底層', () => {
    const cup = {
      name: 'cup',
      description: '盃賽',
      options: [
        {
          type: ApplicationCommandOptionType.SubcommandGroup,
          name: 'admin',
          description: '管理',
          options: [
            { type: ApplicationCommandOptionType.Subcommand, name: 'start', description: '開賽' },
          ],
        },
        { type: ApplicationCommandOptionType.Subcommand, name: 'join', description: '報名' },
      ],
    } satisfies RESTPostAPIApplicationCommandsJSONBody;
    const catalog = { commands: [cup], ids: new Map([['cup', '9']]), typing: true };
    const text = helpEmbed(catalog, aliasesOf).description ?? '';
    assert.match(text, /<\/cup admin start:9> 開賽\n<\/cup join:9> 報名/);
  });

  test('沒開打字指令就不提 ! 寫法', () => {
    const text = helpEmbed({ commands, ids, typing: false }, aliasesOf).description ?? '';
    assert.doesNotMatch(text, /!/);
  });
});
