# AFK Client

Keeps Minecraft Java accounts online without running the game, controlled from a website with one login. Everything about a particular server (guild tracking, lobbies, captchas, rewards buttons, Discord alerts) is a **script** you can read and change on the page, so it works on any server. Connects as Minecraft 1.21.11, so the server must accept that version.

The version that runs on one Windows PC with no login is on the `local-windows` branch.

## Host it on Square Cloud

The app reads these environment variables:

| Variable | Value |
|---|---|
| `TOKEN_KEY` | Random secret that encrypts the saved Microsoft logins. Changing it makes every account sign in again. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` |
| `PUBLIC_HOSTS` | The site's address, comma separated, without `https://`. For example `afkparmegio.squareweb.app,afk.parmegio.com` |
| `ADMIN_USER` | The login's name, used on the first start |
| `ADMIN_PASSWORD` | Its password, at least 12 characters. Kept set, it is also the way back in: it always logs in, even after the password was changed on the page. Remove it to turn that off |
| `DATA_TOKEN` | Optional, 32+ characters. Lets mods and tools read what scripts publish (see *Data for mods*). `QUESTS_TOKEN`, its old name, still works |
| `OFFLINE_WEBHOOK` | Optional. Only read when moving from the multi-user version: becomes the offline alert's webhook |

Settings are in `squarecloud.app`. Data is stored in the `data` folder.

### Moving from the multi-user version

The first start of this version moves the old data over by itself:

- Every user's accounts and saved logins go to the one login, nobody signs in again. A Minecraft account two users had is kept once. The admin's username and password become the login.
- Group buttons become one script per server (`buttons-<server>`), with each button as an action.
- Guild settings, the lobby command, the scoreboard address check and the offline alert become those scripts' settings, per connection. "Ranking a cada 3h" becomes a job.
- The old files are renamed, not deleted: `data/users.json.migrated` and `data/users.migrated/`.

## Run it on your computer

Needs [Node.js](https://nodejs.org) 22 or newer.

```
npm install
TOKEN_KEY=any-value-with-at-least-32-characters ADMIN_USER=admin ADMIN_PASSWORD=change-this-now npm start
```

Then open http://127.0.0.1:25599.

## The pages

- **Accounts:** sign in with Microsoft, then add servers to each account. They reconnect by themselves, and stop if the account logs in elsewhere or is banned. **Launch** opens one connection: chat (click a message's links and commands like in the game), scoreboard, server menus, inventory (move items to and from an open container), maps, WASD movement, and the buttons of the scripts running there.
- **Group:** every connected account's scoreboard, grouped by server, with a command box and the scripts' buttons, which run on every account there.
- **Scripts:** write, edit and delete scripts, pick where each runs, and set its settings, for all its connections or one.
- **Jobs:** run a script's action on a schedule.
- **Settings:** reconnect timing, for all connections or one, and what scripts have published.

An account shows **Held** while a script keeps it out of the way, for example in a captcha or a lobby. Jobs and group commands wait for it.

## The scripts that come with it

Each is copied into `data/scripts` once; after that the copy there is yours to edit, and a deleted one stays deleted.

| Script | What it does | Runs on at first |
|---|---|---|
| `offline-alert` | Posts "caiu" to a Discord webhook when an account has been out (or held) for a few minutes, and "voltou" when it is back. Disconnecting with the button posts nothing | every connection |
| `captcha` | Holds the account in a captcha world (Minehut's `minecraft:captcha`): answer it in Launch's chat | every connection |
| `map-wall` | Joins framed maps into one picture in Launch, to read a map captcha | every connection |
| `minehut-lobby` | Holds the account while the scoreboard title is MINEHUT and sends a command to get back, e.g. `/join myserver` | every connection |
| `where` | Shows where the account really is, from an address on the scoreboard | every connection |
| `address-check` | Reconnects when the server's address has been missing from the scoreboard for a minute. Only for servers that show their address | nowhere |
| `guild` | Cobblestone's guild: the hour's quests on Discord, edited with who did them, quest and guild rankings, and the quests for the CobbleUtils mod | nowhere |

To get the guild ranking every 3 hours, add a job: script `guild`, action `Guild ranking`, every day at `00:00, 03:00, 06:00, 09:00, 12:00, 15:00, 18:00, 21:00`.

## Writing a script

A script is JavaScript that sets `module.exports`. Everything is optional:

```js
module.exports = {
  description: 'Claims the daily reward',
  settings: {
    command: { label: 'Command', default: '/daily' },          // type: text (default), textarea, number, checkbox
    webhook: { label: 'Discord webhook', help: 'Empty: no post' }
  },
  defaultTargets: { all: true },        // where it runs when first saved; { addresses: ['play.x.net:25565'] }, { conns: [...] }
  onLoad (ctx) {},                      // while it is on a connection, online or not
  onJoin (ctx) {                        // each time the bot is in the game
    ctx.on('message', message => {
      if (ctx.plain(message.toString()).includes('reward is ready')) ctx.say(ctx.settings.command)
    })
  },
  actions: {                            // buttons on the page, and what jobs run; the result is shown
    'Claim now': async ctx => {
      ctx.say(ctx.settings.command)
      const menu = await ctx.waitForMenu()
      return menu ? `Opened ${menu.title}` : 'No menu opened'
    }
  }
}
```

Whatever `ctx.on`, `ctx.onPacket`, `ctx.every` and `ctx.after` start is stopped for you when the bot leaves (or, from `onLoad`, when the script stops). A script that throws is logged in the account's chat as `[script] error: ...` and on the Scripts page; nothing else stops. Saving runs it again on its connections; a script that does not compile is refused and the old one keeps running. Scripts run inside the app with full access: only paste code you understand.

### ctx

| | |
|---|---|
| `ctx.bot` | The [mineflayer](https://github.com/PrismarineJS/mineflayer) bot, or null when offline |
| `ctx.account`, `ctx.server` | `{ id, name, uuid }` and `{ host, port, address }` |
| `ctx.status`, `ctx.message`, `ctx.online`, `ctx.ready`, `ctx.wanted` | Connection state. `ready`: online and held by no script. `wanted`: false after Disconnect |
| `ctx.world`, `ctx.holds` | The world's name (`minecraft:captcha`) and `{ script: reason }` of what holds it |
| `ctx.settings` | This connection's values: its own, else the script's, else the defaults |
| `ctx.store`, `ctx.save()` | An object kept across restarts, per script and connection; call `save()` after changing it |
| `ctx.say(text)` | Chat or a `/command` |
| `ctx.log(text)` | A `[script]` line in the account's chat |
| `ctx.sidebar()` | `{ title, lines: [{ text, number }] }` or null |
| `ctx.plain(text)` | Lowercase, with small caps (ᴘʟᴀʏ) as plain letters |
| `ctx.text(component)` | A chat component as text |
| `ctx.readMenu()` | The open menu: `{ title, size, slots: [{ slot, id, name, count, lore, lines, profile }] }` or null |
| `ctx.waitForMenu(test, { timeout, settle, gaveUp })` | Waits for the menu's slots to stop changing, returns the first truthy `test(menu)`, null after the timeout |
| `ctx.waitForChat(regexOrText, { timeout })` | The first matching chat line, null after the timeout |
| `ctx.click(slot, 'left' \| 'right' \| 'shift')`, `ctx.closeMenu()` | |
| `ctx.steps(text)` | Runs steps like the old buttons: a command per line, `click 2 chest_minecart`, `click all diamond`, `close`; `{purse}` in a command is that scoreboard number, and the command repeats until it is 0 |
| `ctx.exclusive(async () => ...)` | One menu task at a time per account |
| `ctx.hold(reason)` / `ctx.hold(null)` | Keeps the account out of the way of jobs and group commands |
| `ctx.reconnect(reason)` | Drops and reconnects after the usual wait |
| `ctx.label(text)` | Shown next to the status |
| `ctx.panel(key, { title, lines })` | A card in Launch; `{ title, wall }` shows maps (see `map-wall`) |
| `ctx.webhook(url, payload, { png, filename, messageId })` | Posts to Discord, or edits `messageId`; resolves with the message id |
| `ctx.publish(name, data)` | Data for mods: `GET /api/data/<name>` |
| `ctx.maps()`, `ctx.frames()` | Map pictures by id, and item frames by entity id |
| `ctx.on(event, fn)`, `ctx.onPacket(name, fn)` | A bot event (`'status'` is the connection's), or a raw packet |
| `ctx.every(ms, fn)`, `ctx.after(ms, fn)`, `ctx.wait(ms)` | Timers; the first two return a function that cancels them |

`require` loads the app's packages (`@napi-rs/canvas`, `path`, ...), and `APP_DIR` is the app's folder.

## Jobs

A job runs one action of a script on every connection the script runs on, or on the ones picked: every N minutes or hours, every day at set times (on some weekdays only, if you like), or once. Times are Brasília's. When a job is due and a connection is offline, reconnecting or held, it runs there once when the connection is ready again; several missed runs make one.

## Reconnecting

Settings → Reconnecting sets the first wait, the longest, how fast the wait grows, the random spread, the wait after Mojang's "too many logins", how long in the game resets the wait, how long joining may take, how long the server may send only keep-alives before the connection counts as dropped (a server stuck in a limbo keeps the socket open), and the kick words that stop reconnecting. Any connection can have its own.

## Data for mods

`ctx.publish(name, data)` makes `data` readable at `GET /api/data/<name>` with the header `Authorization: Bearer <DATA_TOKEN>` (or `X-Data-Token`). The guild script publishes `quests`; `GET /api/quests` is the same thing at the address the CobbleUtils mod already uses.

## When a connection drops

Launch's chat shows the reason, the kick exactly as the server sent it, and the last packets exchanged. The same goes to the app's logs.

## Tests

```
npm test
```

Runs against a local fake server. No Microsoft account or real server needed.
