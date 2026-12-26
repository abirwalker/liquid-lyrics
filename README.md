# Liquid Lyrics

A Spicetify extension that brings an Apple Music-inspired lyrics view into Spotify's main panel with word-by-word highlighting and a dynamic animated background.

<p align="center"><img src="docs/preview.webp" width="480" alt="Liquid Lyrics highlighting the lyrics of Yellow word by word"></p>

## Preview

<table>
  <tr>
    <td width="50%"><a href="https://github.com/user-attachments/assets/d41680da-428a-46f8-881b-c224f0702f21"><img src="docs/clip-open.jpg" alt="Opening Liquid Lyrics on Cruel World"></a><br><a href="https://github.com/user-attachments/assets/d41680da-428a-46f8-881b-c224f0702f21">Opening the lyrics view</a></td>
    <td width="50%"><a href="https://github.com/user-attachments/assets/6c4aa6b7-758c-4c71-b0c4-1e6f93ce60c4"><img src="docs/clip-main-view.jpg" alt="Main view on I Know the End"></a><br><a href="https://github.com/user-attachments/assets/6c4aa6b7-758c-4c71-b0c4-1e6f93ce60c4">Main view</a></td>
  </tr>
  <tr>
    <td width="50%"><a href="https://github.com/user-attachments/assets/06d245a7-9a37-4a62-af37-4d04c5ac2712"><img src="docs/clip-full-screen-wolves.jpg" alt="Full screen on Wolves"></a><br><a href="https://github.com/user-attachments/assets/06d245a7-9a37-4a62-af37-4d04c5ac2712">Full screen</a></td>
    <td width="50%"><a href="https://github.com/user-attachments/assets/592000f7-a9f7-4102-b60f-a233f9528270"><img src="docs/clip-full-screen-cyberpunk.jpg" alt="Full screen on Cyberpunk"></a><br><a href="https://github.com/user-attachments/assets/592000f7-a9f7-4102-b60f-a233f9528270">Full screen, another song</a></td>
  </tr>
</table>

## Installation

Liquid Lyrics runs in the Spotify desktop app through [Spicetify](https://spicetify.app), on both Free and Premium accounts.

1. **Install Spicetify.**

   <details>
   <summary>Show the commands</summary>

   Windows (PowerShell):

   ```powershell
   iwr -useb https://raw.githubusercontent.com/spicetify/cli/main/install.ps1 | iex
   ```

   macOS / Linux:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/spicetify/cli/main/install.sh | sh
   ```

   </details>

   Spicetify can't modify the Snap version of Spotify on Linux. See the [Spicetify guide](https://spicetify.app/docs/getting-started) for other setups.

2. **Check for Marketplace.** Look for the Marketplace button in Spotify. If it's missing, install it:

   <details>
   <summary>Show the commands</summary>

   Windows (PowerShell):

   ```powershell
   iwr -useb https://raw.githubusercontent.com/spicetify/marketplace/main/resources/install.ps1 | iex
   ```

   macOS / Linux:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/spicetify/marketplace/main/resources/install.sh | sh
   ```

   </details>

3. **Install Liquid Lyrics.** Open Marketplace, search for **Liquid Lyrics** (click **Load More** if it doesn't show up), and click **Install**.

<details>
<summary><strong>Install from a file</strong></summary>

Download `liquid-lyrics.js` from the [latest release](https://github.com/abirwalker/liquid-lyrics/releases/latest) and place it in your Extensions folder:

| Platform | Extensions folder |
| --- | --- |
| Windows | `%appdata%\spicetify\Extensions\` |
| Linux / macOS | `~/.config/spicetify/Extensions/` |

Then run:

```sh
spicetify config extensions liquid-lyrics.js
spicetify apply
```

A file install doesn't update itself. To update, download the new release and replace the file.

</details>

<details>
<summary><strong>Build from source</strong></summary>

You'll need Node.js.

```sh
git clone https://github.com/abirwalker/liquid-lyrics.git
cd liquid-lyrics
npm ci
npm run build
```

The build writes `dist/liquid-lyrics.js`. Copy it to your Extensions folder if the build didn't, then run the two `spicetify` commands from "Install from a file".

</details>

## Using it

The Liquid Lyrics icon replaces Spotify's lyrics button in the player controls. Click it or press `Ctrl+Alt+L` (`Cmd+Alt+L` on macOS) to open the lyrics view, and press `Escape` to go back to Spotify.

Spotify's full-screen button opens the full-screen view.

![Liquid Lyrics button in Spotify's player controls](docs/player-button.png)

## Troubleshooting

**Liquid Lyrics disappeared after a Spotify update.** Spotify updates undo Spicetify's changes. Run `spicetify update`, then `spicetify apply`, and if that doesn't bring it back, `spicetify backup apply`.

**Lyrics are missing, wrong or out of sync.** Singles, album versions and remasters can have different lyrics or timing, so try another release of the same song. If it's still wrong, [open an issue](https://github.com/abirwalker/liquid-lyrics/issues) with the song's Spotify link.

## Uninstalling

In Marketplace, go to the **Installed** tab, open Liquid Lyrics and click **Remove**. For a file install, run:

```sh
spicetify config extensions liquid-lyrics.js-
spicetify apply
```

Then delete `liquid-lyrics.js` from your Extensions folder.

## Where lyrics come from

Liquid Lyrics checks BiniLyrics and LyricsPlus first. If neither returns synced lyrics, it tries Spotify, AMLL, and LRCLIB. Word timing takes priority over line timing, with plain text as the last resort. Availability depends on the recording, so some songs won't have word-by-word highlighting.

You can also use your own lyrics for a song. Drop a file on the lyrics view, or choose **Add lyrics file** in the full-screen menu or **Add file** in Liquid Lyrics settings. It reads TTML (including files from AMLL's tools), LRC and enhanced LRC, SRT, WebVTT, YRC, QRC, LYS and plain text. Your file is saved for that song and shows instead of the lyrics Liquid Lyrics finds, until you remove it.

The dialog keeps the song you opened it on, even if playback moves on. You can also choose or drop up to 50 files at once. Liquid Lyrics suggests songs from your queue and recent tracks in this session using filenames and LRC tags. Check each match, choose a different song or skip a file before importing. Replacing saved files requires confirmation.

## Changelog

See the [changelog](Extension/CHANGELOG.md) for release notes.

## Credits

The lyric player and animated background use [AMLL Core](https://github.com/amll-dev/applemusic-like-lyrics). Thanks to [Binimum](https://github.com/binimum) for running the [BiniLyrics](https://lyrics-api.binimum.org) and [LyricsPlus](https://lyricsplus.binimum.org) servers used here. LyricsPlus is [ibratabian17's project](https://github.com/ibratabian17/lyricsplus). Spotify, [AMLL](https://github.com/amll-dev), and [LRCLIB](https://lrclib.net) provide the other lyric fallbacks.

## License

Copyright (C) 2026 abirwalker. Liquid Lyrics is licensed under [AGPL-3.0-only](LICENSE), matching AMLL Core's license. It is provided without warranty.

This license covers the extension's code. Third-party dependencies retain their own licenses; lyric content and access to provider services are governed separately by their respective rights and terms.

Liquid Lyrics isn't affiliated with or endorsed by Spotify. Spotify is a trademark of Spotify AB.
