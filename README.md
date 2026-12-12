# Liquid Lyrics

A Spicetify extension that brings an Apple Music-inspired lyrics view into Spotify's main panel with word-by-word highlighting and a dynamic animated background.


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

## Requirements

- [Spotify desktop with Spicetify installed](https://spicetify.app/docs/getting-started)
- Node.js, if you're building from source

## Installation

### Spicetify Marketplace

Open [Marketplace](https://github.com/spicetify/marketplace) in Spotify, search for **Liquid Lyrics**, and click **Install**.

### GitHub Release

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

### Build from source

```sh
git clone https://github.com/abirwalker/liquid-lyrics.git
cd liquid-lyrics
npm ci
npm run build
```

The build creates `dist/liquid-lyrics.js`. If it hasn't already been copied into your Extensions folder, copy it to the path above, then run the two `spicetify` commands above.

## Using it

The Liquid Lyrics icon takes the place of Spotify's usual lyrics button in the player controls. Click it to open the lyric view, or press `Ctrl+Alt+L` (`Cmd+Alt+L` on macOS). Press `Escape` to return to Spotify.

You can also open Liquid Lyrics from Spotify's full-screen button, featuring synced lyrics alongside album artwork and integrated playback controls.

![Liquid Lyrics button in Spotify's player controls](docs/player-button.png)

## Where lyrics come from

Liquid Lyrics checks BiniLyrics and LyricsPlus first. If neither returns synced lyrics, it tries Spotify, AMLL, and LRCLIB. Word timing takes priority over line timing, with plain text as the last resort. Availability depends on the recording, so some songs won't have word-by-word highlighting.

## Changelog

See the [changelog](Extension/CHANGELOG.md) for release notes.

## Credits

The lyric player and animated background use [AMLL Core](https://github.com/amll-dev/applemusic-like-lyrics). Thanks to [Binimum](https://github.com/binimum) for running the [BiniLyrics](https://lyrics-api.binimum.org) and [LyricsPlus](https://lyricsplus.binimum.org) servers used here. LyricsPlus is [ibratabian17's project](https://github.com/ibratabian17/lyricsplus). Spotify, [AMLL](https://github.com/amll-dev), and [LRCLIB](https://lrclib.net) provide the other lyric fallbacks.

## License

Copyright (C) 2026 abirwalker. Liquid Lyrics is licensed under [AGPL-3.0-only](LICENSE), matching AMLL Core's license. It is provided without warranty.

This license covers the extension's code. Third-party dependencies retain their own licenses; lyric content and access to provider services are governed separately by their respective rights and terms.
