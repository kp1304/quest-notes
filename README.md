# Quest Notes

An Obsidian plugin that keeps your notes the same on every device, through your own Nextcloud. Your notes stay ordinary files in one folder there, so you can always read them without this plugin.

**Make a copy of your vault first.** This plugin is new.

## Install

On a Mac or Linux, close Obsidian and paste this in a terminal. Change the first line to where your notes are.

    V="$HOME/Documents/Obsidian Vault"
    D="$V/.obsidian/plugins/quest-notes"
    if [ -d "$V/.obsidian" ]; then mkdir -p "$D"; for f in main.js manifest.json; do curl -fL -o "$D/$f" "https://github.com/kp1304/quest-notes/releases/latest/download/$f"; done; ls -l "$D"; else echo "There is no vault at $V"; fi

It worked when it lists `main.js` and `manifest.json`.

On Windows or a phone, and to get updates by itself everywhere: in Obsidian install the community plugin **BRAT**, choose **Add beta plugin**, and enter `kp1304/quest-notes`.

Then turn on **Quest Notes** under **Settings**, **Community plugins**.

## Start

1. In the settings of Quest Notes, fill in the address of your Nextcloud and press **Connect**. You sign in at Nextcloud itself. Every device gets a password of its own, which you can take back in Nextcloud under **Settings**, **Security**.
2. Check the **Folder on Nextcloud**. It has to be the same on every device.
3. Press **First sync**. You see a list of what will happen, and nothing happens before you press **Start**.

Do not let another program sync the same notes, such as iCloud, Obsidian Sync, Autosync or the Nextcloud app.

## How it decides

It compares each file here, the file on Nextcloud, and what both were after the last sync.

- Changed on one side: the other side gets it.
- Changed on both sides: both versions are kept. Yours becomes a copy, such as `Shopping (infy, 2026-12-31 23.16).md`, and it tells you.
- Deleted on one side: it goes to the trash on the other. When it was also changed, the change wins and it stays.
- A first sync never deletes anything.
- If more than a fifth of your files, or more than 30, would be deleted, it stops and asks.
- If the folder on Nextcloud is gone, it stops. It never takes that for "everything was deleted".
- Before it replaces or removes a file it looks once more whether you changed it meanwhile. If so, it waits for the next round.

It syncs when you open Obsidian, 15 seconds after you stop typing, and every 5 minutes. A phone only syncs while Obsidian is open.

Not synced: Obsidian's own settings and plugins, hidden files, files over 90 MB, names that Windows or Android cannot store, and two names that differ only in capitals. Those are listed under **Show what it would do**.

## For developers

`src/plan.ts` decides, `src/sync.ts` does, `src/nextcloud.ts` talks to the server, `src/main.ts` is the part inside Obsidian.

    npm ci && npm run check && npm test && npm run build
    RUNS=30000 npm test      # random life on three devices with broken connections: no text may get lost
    NC=http://… NCUSER=… NCPASS=… node --experimental-strip-types --test test/nextcloud.test.ts

For a release, raise the version in `manifest.json`, `package.json` and `versions.json`, and push a tag with that number. Or press **Run workflow** on the Actions page, under Release: that makes the tag as well.
