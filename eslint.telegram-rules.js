/**
 * The Telegram lint bans of TC-19 F-26 (layer 2 of the three-layer `getFile` ban; layer 1 is the closed `BotMethod` union, layer 3 is
 * `scripts/fitness/telegram-no-getfile.mjs`). esquery has no escaped slash, so `[/]` stands for `/`.
 *   - the file-download method name and the `/file/bot` download path may appear nowhere (string, template, identifier);
 *   - the Bot API host may appear only in `packages/infra-adapters/telegram/`.
 */
const DOWNLOAD = 'getFile|[/]file[/]bot';
const HOST = 'api[.]telegram[.]org';

const ban = (pattern, message) => [
  { selector: `Literal[value=/${pattern}/i]`, message },
  { selector: `TemplateElement[value.raw=/${pattern}/i]`, message },
];

export const NO_FILE_DOWNLOAD = [
  ...ban(
    DOWNLOAD,
    'The Telegram file-download endpoint is banned: no student file may enter through a bot (TC-19 F-26).',
  ),
  {
    selector: 'Identifier[name=/^getFile$/i]',
    message:
      'The Telegram file-download method is banned: no student file may enter through a bot (TC-19 F-26).',
  },
];

export const NO_TELEGRAM_HOST = ban(
  HOST,
  'The Telegram Bot API host belongs to packages/infra-adapters/telegram/ only (TC-19 F-26).',
);
