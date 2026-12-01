import { secureResponse } from './security.mjs';
import { googleAnalyticsId, usageEvent, webAnalyticsEnabled, withWebAnalytics } from './analytics.mjs';
import { cloudSaveRequest, isCloudSavePath } from './cloudsave.mjs';
import { boardRequest, isBoardPath } from './boards.mjs';
import { ghostRequest, isGhostPath } from './ghosts.mjs';
import { GAME_SERVER_STATUS_PATH, checkGameServer, gameServerStatus } from './gameserver.mjs';
import { STATS_PATH, refreshStats, statsRequest } from './stats.mjs';
import { refreshWeekly } from './weekly.mjs';
const BLOB = /^\/content\/[a-f0-9]{64}\.bin$/;
const IMAGE = /^\/devlog-images\/[a-z0-9-]+\.png$/;
const APP_ICON = /^\/app-icons\/[a-f0-9]{64}\.png$/;
const MANIFEST = /^\/content\/manifests\/([a-f0-9]{40})\.json$/;
const STREAM = /^\/content\/[a-f0-9]{64}\.m4a$/;
// Multiplayer is the game server's (research/GAME_SERVER.md). Its public Free
// Ride counts keep their old site URLs as redirects there.
const FREERIDE_COUNTS = new Set(['/multiplayer/freeride/riders', '/multiplayer/freeride/days']);

// Soundtrack streams play through a media element, which reads byte ranges
// (iOS Safari requires them). One range per request; anything else gets the
// whole immutable object.
async function stream(request, env, key) {
  const object = await env.CONTENT.head(key);
  if (!object) return new Response('Not found', { status: 404 });
  const headers = new Headers({
    'Content-Type': 'audio/mp4', 'Accept-Ranges': 'bytes', ETag: object.httpEtag,
    'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff',
  });
  if (request.headers.get('If-None-Match') === object.httpEtag) return new Response(null, { status: 304, headers });
  const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') ?? '');
  let start = 0, end = object.size - 1, partial = false;
  if (match && (match[1] || match[2])) {
    partial = true;
    if (!match[1]) start = Math.max(0, object.size - Number(match[2]));
    else { start = Number(match[1]); if (match[2]) end = Math.min(end, Number(match[2])); }
    if (start > end || start >= object.size) {
      headers.set('Content-Range', `bytes */${object.size}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set('Content-Range', `bytes ${start}-${end}/${object.size}`);
  }
  headers.set('Content-Length', String(end - start + 1));
  if (request.method === 'HEAD') return new Response(null, { status: partial ? 206 : 200, headers });
  const body = await env.CONTENT.get(key, partial ? { range: { offset: start, length: end - start + 1 } } : undefined);
  if (!body) return new Response('Not found', { status: 404 });
  return new Response(body.body, { status: partial ? 206 : 200, headers });
}

function canonical(value) {
  if (Array.isArray(value)) return JSON.stringify(value.map(item => JSON.parse(canonical(item))));
  if (value && typeof value === 'object') return JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key => [key, JSON.parse(canonical(value[key]))])));
  return JSON.stringify(value);
}

async function gallery(request, env) {
  const response = await env.ASSETS.fetch(new Request(request, { method: 'GET' }));
  if (!response.ok) return response;
  const log = await response.json();
  const overlay = await env.CONTENT.get(env.RELEASE_COMMIT ? `releases/${env.RELEASE_COMMIT}/gallery.json` : 'devlog-gallery.json');
  if (overlay) {
    const approved = new Map((await overlay.json()).entries.map(entry => [entry.id, entry]));
    for (const entry of log.entries) {
      const local = approved.get(entry.id);
      if (!local) continue;
      const { image, caption, images, ...authored } = local;
      if (canonical(authored) !== canonical(entry)) continue;
      if (IMAGE.test(image)) {
        entry.image = image;
        if (caption) entry.caption = caption;
      }
      const shots = (Array.isArray(images) ? images : [])
        .map(item => typeof item === 'string' ? { path: item } : item)
        .filter(item => IMAGE.test(item?.path))
        .map(item => typeof item.caption === 'string' ? { path: item.path, caption: item.caption } : { path: item.path });
      if (shots.length) entry.images = shots;
    }
  }
  return new Response(request.method === 'HEAD' ? null : JSON.stringify(log), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' },
  });
}

async function route(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (env.CANONICAL_ORIGIN && url.hostname === `www.${new URL(env.CANONICAL_ORIGIN).hostname}`) {
      const target = new URL(env.CANONICAL_ORIGIN);
      target.pathname = path;
      target.search = url.search;
      return Response.redirect(target.href, 308);
    }
    const allowed = (env.GAME_ORIGINS ?? env.GAME_ORIGIN ?? url.origin).split(',').map(value => value.trim()).filter(Boolean);
    if (path === '/api/events') return usageEvent(request, env, allowed);
    if (isCloudSavePath(path)) return cloudSaveRequest(request, env, allowed);
    if (isBoardPath(path)) return boardRequest(request, env, allowed);
    if (isGhostPath(path)) return ghostRequest(request, env, allowed);
    if (path === GAME_SERVER_STATUS_PATH) return gameServerStatus(request, env);
    if (path === STATS_PATH) return statsRequest(request, env);
    if (FREERIDE_COUNTS.has(path) && env.GAME_SERVER_URL && (request.method === 'GET' || request.method === 'HEAD')) {
      return Response.redirect(new URL(path, env.GAME_SERVER_URL).href, 302);
    }
    if (path.startsWith('/multiplayer/')) return new Response('Not found', { status: 404 });
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    if (path === '/') {
      const index = new URL(request.url);
      index.pathname = '/index.html';
      return env.ASSETS.fetch(new Request(index, request));
    }
    if (path === '/devlog.json') return gallery(request, env);
    const iconAliasKey = ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png'].includes(path) ? env.APPLE_TOUCH_ICON_KEY : path === '/app-icon-512.png' ? env.APP_ICON_512_KEY : null;
    if (/^fury-remastered-home-(180|512)-v1\.png$/.test(iconAliasKey ?? '')) {
      const iconUrl = new URL(request.url); iconUrl.pathname = '/' + iconAliasKey;
      return env.ASSETS.fetch(new Request(iconUrl, request));
    }
    const appleIcon = /^app-icons\/[a-f0-9]{64}\.png$/.test(iconAliasKey ?? '');
    if (STREAM.test(path)) return stream(request, env, path.slice(1));
    if (path === '/content/manifest.json' || MANIFEST.test(path) || BLOB.test(path) || IMAGE.test(path) || APP_ICON.test(path) || appleIcon) {
      const pinned = path.match(MANIFEST);
      const key = appleIcon ? iconAliasKey : pinned ? `releases/${pinned[1]}/manifest.json` : path === '/content/manifest.json' && env.RELEASE_COMMIT ? `releases/${env.RELEASE_COMMIT}/manifest.json` : path.slice(1);
      const object = request.method === 'HEAD' ? await env.CONTENT.head(key) : await env.CONTENT.get(key);
      if (!object) return new Response('Not found', { status: 404 });
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set('Content-Type', IMAGE.test(path) || APP_ICON.test(path) || appleIcon ? 'image/png' : path.endsWith('.json') ? 'application/json' : 'application/octet-stream');
      headers.set('ETag', object.httpEtag);
      headers.set('Content-Length', String(object.size));
      headers.set('Cache-Control', BLOB.test(path) || APP_ICON.test(path) ? 'public, max-age=31536000, immutable' : IMAGE.test(path) ? 'public, max-age=3600' : 'no-cache');
      headers.set('X-Content-Type-Options', 'nosniff');
      if (request.headers.get('If-None-Match') === object.httpEtag) return new Response(null, { status: 304, headers });
      return new Response(request.method === 'HEAD' ? null : object.body, { headers });
    }
    if (path.startsWith('/content/') || path.startsWith('/devlog-images/') || path.startsWith('/app-icons/')) return new Response('Not found', { status: 404 });
    const response = await env.ASSETS.fetch(request);
    // Pages reference app files as name?v=<deployed commit>. Those bytes never
    // change, so repeat visits skip revalidating every module; any other
    // version keeps the default revalidation.
    if (response.ok && env.BUILD_COMMIT && url.search === `?v=${env.BUILD_COMMIT}`) {
      const immutable = new Response(response.body, response);
      immutable.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      return immutable;
    }
    return response;
}

export default {
  async fetch(request, env) { return secureResponse(await withWebAnalytics(await route(request, env), request, env), request, { webAnalytics: webAnalyticsEnabled(env), googleAnalytics: Boolean(googleAnalyticsId(env)) }); },
  // The five-minute cron (wrangler.jsonc triggers): game server health, the public stats rollup, then the
  // weekly challenge's percentiles.
  scheduled(controller, env, ctx) {
    ctx.waitUntil(checkGameServer(env).catch(failure => console.error('game server check failed', failure))
      .then(() => refreshStats(env)).catch(failure => console.error('stats refresh failed', failure))
      .then(() => refreshWeekly(env)).catch(failure => console.error('weekly refresh failed', failure)));
  },
};
