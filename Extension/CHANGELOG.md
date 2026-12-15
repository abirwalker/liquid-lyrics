# Changelog

## [1.5.0] - 2026-12-16

- Add a Settings panel to the full-screen track menu: clear saved lyrics, unmark instrumental songs, choose how romanization shows and turn on debug logging.
- Show lyrics in English letters so you can sing along: Apple Music's own romanization when it has one, and built-in romanization for Korean, Mandarin and Cantonese.
- Romanize Japanese too, after a one-time dictionary download from Settings that stays saved.
- Show romanization above each line or as the main lyrics, also for lyrics without timing.
- Find lyrics for more songs: titles with apostrophes, feature credits in the title, and co-artists written in another script.
- Look up BiniLyrics by the song's exact recording first, so remixes and songs with the same name get the right lyrics.
- Clicking a line or pressing Up and Down jumps there without bouncing back while Spotify catches up, and quick presses step one line each.
- Hide interlude dots that could stay on screen after a break, and stop lyric glow and highlights getting cut off at the edges.
- Check every romanization download against a known fingerprint before using it.

## [1.4.1] - 2026-12-10

- Every Marketplace install now runs the newest Liquid Lyrics, whichever version it was installed from, so nobody gets stuck on an old release.
- Land long forward seeks on the new line without scrolling past it.
- Show what changed after an update, in a glass card that closes by itself after 5 seconds.

## [1.4.0] - 2026-12-07

- Mark a track as instrumental from the full-screen track menu when no lyrics are found; marked tracks skip the lyrics search until you unmark them.
- Show instrumental tracks their own messages, add a few new ones for tracks without lyrics, and load instrumental tracks from the cache instead of searching every provider on each play.
- Retry automatically when lyrics servers are unreachable (after 5 and 20 seconds, and again when back online), and show the "can't reach lyrics servers" message only during real outages.
- Clean up the lyrics cache shortly after startup, keeping the newest 1000 entries, and ask AMLL first for songs with Chinese titles or artists.
- Upgrade to AMLL Core 0.7.2, with word glows and floats that settle cleanly when a line ends.
- Land long backward seeks on the new line without scrolling past it; long forward seeks keep their bounce.
- Give the full-screen controls one live glass material with edge refraction and light that follows the pointer, keeping round edges at fractional display scales and staying smooth while the pointer moves.
- Keep the background visible after closing the lyrics while a cover is still loading.
- Remove styles left behind by older Liquid Lyrics copies, and detect renamed file copies such as liquid-lyrics (1).js.

## [1.3.3] - 2026-11-18

- Run only one copy of Liquid Lyrics at a time, so updating from Marketplace no longer leaves the older version loading beside the new one.
- Remove older Liquid Lyrics installs from Marketplace automatically; restart Spotify once to finish.
- Show the commands to remove an extra copy installed from a file, even when it was renamed.

## [1.3.2] - 2026-11-18

- Find word-synced lyrics for songs whose artist is listed in another script on BiniLyrics, such as Cruel World by Holly Humberstone, when the title, album and length all match.
- Escape now closes Spotify's search box, context menus and panels first; the lyrics view closes on the next press.
- Keep the lyrics cache working after a slow start, so replayed songs load from cache instead of refetching until Spotify restarts.

## [1.3.1] - 2026-11-16

- Apply Apple Liquid Glass styling, active pill states, and tactile press feedback to full-screen controls.
- Add heart split and monochrome particle burst animations on full-screen Like/Unlike (with async Spotify toggle sync) and capsule icon feedback for Copy Song Link.
- Improve WebGL background cleanup, pause-jitter playback guards, and isolate dev/prod logging.

## [1.3.0] - 2026-10-18

- Upgrade to AMLL Core 0.6.0 which provides up to 7x faster playback frames and 20x faster layout passes.
- Eliminate long-session GPU memory and texture leaks in animated background by proactively pruning stale WebGL states during track transitions.
- Pixel-align credits horizontally to lyrics at 480px with an exact 32px vertical gap matching the 0.5.2 baseline.
- Add smooth 0.6s cubic-bezier opacity transition to 1.0 for credits with seamless outro vocals focus handoff.

## [1.2.1] - 2026-10-15

- Add a fullscreen track menu with native Spotify wording and icons: Save to / Remove from Liked Songs with a green liked heart, Go to song, Go to artist, Go to album and Copy Song Link.
- Make the fullscreen volume expand while pressed and collapse smoothly after release.
- Keep the timeline knob on the dropped position until playback catches up, and ease its thick-to-thin animation over 180ms.

## [1.2.0] - 2026-10-05

- Open Liquid Lyrics from Spotify's full-screen button with artwork always visible and playback controls beneath the cover.
- Add play/pause, previous/next, shuffle, repeat, seeking, volume and mute controls that scale with the artwork.
- Restore the previous main view when leaving full-screen, including Escape and browser full-screen exit.
- Share one lyrics-loading controller across views without starting another provider lookup when entering full-screen.
- Archive the 1.0.x and 1.1.x builds under Extension/Build/old; existing GitHub release assets remain available.

## [1.1.7] - 2026-10-03

- Match featured artists across title and artist credits while keeping solo, collaboration and remix recordings distinct.
- Preserve featured credits through cleaned-title fallbacks, including credits listed only in the title.
- Separate cached recordings by album and duration, and prevent old cache entries from bypassing the corrected matching rules.
- Validate LRCLIB recording credits before accepting direct lookup results.

## [1.1.6] - 2026-10-03

- Match soundtrack titles using film credits and album metadata instead of a hardcoded film name, while preserving recording versions and collaborator credits.
- Reject unrequested Bini DJ mixes and medleys that can return another song's lyrics.
- Refresh older Bini cache entries under the corrected matching rules while preserving other providers' cached results.

## [1.1.5] - 2026-10-03

- Keep the background brightness steady after the final synced lyric ends while the song continues.
- Keep writer credits readable without darkening the whole view.

## [1.1.4] - 2026-10-03

- Keep lyric font sizes consistent with and without the artwork panel when Now Playing opens or closes.
- Preserve the artwork layout's font proportions while respecting Spotify zoom and sidebar resizing.

## [1.1.3] - 2026-10-03

- Keep the cover hidden when switching from an open Now Playing view to Queue, and visible when Queue opens from a closed Now Playing view.
- Preserve the cover state through Queue loading so the lyric layout does not briefly jump.

## [1.1.2] - 2026-10-03

- Keep the artwork panel visible while Queue opens, avoiding a brief jump in the lyric layout.

## [1.1.1] - 2026-10-03

- Link the track title, artists and album name to their Spotify pages.

## [1.1.0] - 2026-10-02

- Show album artwork, track title and artists beside the lyrics when Now Playing is hidden.
- Hide the artwork panel when Now Playing is open or there is not enough room for readable lyrics.
- Scale the artwork and lyric text with the view and Spotify's zoom controls.

## [1.0.0] - 2026-10-01

First public release of Liquid Lyrics.

- An Apple Music-inspired lyric view with word highlighting, line sync and an animated background.
- BiniLyrics and LyricsPlus for synced lyrics, with Spotify, AMLL and LRCLIB as fallbacks.
- Cleaner song queries and local matching to distinguish recordings without repeated searches.
- Backing vocals, interlude dots, songwriter credits and lyric provider attribution.
- Playback control button, keyboard shortcut and click-to-seek support.
- Versioned extension builds and a Marketplace manifest, licensed under AGPL-3.0-only.
