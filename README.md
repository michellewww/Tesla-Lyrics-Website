# Tesla Lyrics

Live, synced lyrics for whatever is playing on your Spotify, made for a car touchscreen
(and it works fine on a laptop or phone too). It is a static site hosted on GitHub Pages:
no server and no client secret.

**Live site:** https://michellewww.github.io/Tesla-Lyrics-Website/ (once Pages is enabled, see below)
**Try it without Spotify:** add `?demo` to the URL.

## Features

- **Karaoke-style, word-by-word highlighting** when the lyrics have real word timings (LRCLIB's "Lyricsfile" format
  or enhanced LRC). Lines without word timing are highlighted as a whole line; nothing is guessed.
- **Finds lyrics in any language or script.** If the exact lookup misses, it keeps trying:
  - under the song's names in the other language. Spotify shows 李荣浩 or "Ronghao Li", 林俊傑 or "JJ Lin",
    depending on the browser's language; the app asks Spotify for both (English and Chinese) and searches and checks
    every source under either, in Simplified and Traditional;
  - by title alone, in Simplified and Traditional (Taiwan and Hong Kong forms).

  Every LRCLIB result must have the same song name, the same artist and (for the title-only search) a length within
  2 s — a near miss is not shown, since NetEase can still have the song. Synced lyrics are preferred, and plain
  lyrics are shown if that's all there is. A copy whose times most other copies contradict is passed over.
- **Lyrics appear as soon as any are found.** The search for a better copy (word by word, or the right words) goes on in
  the background, and the lyrics are exchanged in place. A search cut short by a bad connection is repeated by itself.
- **The next song's lyrics are fetched early.** While a song plays, the app looks at Spotify's queue and gets the next
  song's lyrics, so they are there as soon as Spotify reports the change. Spotify still decides when that is.
- **Line sync that stays smooth.** It polls Spotify every second while music plays and interpolates the position
  locally every frame.
- **Tap any line to jump there.** Also play/pause, previous/next, and a seek bar you can tap or drag.
- **Adjustments:** text size, line spacing, timing offset (±0.1 s / ±0.5 s steps), left or centered alignment, karaoke on/off,
  show translations, highlight colour (default, album colour, green, gold, pink), background (blurred cover or
  album colour), full screen.
- **Light/dark mode switches automatically.** Auto follows the device's light/dark setting. In browsers that don't
  share it (Tesla's), it switches at local sunrise and sunset instead, using [suncalc](https://github.com/mourner/suncalc)
  and your location. The location is asked for once, rounded to about 10 km, and kept on the device. Without it, light
  runs 07:00–19:00. A ☀️/🌙 button flips the theme by hand (flipping back to what Auto would pick returns to Auto), and
  Settings has Auto / Light / Dark.
- **Two layouts.** *Compact* is for the Tesla browser next to the driving view (and phones). It keeps a small header,
  gives the lyrics the full width, and puts the adjustment buttons in a bar at the bottom, nearest your hand. In Tesla's
  browser it also hides our play/skip buttons, since the car's own media card already has them; other browsers keep
  them in the header. *Full* adds the big cover and playback buttons, for when the browser is full
  screen. Auto picks Full for wide windows and Compact otherwise; Settings → Layout overrides it.
- **English and Simplified Chinese UI.** It picks the language from the browser, and you can change it in Settings.
  Chinese lyrics get proper CJK fonts and `lang` tags, and bilingual LRC files show the translation under each line.
- **Traditional → Simplified Chinese.** Traditional lyrics and song titles are shown in Simplified characters by
  default (toggle in Settings). Conversion uses [opencc-js](https://github.com/nk2028/opencc-js), the JavaScript port
  of OpenCC. It is character-level Taiwan → Mainland (`tw` → `cn`), so wording isn't localised, and anything OpenCC
  leaves unconverted stays Traditional. Japanese and Korean lyrics are never converted. Word timings are kept, and the
  converter (109 KB) is only downloaded when Chinese text appears.
- Handles the edge cases: nothing playing, ads, podcasts, instrumental tracks, unsynced lyrics, no lyrics found,
  rate limits, expired logins and flaky connections.

## How it works

```
Spotify Web API ──(PKCE OAuth, every second)──▶ currently-playing ──▶ PlaybackSync (position) ─┐
                                                                                               ├─▶ active line + word fill
NetEase (Chinese songs first) + LRCLIB (get → searches) ──▶ lyrics ────────────────────────────┘
```

| File | What it does |
| --- | --- |
| `public/js/auth.js` | Authorization Code + PKCE login, token refresh (single-flight), logout |
| `public/js/spotify.js` | `currently-playing`, play/pause/next/previous/seek; 401 → refresh + retry, 429 → back off |
| `public/js/nudge.js` | Asks the player to report after each song change and times the answer, to learn how late its report was |
| `public/js/empty.js` | Keeps the song and its lyrics running when Spotify wrongly says nothing is playing |
| `public/js/events.js` | A short saved log of notable events (song changes, empty replies, failures), shown in Debug info |
| `public/js/report.js` | The Report button: sends the debug readout to an ntfy.sh topic |
| `scripts/collect-reports.mjs` | Hourly job (`.github/workflows/reports.yml`) that files those reports as issues labelled `report` |
| `public/js/clock.js` | Interpolates playback position between polls |
| `public/js/config.js` | The settings of the site: Client ID, polling, lyric sources, report channel |
| `public/js/net.js` | A deadline for every request |
| `public/js/settings.js`, `theme.js`, `color.js` | Saved preferences, light/dark mode, colours from the album cover |
| `public/js/demo.js` | The `?demo` songs and the simulated car |
| `public/js/sync.js` | Follows what a short buffer of Spotify's late, noisy position reports agrees on |
| `public/js/lyrics.js` | LRCLIB lookup with fallbacks, picks Lyricsfile → LRC → plain, caches in localStorage |
| `public/js/ahead.js` | Fetches the lyrics of the next song in Spotify's queue while the current one plays |
| `public/js/qq.js` | Optional backup: timed lyrics from QQ Music through the relay |
| `public/js/netease.js` | Timed lyrics from NetEase Cloud Music through a public relay; asked first for Chinese songs |
| `relay/qq-lyrics-worker.js` | The relay (a Cloudflare Worker) that passes lyric requests on to QQ Music; not part of the site |
| `public/js/lrc.js` | LRC parser (multi-timestamp, `[offset]`, enhanced word tags, translations), Lyricsfile parser |
| `public/js/yaml.js` | Tiny YAML-subset parser for LRCLIB's Lyricsfile |
| `public/js/karaoke.js` | Splits a line into timed segments for the word-by-word fill |
| `public/js/match.js` | Cleans Spotify titles ("- Remastered 2011", "(feat. X)") and picks the best search result |
| `public/js/i18n.js` | English / 简体中文 strings |
| `public/js/t2s.js` | Traditional → Simplified via the vendored opencc-js (`public/vendor/opencc-js/`) |
| `public/js/s2t.js` | Simplified → Traditional, only for searching LRCLIB (~1 MB, loaded only after a miss) |
| `scripts/smoke.mjs` | Opens the pages in headless Chrome before each deploy and checks that they start |
| `public/js/storage.js` | localStorage, or an in-memory fallback if the browser blocks it |
| `public/js/sun.js` | Day/night from the sun's position (vendored suncalc), for browsers that don't report dark mode |
| `public/js/app.js` | UI wiring, polling loop, rendering |

Lyrics come from [LRCLIB](https://lrclib.net), a free, open, CORS-enabled lyrics database that needs no API key.
Spotify's own lyrics are not available through its public API.

## Setup

### 1. Create a Spotify app (one time)

1. Go to <https://developer.spotify.com/dashboard> and click **Create app** (any name and description).
2. Under **Redirect URIs** add both of these (they must match exactly, including the trailing slash):
   - `https://michellewww.github.io/Tesla-Lyrics-Website/`
   - `http://127.0.0.1:5173/` (for local testing; Spotify no longer accepts `localhost`)
3. Under **Which API/SDKs are you planning to use?** tick **Web API**, then save.
4. Copy the **Client ID**. It is not secret, since PKCE never uses the client secret.

Spotify's Development Mode rules (as of 2026): the app owner needs **Spotify Premium**, and up to **5 users** can
use the app. Add anyone else (by their Spotify email) under the app's **User Management** tab. Playback controls
(play/pause/skip/seek) need Premium; showing lyrics doesn't.

### 2. Configure the Client ID

Pick one:
- **Recommended:** put it in `public/js/config.js` (`spotifyClientId: '…'`) and push. Everyone using the site, including
  the car, skips the setup screen.
- Or leave it empty and paste it into the setup screen the first time you open the site. It is saved in that browser only.

### 3. Turn on GitHub Pages

In the repo go to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions**. Every push to `main`
then runs the tests and deploys the `public/` folder (`.github/workflows/deploy.yml`).

### Where lyrics come from

- **LRCLIB** for every song. It is asked first for songs with non-Chinese names, and has word-by-word timing for some.
- **NetEase Cloud Music (网易云音乐)** for songs with Chinese (or Japanese/Korean) names, where LRCLIB often has
  only plain text or nothing. It is asked first for those, through a public relay that needs no setup. LRCLIB is
  searched at the same time. Its lyrics are used when NetEase has no timed ones or the relay is slow or down — and also
  when it has word-by-word timing for the song, with the same words at the same times as NetEase's (if they differ,
  NetEase's stay). For other songs NetEase is the fallback when LRCLIB has nothing timed. The relay is run by a third
  party and could stop working. It turns away more than about five requests in ten seconds, so the app spaces them out.
  `chineseSourcesFirst` and `neteaseApi` in `public/js/config.js` control all this.
- **QQ Music**, optionally, through a relay of your own (next section).

### 4. QQ Music backup (optional)

LRCLIB has no timed lyrics for some songs, mostly Chinese ones. QQ Music usually does, but its servers don't let a web
page read their replies directly, so the page asks through a small relay that you run yourself on Cloudflare's free
plan (100,000 requests a day; no card needed).

1. Create a free account at [dash.cloudflare.com](https://dash.cloudflare.com/).
2. Go to **Workers & Pages → Create → Start with Hello World!**, give it a name such as `qq-lyrics`, and deploy.
3. Open **Edit code**, replace everything with the contents of [`relay/qq-lyrics-worker.js`](relay/qq-lyrics-worker.js),
   and press **Deploy**.
4. Copy the Worker's address (like `https://qq-lyrics.yourname.workers.dev`) into `lyricsRelay` in
   [`public/js/config.js`](public/js/config.js), then commit and push.

To check the relay, open `<its address>/search?q=林俊杰` in a browser: it should show a page of JSON. With a relay set, QQ Music is
asked before NetEase for Chinese songs. A QQ Music match needs the same title, the same artist (or album, when the
artist's name is in another language) and a length within 3 seconds. These QQ Music addresses are unofficial, so they
may stop working without notice — the app then simply shows what LRCLIB has.

## Using it in a Tesla

1. Open the car's browser and go to the site URL. Bookmark it, or add it to the home screen if your software has that.
2. Tap **Log in with Spotify** once. The login is remembered, and tokens refresh automatically.
3. Play music on the car's Spotify app (or any device on the same account). The lyrics follow along.

Tips: use **A / A** in the toolbar for text size, and **− / +** to nudge the timing if lyrics run early or late. Everything
else is under the ⚙️ settings button. If the car browser always shows the wrong theme, set **Appearance** to Light or
Dark manually.

## Privacy: what is stored and where

The site is only static files on GitHub Pages. There is no server, database or analytics, so nothing about your
Spotify is stored "on the website".

- **Your login stays on your device.** Spotify's access and refresh tokens are kept in that browser's `localStorage`,
  for this site's origin only. Your browser talks directly to `accounts.spotify.com` and `api.spotify.com`. No cookies,
  sessionStorage or IndexedDB are used.
- **Other visitors see nothing of yours.** Anyone else who opens the URL starts logged out and has to sign in with their
  own Spotify account. In Development Mode, Spotify only lets accounts you've added under **User Management** log in.
- **The Client ID is not a secret.** It identifies the app, not you, and it can't be used to reach your account without
  your own Spotify login.
- **Your location never leaves the device.** In browsers that can't report dark mode (like Tesla's), Auto asks for
  your location once to work out sunrise and sunset. It is rounded to about 10 km, stored in `localStorage`, and used
  only for that calculation in the browser. If you decline, it isn't asked again for a month.
- **LRCLIB sees the song name.** To find lyrics, the browser sends the track title, artist, album and duration to
  lrclib.net. Nothing else is sent, and nothing identifies you. This includes the next song in your queue, even if you
  end up not playing it.
- **A third party sees some song names.** For Chinese, Japanese and Korean songs, and for any other song LRCLIB has no
  timed lyrics for, the title and artist are sent to a public relay (`music-api.gdstudio.xyz`, run by GD Studio, not by
  NetEase or this project) to fetch lyrics from NetEase Cloud Music. Nothing identifies you. Set `neteaseApi` to `''`
  in `config.js` to turn this off.
- **With the QQ Music relay set,** the title and artist of each song are also sent to your
  relay on Cloudflare and from there to QQ Music. Nothing identifies you, and the relay stores nothing.
- **The Report button sends a report to a public place.** Tapping the flag sends what the Debug section shows
  (song titles, timing numbers, recent events, browser type — nothing about the Spotify account) to a topic on
  [ntfy.sh](https://ntfy.sh), and an hourly job files it as a public issue in this repository. Nothing is sent
  unless you tap it. Set `reportTopic` to `''` in `config.js` to remove the button. (GitHub pauses scheduled jobs in a
  repository without commits for 60 days; it can be switched on again under **Actions**.)
- **Anyone using that device is logged in as you.** The login is remembered in that browser (for example the car).
  Use ⚙️ → **Log out of Spotify** to remove it, along with the saved lyrics and the log of recent songs.

## Tesla browser notes

The app is built for the car's Chromium-based browser:

- **Compatibility:** everything works on Chromium 88, the oldest version reported for Tesla MCU2 browsers. Newer
  CSS (dynamic viewport units, balanced text wrapping, etc.) has fallbacks, and no JavaScript newer than that is used.
  The first-generation MCU1 browser (pre-2018 Model S/X) can't run modern JavaScript; it gets a "browser too old"
  message instead of a blank page.
- **Login:** uses a full-page redirect to Spotify and back, with no pop-ups or embedded frames, so pop-up and
  third-party-cookie restrictions don't matter. The PKCE values that bridge the redirect live in `localStorage`
  rather than `sessionStorage`.
- **Staying logged in:** the refresh token in `localStorage` keeps you logged in across drives. Some owners report the
  car's browser losing site data after a reboot or software update. If that happens, just log in again. If the
  browser refuses storage entirely, logging in isn't possible.
- **Performance:** the background blur is pre-rendered on a 64 px canvas instead of a full-screen CSS blur, and the
  animation loop only touches the active line, to stay smooth on older car hardware.
- **Full screen:** Tesla's browser generally doesn't support the Fullscreen API, so that setting only appears where
  it works. Owners use a community workaround: open `youtube.com/redirect?q=<site URL>` and confirm. Tesla doesn't
  support it and has broken it in some updates.
- **Reporting delay:** the car's Spotify tells Spotify's servers about changes a few seconds late, and Spotify
  then counts the position from when it heard. Commands *to* the car (skip or seek from the app) arrive quickly.
  `public/js/sync.js` keeps a short buffer of Spotify's latest replies (about five seconds) and follows what they
  agree on:
  - the lyrics follow the middle of the buffer, so one badly timed reply never moves them;
  - when the two newest replies agree with each other but not with the rest (a seek, a rewind, or Spotify catching
    up), the lyrics move there — forwards or backwards — and the older replies are dropped;
  - when one song follows another, the time from the first one's end to Spotify hearing of the next is compared
    with what is usual for the player. An ordinary change is taken as reported; one that took clearly longer was
    heard about late, and the extra time is added to the lyrics for that song;
  - **timing the car's reports:** each report from the car reaches Spotify with its own delay (measured in a real
    car: from 0.2 s to about 4 s), and Spotify counts the position from when it heard. Shortly after each song
    starts the app sends a command that changes nothing ("set repeat mode" to what it already is). The car gets it
    at once and reports where it is; the time until Spotify's state is refreshed is how late that report was, and
    is added to the lyrics (`public/js/nudge.js`). Later reports then only change how much is added. It asks again
    5 s after a song's first answer, whenever something was done on the car (a seek, a resume), and otherwise about
    every 25 s while a song plays, which also brings news of a song change the car never got through to Spotify;
  - until a song's report has been timed, the usual lateness (the middle of the last 15 timed ones) is added;
  - after play, pause or a seek from the app, Spotify's replies describe the moment before until the car has reported.
    They are ignored for a few seconds; if the command is refused, the lyrics carry on as if nothing was tapped;
  - when Spotify can't reach the car, or says nothing is playing right after a request, the requests stop for a few
    minutes and the lyrics keep running on the app's own clock;
  - **Sync lyrics now** (⚙️ → under Timing offset): pauses for about two seconds, reads the exact position the car stopped
    at, and runs the lyrics from there. Tapping a lyric line also leaves the lyrics exactly on the song;
  - replies that took seconds to arrive (slow network, busy page) are left out of the buffer;
  - a tapped line is held until Spotify confirms it.

  A new song still appears only once Spotify reports it. To try it without a car, open `?demo&lag=5`. `?demo&unreachable&nudge` simulates a car Spotify hears from but can't
  send commands to (the app must notice and send nothing); add `&listed` for the case where Spotify still lists
  the car as active and refuses the request (the song must stay on screen when Spotify then says nothing is playing).
- **Dark mode:** Tesla's browser answers the dark-mode query but doesn't follow the car's day/night display, so it
  is detected by its user agent (`Tesla/…`, which newer car browsers no longer send) and Auto switches at sunrise and sunset instead.
- **Restrictions you can't control:** Parental Controls can disable the browser, and whether it can be used while
  driving depends on your software version and region.

## Local development

```bash
npm start        # serves public/ at http://127.0.0.1:5173/
npm test         # unit tests (node:test)
npm run smoke    # opens the pages in headless Chrome and checks that they start
```

Third-party browser code is vendored into `public/vendor/`, so the site needs no build step or CDN. To update it, bump
the version in `package.json`, then run `npm install --ignore-scripts && npm run vendor` and commit the result.

Open <http://127.0.0.1:5173/?demo> for the demo. It has original placeholder songs covering word-synced English,
line-synced Chinese with translations, word-synced Traditional Chinese (shown converted), plain lyrics, an
instrumental track and a song with no lyrics. To test real
Spotify login locally, register `http://127.0.0.1:5173/` as a redirect URI.

## Limitations

- LRCLIB is community-run. Popular songs are well covered, including many Chinese ones, but some songs have no lyrics,
  or only unsynced ones. Only results with the same song name and artist are accepted.
- Lyrics are matched to a version of the song with the same length (within 2 s). If LRCLIB only has a version a few
  seconds longer or shorter (usually a different intro), the app still shows it but says the timing may be off. Its
  timestamps are built into the lyrics file, so use − / + to adjust. It searches again for a better match a day later.
- Most songs, and all lyrics from NetEase or QQ Music, have line timing only, so they highlight line by line.
- After something is done on the car itself, Spotify hears of it with a delay of up to a few seconds, so the lyrics take
  a moment to follow.

## Third-party code

- [opencc-js](https://github.com/nk2028/opencc-js) 1.4.2: MIT License (code) and Apache License 2.0 (OpenCC dictionary
  data). The license texts are in `public/vendor/opencc-js/`.
- [suncalc](https://github.com/mourner/suncalc) 2.1.4: BSD 2-Clause License, in `public/vendor/suncalc/LICENSE`.

Not affiliated with Tesla, Spotify or LRCLIB.
