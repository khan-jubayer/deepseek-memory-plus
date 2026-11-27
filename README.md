# DeepSeek Memory (personal build, v2)

A browser extension that gives [chat.deepseek.com](https://chat.deepseek.com) a
private memory and custom skills. This is a personal rebuild of
[logicwahid/deepseek-memory](https://github.com/logicwahid/deepseek-memory)
(MIT). It is unofficial and not affiliated with DeepSeek.

## What is different from the original

- **Nothing is saved without your say-so.** When DeepSeek proposes a memory you
  get a card with Save, Edit and Dismiss. (You can switch to automatic saving,
  with Undo, or turn saving off. Even then, a reply that used web search or
  attached files still asks first.)
- **Your message is never changed.** The extension only adds a block after what
  you typed.
- **Memories stay inside the extension.** The page only ever sees the text
  added to a message at the moment it is sent.
- **Each memory is sent once per chat**, not on every message, and a size
  budget keeps large memory lists from bloating your messages.
- **No persona.** DeepSeek keeps its normal tone.
- **Per-chat controls** on a small floating button: memory on or off for this
  chat, which labels and skills apply.
- **Activity tab** shows exactly what was added to each message.
- **Backup and restore** as one JSON file.
- **No network requests**, except when you import a skill from a URL you type.
  That works for GitHub links and raw text files; most ordinary web pages do
  not let an extension read them, so paste the text instead.

## Install

1. `npm install`
2. `npm run build`
3. Open `edge://extensions` or `chrome://extensions`, turn on **Developer mode**,
   choose **Load unpacked** and pick the `dist/` folder.
4. If the original extension is installed, turn it off first. The two would
   both edit your messages.

Needs Chrome or Edge 111 or newer.

## Use

Open chat.deepseek.com. The panel opens from the account menu entry
**Memory & Skills**, from the floating button, or with **Alt+M**.

## When it stops working

It depends on DeepSeek's private web interface, which can change at any time.
The floating button turns amber or red when the extension cannot read the
site's traffic. `docs/SITE-NOTES.md` records what the extension relies on and
is the first thing to re-check.

## Development

```bash
npm test                        # unit tests for src/core
npm run build                   # build dist/
node tests/harness/server.mjs   # mock of the site at http://localhost:4173
```

`docs/DESIGN.md` is the design.

## License

MIT. Original work by [logicwahid](https://github.com/logicwahid).
