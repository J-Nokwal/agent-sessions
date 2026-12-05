# Agent Sessions: GNOME Shell extension for Claude Code

A GNOME Shell 50 top-panel indicator for every running Claude Code session. It finds sessions in three places:
- the default `~/.claude` profile,
- every cswap (claude-swap) profile,
- any other `CLAUDE_CONFIG_DIR`.

cswap is optional.

Unofficial: not affiliated with or endorsed by Anthropic.

<p align="center"><img src="docs/panel.png" width="580" alt="Panel indicator: 2 working, 1 waiting, 2 idle, 71% of the 5-hour quota used"></p>

The panel shows sessions that are working (blue), waiting for you (orange) and idle, plus the 5-hour quota of the busiest account. The icon spins while a session works, and the orange count blinks while one is waiting for you.

<p align="center"><img src="docs/menu.png" width="541" alt="Menu: sessions grouped by account with quota bars, live activity, model, context and a status timeline"></p>

## The menu

Sessions are grouped by account. Each group header shows:
- the account label (cswap number, alias, email),
- **5-hour and 7-day quota bars**, coloured green, amber or red,
- a countdown to each reset,
- an "as of …" note when the data is more than 15 minutes old.

Each session row shows:
- **Name and state**: a tag for VS Code or Desktop sessions, and time spent in the current state.
- **Live activity**: what it's doing right now, for example `Bash · Run the test suite`, `Edit · indicator.js`, `Thinking…`, or `Needs you: Permission prompt · Bash · …`. When idle, it shows your last prompt.
- **Folder, model and context**: for example `~/proj · Opus 5.5 · 152k context`, with an optional fill bar.
- **Timeline**: a strip of the last hour showing working (blue), waiting (orange) and idle (grey).
- **Buttons**: open the folder, or copy a resume command.

Clicking a row focuses the window that hosts that session (configurable).

Accounts with no running session are listed under **Other accounts** with their quota.

## Notifications

<p align="center"><img src="docs/notification.png" width="533" alt="Notification: pixel-garden needs you, Permission prompt, Bash, Run the test suite"></p>

- **"<name> needs you"** when a session starts waiting for a permission decision or an answer. It names the tool, for example `Permission prompt · Bash · Run the test suite`, and is withdrawn once you respond. A dialog you open yourself from an idle prompt, like `/model` or `/config`, doesn't notify.
- **"<name> finished"** when a working session goes idle and stays idle for 2 s. It quotes the prompt that was finished.

## Settings

Open them from **Settings…** in the menu, or run `gnome-extensions prefs agent-sessions@j-nokwal.github.io`. Every change applies immediately.

<p align="center"><img src="docs/settings.png" width="460" alt="Settings window, Panel page: panel area, position in area, manual index, animations, quota in the panel, hide when nothing is running"></p>

| Page | Settings |
|---|---|
| Panel | **Position**: panel area (left / center / right), position in that area (first / center / last / manual index), and the index · animations · quota in the panel · hide when nothing is running |
| Menu | quota bars · live activity · model and context · context window size (auto shows the count only; 200k or 1M also draws a bar) · status timeline and its length · what clicking a session does (focus window / open folder / copy resume command / nothing) · action buttons |
| Alerts | notify when a session needs you · notify when a session finishes |
| Profiles | find profiles from running sessions · include background, daemon and SDK sessions · extra config directories |

## How it works

No hooks, network calls or credentials are involved. Everything is read from local files.

- **Sessions**: Claude Code keeps one JSON file per process at `<config dir>/sessions/<pid>.json` and rewrites it on every status change (`busy` / `idle` / `waiting`). The extension:
  - watches those directories,
  - checks liveness every 3 s against `/proc/<pid>/stat`, so crashed sessions disappear,
  - never opens the `.key` files.
- **Profiles**:
  - `~/.claude` always.
  - With cswap, every profile under `$XDG_DATA_HOME/claude-swap/sessions/`, labelled from `sequence.json`.
  - With **Find profiles from running sessions** on, the `CLAUDE_CONFIG_DIR` of any running Claude, found through `$XDG_RUNTIME_DIR/cc-socks/<pid>.sock`.
  - Anything listed under **Extra config directories**.
- **Quota**: from cswap's `cache/usage.json` or Claude's own cache in `.claude.json`, whichever was fetched more recently. Claude's cache counts only if it belongs to the signed-in account. A window that has already reset is hidden until fresh data arrives. Both caches refresh while Claude or cswap runs.
- **Activity, model and context**: from the tail of the session's transcript, `<config dir>/projects/<cwd>/<sessionId>.jsonl`. Only the last 128 KB is read, and only when the file changed.

## Install

```bash
./install.sh
```

The script compiles the settings schema and symlinks `extension/` into `~/.local/share/gnome-shell/extensions/`. On Wayland, GNOME Shell only discovers new extensions at startup, so either log out and back in, then run `gnome-extensions enable agent-sessions@j-nokwal.github.io`, or use the live load below.

### Without logging out

```bash
./load-live.sh
```

Then:
1. Press **Alt+F2**, type `lg`, press Enter.
2. Paste with **Ctrl+V** and press Enter. Looking Glass should answer `ACTIVE`.
3. Press Esc.

This loads the extension into the running shell and marks it enabled, so it also starts at every later login. Run the script again after editing the code to reload it.

GNOME caches modules by path, so each run loads a fresh copy from `$XDG_RUNTIME_DIR/agent-sessions-live/`. That directory is cleared at logout.

## Build a release zip

```bash
./pack.sh    # → dist/agent-sessions@j-nokwal.github.io.shell-extension.zip
```

That zip is what you upload at https://extensions.gnome.org/upload/.

## Test

```bash
gjs -m test/scanner.test.js       # registry scanning, liveness, labels, profiles with and without cswap, quota sources
gjs -m test/activity.test.js      # transcript parsing, model/tool labels, status timeline
gjs -m test/transitions.test.js   # notification rules + format helpers
gjs -m test/dump.js [--all]       # print what the panel would show right now
```

## Limitations

- **Focus window** brings up the terminal or editor window, not the tab. All tabs share one terminal process, so on Wayland a pid can't be mapped to a tab. When a terminal has several windows, the one whose title contains the session name wins. Sessions inside tmux or screen have no window ancestor (the server belongs to systemd), so clicking them shows "No window found".
- **Copy resume command** gives `cd <dir> && cswap run N -- --resume <id>`, or `claude --resume <id>` with the matching `CLAUDE_CONFIG_DIR`. If the session is still running, that starts a second Claude on the same conversation.
- **Context window** can't be read from the files, so it defaults to showing the token count only.
- GNOME disables extensions while the screen is locked. Changes that happen while locked don't notify, but the panel shows the current state once you unlock.

Screenshots use made-up accounts and sessions.

## License

MIT. See [LICENSE](LICENSE).
