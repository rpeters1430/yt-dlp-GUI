# Trailers (Radarr & Sonarr) and Podcasts

## Trailers for Radarr movies and Sonarr series

The app reads your Radarr and Sonarr libraries over their v3 API, finds a trailer for each
title on YouTube and downloads it through the normal queue, so it shows up in History with
its log like any other download.

### Where trailers are saved

| Library | File | Picked up by |
|---|---|---|
| Radarr movie | `<movie folder>/<movie file name>-trailer.mp4` | Jellyfin and Plex local trailers |
| Sonarr series | `<show folder>/Trailers/<show folder name>-trailer.mp4` | Jellyfin and Plex show extras |

No `.nfo` or poster is written next to a trailer (it would replace the movie's own). After a
trailer finishes, Jellyfin's usual post-download library scan picks it up. Plex is told to
refresh every video library when its settings limit refreshes to particular libraries, since
the movie/TV library may not be one of them. In Plex, local extras must be allowed for the
library; they are by default.

Radarr's own *Import Extra Files* setting doesn't matter here: Radarr leaves files it didn't
import alone.

### Finding the trailer

- Radarr knows each movie's YouTube trailer ID; that video is used directly.
- Series, and movies without one, are searched (`<title> <year> official trailer`). Results
  must say "trailer" or "teaser" and run 20 seconds to 10 minutes; official ones that name the
  title win, and reactions, reviews, breakdowns and fan-made trailers are skipped.
- If no match is found, or the wrong one was picked, use the link button on a row to paste a
  specific YouTube URL. **Re-grab** replaces a trailer this app saved under the same name.

### Setup

1. **Settings → Trailers**, pick Radarr or Sonarr, enter its URL (e.g. `http://192.168.1.10:7878`)
   and API key (Radarr/Sonarr → *Settings → General*), **Test connection**, then **Save**.
2. **Path mappings**: Radarr/Sonarr report folders as they see them inside their own
   containers. If this app mounts the same media at a different path, add one line per root:

   ```
   /movies => /media/movies
   /tv => /media/tv
   ```

   The longest matching prefix wins. With no mapping, paths are used as reported. This app
   needs **write access** to the movie and show folders.
3. The library list shows each title's state: *Has trailer*, *Missing*, *Queued/Downloading*,
   *Failed* (with the reason) or *Folder not found* (missing path mapping, or a movie that
   isn't downloaded yet; Radarr creates the folder on import).
4. **Grab all missing** queues trailers for every title that has a file and no trailer, up to
   100 per click. The optional **nightly run** (04:17 server time) does the same for both apps,
   limited to *Per nightly run* titles each, so a large library is worked through over several
   nights without flooding YouTube. Nightly trailers queue behind your manual downloads.

### API

All under `/api/trailers`, signed-in session required:

| Method | Path | Body / query |
|---|---|---|
| GET | `/settings` | API keys are never returned, only `apiKeyConfigured` |
| PUT | `/settings` | `{ radarr: { url, apiKey }, sonarr: {…}, pathMappings, quality, autoEnabled, autoLimit }` |
| POST | `/test` | `{ source, url?, apiKey? }` (unsaved values allowed) |
| GET | `/items?source=radarr` | library with trailer status |
| POST | `/grab` | `{ source, ids: [..], force?, videoUrl? }` |
| POST | `/grab-missing` | `{ source, limit? }` |

## Podcasts

A Watch with the **Podcast** media type (Add Watch → *Save as: Podcast*, or the Watch editor's
*Quality & Format* tab) downloads each new upload as audio:

```
<PODCAST_DIR or downloads/Podcasts>/<Show>/2026-12-05 - Episode title [videoid].mp3
<PODCAST_DIR or downloads/Podcasts>/<Show>/cover.jpg
```

- `<Show>` is the Watch's name (else the channel name) and stays fixed, so a channel rename
  never splits the show.
- Tags: title, date and description from the video; **album, artist and album artist = the
  show**; **genre = Podcast**; the video thumbnail is embedded as cover art.
- MP3 is the default (it plays everywhere); M4A and Opus are available. SponsorBlock works as
  for any Watch.
- The podcast folder can be changed per Watch (relative to the downloads folder, or absolute),
  or for all of them with the `PODCAST_DIR` environment variable.

### Jellyfin and Plex

Neither has a podcast library type, so add the podcast folder to a **Music** library (or make
a separate "Podcasts" music library). Each show appears as an album by the artist of the same
name, with the channel picture as artwork. Library scans after downloads, and per-Watch
playlist sync (Settings → Media servers), work for podcast Watches as they do for music.

### RSS feeds for podcast apps

**Settings → Podcasts** lists every podcast Watch with a **Copy feed link** button. Add that
URL in any podcast app (AntennaPod, Pocket Casts, Overcast, Apple Podcasts: *Add podcast by
URL*). The feed has the newest 300 episodes still on disk, with durations, dates and artwork;
episodes stream with seeking (HTTP range requests).

- Podcast apps can't sign in, so feed and episode URLs carry a token instead. Each show has its
  own token, derived from a server secret: anyone with a show's link can listen to that show
  without signing in, but changing the Watch ID in the link doesn't open any other show or file.
  **Reset feed links** changes the secret and invalidates every link handed out. Wrong tokens are
  rate-limited.
- Feeds are marked `itunes:block` so directories don't list them.
- Set **Public address** when podcast apps reach the app at a different address than your
  browser does (e.g. `https://yt.example.com` behind a reverse proxy). Blank uses the address
  the feed was requested from; with a proxy, set `TRUST_PROXY=1` so `https` is detected.
