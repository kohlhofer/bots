# The Mac App

`Bots.app` is a small native window onto the bots that runs on your Mac. bots itself stays what it is: a background service, the login agent (`bots service install`, [Running](running.md#the-login-agent)). Quitting the app leaves bots running, and a phone or another computer on your tailnet reaches it exactly as before. Start and Stop in the menu are the only way the app changes that.

## What it does

- **Install without Terminal.** On a Mac without bots it opens Set up bots: it asks what the personas should call you and runs the installer that ships inside the app (`install/install.sh`, the same one the one-line install runs), showing its output. It needs no admin password. Run it again to repair an install.
- **A window onto the page.** It signs in with a one-time code from `POST /api/signin/code` (the token is read from `~/.config/bots/token` and never reaches the page), and keeps the page's storage like a browser. When bots does not answer (it is restarting, after an update, or stopped) the window says so instead of staying blank, and signs in again by itself once bots answers. A link to anywhere other than this bots (OpenAI's sign-in page, GitHub, a page a persona names) opens in your default browser.
- **Downloads.** A file the page hands you (a persona's Export, a file from work/) is saved in ~/Downloads under its own name, numbered as Finder does when that name is taken (`ops 2.zip`), and shown in Finder. A download that fails says so and leaves nothing behind.
- **The menu bar.** Whether bots answers and whether its model is ready, how many approvals wait (with a link to them), Open bots, Settings, Stop bots or Start bots, Keep this Mac awake, Open at login, Show the log, and Quit (bots keeps running).
- **Start and Stop.** Stop runs `bots service stop`: the login agent is unloaded and bots is off until Start or your next login. When runs are going or waiting it says how many and asks first; a run stopped this way carries on when bots starts again, as after any restart. Start runs `bots service start`. Both need the login agent the installer puts in place ([Running](running.md#the-login-agent)).
- **Notifications.** It asks `GET /api/status` every 15 seconds. When more approvals wait than before, it shows a notification that opens the Approvals page; the notification says how many, never what a card holds, so nothing of a card shows on the lock screen. The Dock icon carries the count. The first answer after launch only sets the count.
- **Keep this Mac awake.** While the app runs, one power assertion stops idle sleep, so schedules run on time (the display still sleeps; a closed lid still sleeps). Off by default.

It reads where bots is from the files bots writes: the app root `~/.local/share/bots` (or `BOTS_APP_ROOT`), the login agent's plist for `BOTS_PORT` and `BOTS_HOUSE`, then `port:` in `bots.yaml`, then 7766.

A phone or another computer gets the same notifications from the page itself: Settings, System, Notifications turns on Web Push for that device ([Settings Page](settings-page.md)).

## Building it

The app's icon is the house's mark, the blob among its swarm: `mac/icon.swift` draws `mac/icon.svg` at each size an `.iconset` needs, and `mac/icon-small.svg` (the blob and its two biggest buddies, without the dots) at 16 and 32 points. While the app runs, the Dock icon follows the house's mood from `GET /api/status` (`dockMood` in `Watch.swift`): the plain icon while a bot works or bots does not answer, `mac/icon-needs.svg` (a hand raised) while a card waits, and `mac/icon-quiet.svg` (asleep) when nothing runs. It is a still picture, changed only when the mood does; unread messages are not in the status, so only a waiting card raises the hand. The source is `mac/` (Swift, AppKit and WebKit, no other dependencies); `swift test` in `mac/` runs its tests. `mac/build.sh` builds `mac/dist/Bots.app` and `mac/dist/Bots.dmg` for Apple silicon and Intel:

```sh
mac/build.sh                                   # ad-hoc signed: opens on this Mac only
SIGN_ID="Developer ID Application: Name (TEAMID)" NOTARY_PROFILE=bots mac/build.sh
```

The second form signs with the hardened runtime, notarizes the DMG with `xcrun notarytool` (a keychain profile made once with `xcrun notarytool store-credentials bots`) and staples it, so it opens on any Mac. It needs a Developer ID Application certificate from a paid Apple developer account. `BOTS_APP_SNAPSHOT=<file.png>` makes a running app write what its window shows, three seconds after the page loads: how the app is checked without screen recording.

A release attaches `Bots.dmg` to its GitHub release ([Releasing](releasing.md)). The app updates bots the way bots updates itself (Settings, System, Updates); a new app version is downloaded again from the release page.
