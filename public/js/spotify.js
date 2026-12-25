// Minimal Spotify Web API client for the player endpoints this app needs.
// All of these remain available to Development Mode apps after Spotify's Feb 2026 changes.

import { withDeadline } from './net.js';

const API = 'https://api.spotify.com/v1';

export class AuthRequiredError extends Error {
  constructor() {
    super('Spotify login required');
    this.name = 'AuthRequiredError';
  }
}

export class RateLimitError extends Error {
  constructor(retryAfterSec, why = '') {
    super(`Rate limited by Spotify; retry in ${retryAfterSec}s${why ? ` (${why})` : ''}`);
    this.name = 'RateLimitError';
    this.retryAfterSec = retryAfterSec;
  }
}

export class ApiError extends Error {
  constructor(status, message, reason) {
    super(message || `Spotify API error ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.reason = reason;
  }
}

/** Convert a currently-playing response into the shape the app uses. */
export function normalizePlayback(data, sampledAt) {
  if (!data) return { active: false, isPlaying: false, type: null, track: null, progressMs: 0, sampledAt };
  const type = data.currently_playing_type || (data.item?.type ?? null);
  const item = data.item;
  let track = null;
  if (item && item.type === 'track') {
    const images = item.album?.images || [];
    track = {
      id: item.id || item.uri || `${item.name}|${item.artists?.[0]?.name}`,
      name: item.name,
      artists: (item.artists || []).map((a) => a.name),
      album: item.album?.name || '',
      durationMs: item.duration_ms || 0,
      image: images[0]?.url || null,
      imageSmall: images[images.length - 1]?.url || images[0]?.url || null,
      imageMedium: images[1]?.url || images[0]?.url || null,
      isLocal: Boolean(item.is_local),
    };
  } else if (item && item.type === 'episode') {
    const images = item.images || item.show?.images || [];
    track = {
      id: item.id || item.uri,
      name: item.name,
      artists: [item.show?.name || 'Podcast'],
      album: item.show?.name || '',
      durationMs: item.duration_ms || 0,
      image: images[0]?.url || null,
      imageSmall: images[images.length - 1]?.url || null,
      isEpisode: true,
    };
  }
  return {
    active: true,
    isPlaying: Boolean(data.is_playing),
    type,
    track,
    progressMs: data.progress_ms ?? 0,
    sampledAt,
  };
}

/**
 * Replace our own send/receive stamps with the browser's network timing for that request,
 * when it has one. Ours are taken on the page's main thread, so when the page is busy
 * (parsing a big lyrics dictionary on a car's CPU, say) a reply that arrived on time gets
 * stamped seconds late, and the position it carries looks seconds off.
 */
function useNetworkTiming(timing) {
  try {
    const perf = globalThis.performance;
    const entries = perf?.getEntriesByName?.(timing.url, 'resource') || [];
    const e = entries[entries.length - 1];
    // Must be this request: started no earlier than we sent it, finished before we noticed.
    if (e && e.responseEnd > 0 && e.startTime >= timing.sent - 5 && e.responseEnd <= timing.received + 5) {
      timing.sent = e.fetchStart || e.startTime;
      timing.received = e.responseEnd;
    }
    // The browser keeps only ~250 entries and then stops recording new ones.
    if (perf?.getEntriesByType?.('resource').length > 150) perf.clearResourceTimings?.();
  } catch {
    /* timing API unavailable: keep our own stamps */
  }
}

export function createSpotify({ auth, fetchFn = (...a) => globalThis.fetch(...a), now = () => performance.now(), timeoutMs = 8000 }) {
  // After a 429, background requests (polls, diagnostics) wait until Spotify's Retry-After
  // has passed. A command the user just tapped (play, pause, skip, seek) is still sent:
  // refusing it here would make the buttons dead whenever polling had been turned away.
  let blockedUntil = 0;
  // Browsers usually can't read how long to wait, so the wait doubles, up to half a minute:
  // while waiting, the app can't see a song change.
  let refusals = 0;

  /** `timing`, if given, receives when the request went out and when the response arrived. */
  async function api(method, path, { query, headers, timing } = {}, retried = false) {
    if (method === 'GET' && blockedUntil && now() < blockedUntil) throw new RateLimitError(Math.ceil((blockedUntil - now()) / 1000));
    const token = await auth.getAccessToken();
    if (!token) throw new AuthRequiredError();
    const qs = query ? `?${new URLSearchParams(query)}` : '';
    if (timing) timing.sent = now();
    // One deadline covers the response and its body, so a stalled request fails (and the
    // caller can retry) instead of hanging.
    const { res, text } = await withDeadline(timeoutMs, async (signal) => {
      const res = await fetchFn(`${API}${path}${qs}`, {
        method,
        headers: { ...headers, Authorization: `Bearer ${token}` },
        signal,
      });
      if (timing) timing.received = now();
      const skipBody = res.status === 204 || res.status === 401;
      return { res, text: skipBody ? '' : await res.text() };
    });
    if (timing) timing.url = `${API}${path}${qs}`;

    if (res.status === 401 && !retried) {
      const fresh = await auth.refresh();
      if (!fresh) throw new AuthRequiredError();
      return api(method, path, { query, headers, timing }, true);
    }
    if (res.status === 401) throw new AuthRequiredError();
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('Retry-After'));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : Math.min(30, 5 * 2 ** refusals);
      if (now() >= blockedUntil) refusals++;
      blockedUntil = now() + wait * 1000;
      let why = '';
      try {
        why = String(JSON.parse(text).error.message).slice(0, 60);
      } catch {
        /* no reason given */
      }
      throw new RateLimitError(wait, why);
    }
    refusals = 0;
    if (res.status === 204) return null;

    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* some player endpoints return an empty or non-JSON body */
    }
    if (!res.ok) throw new ApiError(res.status, body?.error?.message, body?.error?.reason);
    return body;
  }

  return {
    /** `secondOpinion: false` skips the extra request made when the first reply has no song. */
    async nowPlaying({ secondOpinion = true } = {}) {
      let timing = {};
      let data = await api('GET', '/me/player/currently-playing', { query: { additional_types: 'episode' }, timing });
      // This endpoint sometimes answers with nothing while music is playing. Before taking
      // "nothing is playing" at its word, ask the fuller playback-state endpoint as well.
      let via = null;
      if (!data?.item && secondOpinion) {
        const second = {};
        const state = await api('GET', '/me/player', { query: { additional_types: 'episode' }, timing: second }).catch(() => null);
        if (state?.item) {
          data = state;
          timing = second;
          via = 'player';
        }
      }
      // When did Spotify measure progress_ms? Somewhere between sending and receiving;
      // the midpoint of the request itself is the unbiased guess (a token refresh before
      // it is not counted). Don't assume the reply was instant: on a car's mobile
      // connection replies are often slow, and treating a slow reply as fresh made every
      // report look like the lyrics were ahead, so they were pulled back and stayed late.
      useNetworkTiming(timing);
      const pb = normalizePlayback(data, (timing.sent + timing.received) / 2);
      // Half the round trip is how far off that guess can be; sync.js won't place the
      // position from a reply that took seconds.
      pb.uncertaintyMs = Math.max(0, timing.received - timing.sent) / 2;
      // When the playing device last told Spotify its state (Spotify's own clock).
      pb.stateAt = data?.timestamp ?? null;
      if (via) pb.via = via; // the first endpoint was empty: this came from the second
      return pb;
    },
    /** Repeat mode and the raw playback state, for the "nudge" experiment (nudge.js). */
    async playbackModes() {
      const sent = now();
      const data = await api('GET', '/me/player');
      if (!data) return null;
      return {
        trackId: data.item?.id ?? null,
        isPlaying: Boolean(data.is_playing),
        repeat: data.repeat_state || 'off',
        // Can Spotify send this device commands at all?
        controllable: !data.device?.is_restricted,
        stateAt: data.timestamp ?? null,
        progressMs: data.progress_ms ?? 0,
        sampledAt: (sent + now()) / 2,
      };
    },
    /**
     * Can Spotify reach a player right now? A device can be playing — and telling Spotify
     * so — while Spotify no longer counts it as active; commands to it are then refused
     * with 404, and Spotify may drop what it knew about the playback. So this is asked
     * before sending the player anything it didn't ask for.
     * Returns { ok, summary }; the summary names device types only, never device names.
     */
    async playerReachable() {
      const data = await api('GET', '/me/player/devices');
      const list = data?.devices || [];
      const active = list.find((d) => d.is_active);
      const types = list.map((d) => `${d.type || 'device'}${d.is_active ? '*' : ''}${d.is_restricted ? ' (restricted)' : ''}`).join(', ') || 'none';
      return {
        ok: Boolean(active) && !active.is_restricted,
        summary: `${list.length} listed: ${types}${active ? '' : ' - none active'}`,
      };
    },
    /** Set the repeat mode: 'off', 'context' or 'track'. */
    setRepeat: (mode) => api('PUT', '/me/player/repeat', { query: { state: mode } }),
    /** The track or episode that comes after `trackId`; null if there is none or another one is playing. */
    async upNext(trackId) {
      const data = await api('GET', '/me/player/queue');
      if (data?.currently_playing?.id !== trackId) return null;
      return normalizePlayback({ item: data.queue?.[0] }).track;
    },
    /**
     * The current track's names as Spotify shows them in `language` ('en', 'zh-TW', …).
     * Returns null if a different track is playing by now. `queued`: it may also be one
     * that is still to come.
     */
    async namesIn(trackId, language, { queued = false } = {}) {
      const data = await api('GET', queued ? '/me/player/queue' : '/me/player/currently-playing', { headers: { 'Accept-Language': language } });
      const item = queued ? [data?.currently_playing, ...(data?.queue || [])].find((i) => i?.id === trackId) : data?.item;
      if (!item || item.type !== 'track' || item.id !== trackId) return null;
      return { name: item.name, artists: (item.artists || []).map((a) => a.name), album: item.album?.name || '' };
    },
    /** The Spotify account this app is signed in to (its display name). */
    async profile() {
      const me = await api('GET', '/me');
      return me?.display_name || me?.id || null;
    },

    /**
     * What Spotify itself reports for this account — for the "Check Spotify connection"
     * button. In a Tesla, the car's Spotify may be signed in to a different account
     * (e.g. Tesla's built-in one), in which case the car won't be listed here.
     */
    async connectionInfo() {
      const settle = (p) => p.then((value) => ({ value }), (error) => ({ error }));
      const [me, player, devices] = await Promise.all([
        settle(api('GET', '/me')),
        settle(api('GET', '/me/player', { query: { additional_types: 'episode' } })),
        settle(api('GET', '/me/player/devices')),
      ]);
      const error = [me, player, devices].find((r) => r.error)?.error || null;
      if (error instanceof AuthRequiredError) throw error;
      const item = player.value?.item;
      return {
        account: me.value?.display_name || me.value?.id || null,
        nowPlaying: item ? `${item.name} – ${(item.artists || [item.show]).map((a) => a?.name).filter(Boolean).join(', ')}` : null,
        isPlaying: Boolean(player.value?.is_playing),
        playingOn: player.value?.device?.name || null,
        devices: (devices.value?.devices || []).map((d) => ({
          name: d.name,
          type: d.type,
          active: Boolean(d.is_active),
          restricted: Boolean(d.is_restricted),
          privateSession: Boolean(d.is_private_session),
        })),
        error,
      };
    },
    play: () => api('PUT', '/me/player/play'),
    pause: () => api('PUT', '/me/player/pause'),
    next: () => api('POST', '/me/player/next'),
    previous: () => api('POST', '/me/player/previous'),
    seek: (ms) => api('PUT', '/me/player/seek', { query: { position_ms: String(Math.max(0, Math.round(ms))) } }),
  };
}
