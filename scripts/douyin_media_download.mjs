/** Download one observed target's merged MP4 without exporting signed URLs/cookies.
 * Use from an open Chromium page: await downloadCurrentVideo({page, id, outputDir}).
 * No navigation. HTTPS currentSrc must match target metadata; a same-origin
 * MSE/blob player may use its target's observed, dimension-matched MP4 metadata.
 * The browser holds at most one outgoing 1 MiB chunk, never the complete video.
 */
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { promisify } from 'node:util';

export const LIMITS = Object.freeze({bytes:256 * 1024 * 1024, chunk:1024 * 1024, networkChunk:8 * 1024 * 1024, reserve:10 * 1024 ** 3, duration:4 * 60 * 60, totalMs:30 * 60 * 1000, idleMs:45000});
const QUALITY_WAIT_MS = 8000;
const CODES = new Set(['invalid_arguments', 'output_exists', 'output_symlink', 'output_parent_missing', 'source_mismatch', 'metadata_not_ready', 'current_quality_below_720', 'current_spec_not_matched', 'unsupported_current_media_origin', 'transfer_limit_256_MiB', 'duration_limit', 'duration_mismatch', 'dimensions_mismatch', 'invalid_media_spec', 'media_probe_failed', 'insufficient_disk_space', 'fetch_http_error', 'fetch_content_type', 'fetch_redirect', 'size_mismatch', 'chunk_mismatch', 'network_chunk_limit', 'fetch_failed', 'fetch_timeout', 'fetch_incomplete', 'bridge_error', 'local_io_error']);
const runCommand = promisify(execFile);
function fail(code) { const e = new Error(code); e.code = code; throw e; }
export function safeCode(e, fallback = 'bridge_error') {
  if (CODES.has(e?.code)) return e.code;
  if (CODES.has(e?.message)) return e.message;
  // Browser bridges wrap Error.message. Extract only an exact allowlisted Error:
  // token, never echo or persist their raw text, stacks, URLs or headers.
  if (typeof e?.message === 'string') {
    for (const m of e.message.matchAll(/(?:^|\s|:)Error:\s*([A-Za-z0-9_]+)(?=\s|$|["'])/g)) if (CODES.has(m[1])) return m[1];
  }
  return CODES.has(fallback) ? fallback : 'bridge_error';
}

// Self-contained because page.evaluate serializes this function into the browser.
export function inspectCurrentPlayer({id, key, limits, allowLow = true}) {
  const error = code => { throw new Error(code); };
  if (location.href !== `https://www.douyin.com/video/${id}`) error('source_mismatch');
  const players = [...document.querySelectorAll('video')].filter(v => v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 0 && v.currentSrc);
  let player, item;
  for (const v of players) {
    let el = v, fiber;
    for (let n = 0; el && n < 25; n++, el = el.parentElement) {
      const k = Object.keys(el).find(k => k.startsWith('__reactFiber'));
      if (k) { fiber = el[k]; break; }
    }
    for (let n = 0; fiber && n < 40; n++, fiber = fiber.return) {
      const a = fiber.memoizedProps?.awemeInfo;
      if (String(a?.awemeId) === id && a.video) { player = v; item = a; break; }
    }
    if (item) break;
  }
  if (!item) error('metadata_not_ready');
  if (player.duration > limits.duration) error('duration_limit');
  const width = player.videoWidth, height = player.videoHeight;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 8192 || height > 8192) error('dimensions_mismatch');
  const lowResolution = Math.min(width, height) < 720;
  let live;
  try { live = new URL(player.currentSrc); } catch { error('unsupported_current_media_origin'); }
  const allowed = u => u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.hash && (u.hostname.endsWith('.douyinvod.com') || ['v5-dy-ov-experiment.zjcdn.com', 'v3-dy-o.zjcdn.com'].includes(u.hostname));
  const blob = live.protocol === 'blob:' && live.origin === 'https://www.douyin.com';
  const plainHttps = live.protocol === 'https:' && !live.username && !live.password && !live.port && !live.hash;
  if (!blob && !plainHttps) error('unsupported_current_media_origin');
  const rates = Array.isArray(item.video.bitRateList) ? item.video.bitRateList : [];
  const merged = b => b?.format === 'mp4' && b.videoFormat === 'mp4' && !b.audioFileId;
  const validDimensions = b => Number.isInteger(b.height) && Number.isInteger(b.width) && Math.min(b.height, b.width) > 0 && b.height <= 8192 && b.width <= 8192;
  if (lowResolution) {
    const specs = rates.filter(merged);
    if (!allowLow || specs.some(b => Math.min(b.height, b.width) >= 720)) error('current_quality_below_720');
    if (!specs.length || specs.some(b => !validDimensions(b))) error('invalid_media_spec');
  }
  const validSpec = b => merged(b) && validDimensions(b) && (lowResolution || Math.min(b.height, b.width) >= 720) && Number.isSafeInteger(b.dataSize) && b.dataSize > 0;
  const matched = !blob && allowed(live) ? rates.filter(b => (Array.isArray(b.playAddr) ? b.playAddr : []).some(a => {
    try { const u = new URL(a.src); return allowed(u) && u.host === live.host && u.pathname === live.pathname; } catch { return false; }
  })) : [];
  if (!blob && !matched.length) error(allowed(live) ? 'current_spec_not_matched' : 'unsupported_current_media_origin');
  let candidates;
  if (blob) {
    // Match the decoded same-origin blob player against this work’s file metadata.
    candidates = rates.filter(validSpec).filter(b => b.width === width && b.height === height).flatMap(spec => (Array.isArray(spec.playAddr) ? spec.playAddr : []).flatMap(a => {
      try { const u = new URL(a.src); return allowed(u) ? [{spec, url:a.src, host:u.hostname}] : []; } catch { return []; }
    })).sort((a, b) => a.spec.dataSize - b.spec.dataSize);
    if (!candidates.length) error('current_spec_not_matched');
  } else {
    const specs = matched.filter(validSpec);
    if (!specs.length) error('invalid_media_spec');
    const spec = specs[0];
    if (specs.some(b => b.dataSize !== spec.dataSize || b.height !== spec.height || b.width !== spec.width)) error('invalid_media_spec');
    candidates = [{spec, url:player.currentSrc, host:live.hostname}];
  }
  const {spec, url, host} = candidates[0];
  if (spec.width !== width || spec.height !== height) error('dimensions_mismatch');
  if (spec.dataSize > limits.bytes) error('transfer_limit_256_MiB');
  // Douyin awemeInfo.video.duration is milliseconds. Never guess units. MSE needs
  // this independent duration check because currentSrc does not identify a file.
  const metadataMs = item.video.duration;
  const duration = typeof metadataMs === 'number' && Number.isFinite(metadataMs) && metadataMs > 0 ? metadataMs / 1000 : null;
  if ((blob || lowResolution) && duration === null) error('invalid_media_spec');
  if (duration !== null && Math.abs(duration - player.duration) > Math.max(2, player.duration * 0.01)) error('duration_mismatch');
  if (Object.prototype.hasOwnProperty.call(window, key)) error('bridge_error');
  window[key] = {id, url, source:player.currentSrc, bytes:spec.dataSize, player, item, width, height, duration:player.duration, limits, state:'ready'};
  const safeText = value => {
    if (typeof value !== 'string') return null;
    const urls = [];
    const text = value.replace(/https?:\/\/[^\s<>"'`]+/gi, raw => {
      let cleaned = '[URL]';
      try {
        const u = new URL(raw);
        // Media addresses are never human evidence. Public repositories/docs are.
        if (u.hostname.endsWith('.douyinvod.com') || u.hostname.endsWith('.zjcdn.com')) cleaned = '[MEDIA_URL]';
        else {
          let changed = false;
          if (u.username || u.password) { u.username = ''; u.password = ''; changed = true; }
          for (const key of [...u.searchParams.keys()]) {
            if (/(?:token|signature|secret|password|credential|authorization|cookie|session|(?:^|[_-])auth(?:$|[_-])|(?:^|[_-])key(?:$|[_-])|^sig$|^jwt$)/i.test(key)) { u.searchParams.set(key, '[REDACTED]'); changed = true; }
          }
          if (/(?:token|signature|password|secret|authorization|cookie|api[_-]?key)\s*=/i.test(u.hash)) { u.hash = ''; changed = true; }
          cleaned = changed ? u.href : raw;
        }
      } catch { /* No malformed URL is exported. */ }
      urls.push(cleaned);
      return `\u0000URL${urls.length-1}\u0000`;
    }).replace(/\b(?:authorization|cookie|signature|token|access_token|refresh_token|api_key)\s*[:=]\s*[^\s,;]+/gi, '[REDACTED]');
    return text.replace(/\u0000URL(\d+)\u0000/g, (_, n) => urls[Number(n)] || '[URL]');
  };
  const published = Number(item.createTime);
  const publishedDate = Number.isFinite(published) && published > 0 ? new Date(published * 1000) : null;
  const quality = lowResolution ? {quality:{status:'verified_low_resolution', reason:'all_declared_merged_specs_below_720', width, height}} : {};
  return {url:`https://www.douyin.com/video/${id}`, video_id:id, title:safeText(document.title), post_caption:safeText(item.desc) || '', author:safeText(item.authorInfo?.nickname || item.authorInfo?.nickName), published_at:publishedDate && Number.isFinite(publishedDate.getTime()) ? publishedDate.toISOString() : null, video:[{duration:player.duration, width:spec.width, height:spec.height}], ...quality, expected_bytes:spec.dataSize, media_host:host, format:'mp4', source_mode:blob ? 'same_origin_blob' : 'https_current_src', selection_reason:blob ? 'MSE/blob has no file URL' : 'observed currentSrc matches metadata', selection:blob ? 'smallest observed target awemeInfo merged MP4 matching decoded player dimensions' : 'current player matched by host and path to target awemeInfo', validation:{canonical_id:true, aweme_id:true, dimensions:'exact decoded player match', metadata_duration_seconds:duration, duration:duration === null ? 'bounded player duration; metadata unavailable' : 'metadata milliseconds matches player within max(2 seconds, 1%)'}, transfer:{chunk_bytes:limits.chunk, max_bytes:limits.bytes, max_duration_seconds:limits.duration, timeout_seconds:limits.totalMs / 1000}, backend:'chromium_page_fetch'};
}

export function startCurrentFetch({id, key}) {
  const r = window[key];
  if (!r || r.id !== id || r.state !== 'ready') throw new Error('fetch_incomplete');
  const check = () => {
    if (location.href !== `https://www.douyin.com/video/${id}` || r.player.currentSrc !== r.source || String(r.item.awemeId) !== id || r.player.videoWidth !== r.width || r.player.videoHeight !== r.height || !Number.isFinite(r.player.duration) || Math.abs(r.player.duration - r.duration) > 2) throw new Error('source_mismatch');
    if (r.controller?.signal.aborted) throw new Error('fetch_timeout');
  };
  check();
  r.state = 'running';
  r.controller = new AbortController();
  r.timer = setTimeout(() => { r.controller.abort(); r.error = 'fetch_timeout'; r.state = 'failed'; r.resume?.(); }, r.limits.totalMs);
  // Timeout both headers and reads, including a body that stalls before EOF.
  const within = async promise => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => { r.controller.abort(); reject(new Error('fetch_timeout')); }, r.limits.idleMs); })]); }
    finally { clearTimeout(timer); }
  };
  (async () => {
    const response = await within(fetch(r.url, {method:'GET', credentials:'omit', redirect:'error', signal:r.controller.signal}));
    if (response.redirected || response.type === 'opaqueredirect') throw new Error('fetch_redirect');
    if (!response.ok) throw new Error('fetch_http_error');
    if (!/^video\/mp4(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('fetch_content_type');
    const declared = response.headers.get('content-length');
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) !== r.bytes)) throw new Error('size_mismatch');
    if (!response.body?.getReader) throw new Error('fetch_incomplete');
    r.reader = response.body.getReader();
    let count = 0, sent = 0, sequence = 0, filled = 0;
    const chunk = new Uint8Array(r.limits.chunk);
    const emit = async () => {
      check();
      let binary = '';
      for (let i = 0; i < filled; i += 32768) binary += String.fromCharCode(...chunk.subarray(i, Math.min(i + 32768, filled)));
      r.chunk = {sequence:sequence++, offset:sent, bytes:filled, base64:btoa(binary)};
      sent += filled;
      filled = 0;
      await new Promise(resolve => { r.resume = resolve; r.state = 'chunk_ready'; });
      delete r.resume;
      check();
    };
    for (;;) {
      check();
      const {done, value} = await within(r.reader.read());
      check();
      if (done) break;
      if (!(value instanceof Uint8Array) || !value.byteLength) throw new Error('fetch_incomplete');
      if (value.byteLength > r.limits.networkChunk) throw new Error('network_chunk_limit');
      count += value.byteLength;
      if (count > r.bytes || count > r.limits.bytes) throw new Error('size_mismatch');
      for (let offset = 0; offset < value.byteLength;) {
        const n = Math.min(chunk.length - filled, value.byteLength - offset);
        chunk.set(value.subarray(offset, offset + n), filled);
        filled += n; offset += n;
        if (filled === chunk.length) await emit();
      }
    }
    if (count !== r.bytes) throw new Error('size_mismatch');
    if (filled) await emit();
    check();
    r.state = 'done';
  })().catch(e => {
    const known = ['fetch_http_error', 'fetch_content_type', 'fetch_redirect', 'size_mismatch', 'source_mismatch', 'fetch_incomplete', 'fetch_timeout', 'network_chunk_limit'];
    r.error = r.controller.signal.aborted ? 'fetch_timeout' : known.includes(e.message) ? e.message : 'fetch_failed';
    r.state = 'failed';
    delete r.chunk;
    r.controller.abort();
    r.reader?.cancel().catch(() => {});
  }).finally(() => { clearTimeout(r.timer); delete r.url; delete r.source; delete r.player; delete r.item; });
  return {started:true};
}

export function takeCurrentChunk({id, key}) {
  const r = window[key];
  if (!r || r.id !== id) return {error:'fetch_incomplete'};
  if (location.href !== `https://www.douyin.com/video/${id}`) return {error:'source_mismatch'};
  if (r.state === 'failed') return {error:r.error};
  if (r.state === 'done') return {done:true, bytes:r.bytes};
  if (r.state !== 'chunk_ready' || !r.chunk) return {error:'fetch_incomplete'};
  const chunk = r.chunk;
  delete r.chunk;
  r.state = 'running';
  r.resume?.();
  return chunk;
}
export function cleanupCurrentFetch(key) {
  const r = window[key];
  if (!r) return;
  r.controller?.abort();
  clearTimeout(r.timer);
  r.reader?.cancel().catch(() => {});
  r.resume?.();
  delete window[key];
}

export function decodeChunk(chunk, offset, sequence, expectedBytes) {
  if (!chunk || !Number.isSafeInteger(chunk.bytes) || chunk.bytes <= 0 || chunk.bytes > LIMITS.chunk || chunk.offset !== offset || chunk.sequence !== sequence || chunk.bytes > expectedBytes - offset || typeof chunk.base64 !== 'string' || chunk.base64.length !== 4 * Math.ceil(chunk.bytes / 3)) fail('chunk_mismatch');
  const bytes = Buffer.from(chunk.base64, 'base64');
  if (bytes.length !== chunk.bytes || bytes.toString('base64') !== chunk.base64) fail('chunk_mismatch');
  return bytes;
}
export async function assertDiskSpace(dir, remaining, statfs = fs.statfs) {
  const stat = await statfs(dir, {bigint:true});
  if (stat.bavail * stat.bsize < BigInt(LIMITS.reserve) + BigInt(remaining)) fail('insufficient_disk_space');
}
async function freshDirectory(dir) {
  const absolute = path.resolve(dir);
  for (let p = absolute;; p = path.dirname(p)) {
    let stat;
    try { stat = await fs.lstat(p); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (stat?.isSymbolicLink()) fail('output_symlink');
    if (p === absolute && stat) fail('output_exists');
    if (p === path.dirname(p)) break;
  }
  try { await fs.mkdir(absolute, {mode:0o700}); }
  catch (e) { if (e.code === 'EEXIST') fail('output_exists'); if (e.code === 'ENOENT') fail('output_parent_missing'); throw e; }
  return absolute;
}

export async function downloadCurrentVideo({page, id, outputDir} = {}) {
  let dir, evidence, file, partialCreated = false, videoCreated = false, stage = 'local_io_error';
  const key = `__douyinMediaDownload_${randomUUID().replaceAll('-', '')}`;
  const events = [];
  const event = (name, extra = {}) => events.push({event:name, epoch:Date.now()/1000, ...extra});
  const write = (name, data) => fs.writeFile(path.join(dir, name), JSON.stringify(data, null, 2), {flag:'wx', mode:0o600});
  try {
    if (typeof id !== 'string' || !/^\d{10,25}$/.test(id) || typeof outputDir !== 'string' || !outputDir || typeof page?.url !== 'function' || typeof page?.evaluate !== 'function' || typeof page?.waitForFunction !== 'function') fail('invalid_arguments');
    dir = await freshDirectory(outputDir);
    stage = 'bridge_error';
    event('source_check_started');
    const target = `https://www.douyin.com/video/${id}`;
    let qualityDeadline;
    for (;;) {
      if (await page.url() !== target) fail('source_mismatch');
      try {
        evidence = await page.evaluate(inspectCurrentPlayer, {id, key, limits:LIMITS, allowLow:qualityDeadline === undefined});
        break;
      } catch (e) {
        const code = safeCode(e);
        if (code === 'current_quality_below_720') qualityDeadline ??= performance.now() + QUALITY_WAIT_MS;
        else if (qualityDeadline === undefined || code !== 'metadata_not_ready') throw e;
        const remaining = qualityDeadline - performance.now();
        if (remaining <= 0) throw e;
        await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
      }
    }
    if (evidence?.video_id !== id || !Number.isSafeInteger(evidence.expected_bytes) || evidence.expected_bytes < 1 || evidence.expected_bytes > LIMITS.bytes) fail('invalid_media_spec');
    stage = 'local_io_error';
    await write('page-evidence.json', evidence);
    await assertDiskSpace(dir, evidence.expected_bytes);
    file = await fs.open(path.join(dir, 'video.mp4.partial'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    partialCreated = true;
    stage = 'bridge_error';
    event('download_started', {expected_bytes:evidence.expected_bytes, chunk_bytes:LIMITS.chunk});
    const started = Date.now();
    await page.evaluate(startCurrentFetch, {id, key});
    const hash = createHash('sha256');
    let offset = 0, sequence = 0;
    for (;;) {
      if (Date.now() - started > LIMITS.totalMs) fail('fetch_timeout');
      stage = 'bridge_error';
      await page.waitForFunction(key => ['chunk_ready', 'done', 'failed'].includes(window[key]?.state), key, {timeout:LIMITS.idleMs + 10000});
      const downloaded = await page.evaluate(takeCurrentChunk, {id, key});
      if (downloaded?.error) fail(CODES.has(downloaded.error) ? downloaded.error : 'fetch_failed');
      if (downloaded?.done) {
        if (downloaded.bytes !== evidence.expected_bytes || offset !== evidence.expected_bytes) fail('size_mismatch');
        break;
      }
      const bytes = decodeChunk(downloaded, offset, sequence, evidence.expected_bytes);
      stage = 'local_io_error';
      await assertDiskSpace(dir, evidence.expected_bytes - offset);
      for (let written = 0; written < bytes.length;) {
        const result = await file.write(bytes, written, bytes.length - written, null);
        if (!result.bytesWritten) fail('local_io_error');
        written += result.bytesWritten;
      }
      hash.update(bytes); offset += bytes.length; sequence++;
    }
    stage = 'local_io_error';
    await file.sync(); await file.close(); file = null;
    let probe;
    try {
      const {stdout} = await runCommand('ffprobe', [
        '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'format=duration:stream=width,height',
        '-of', 'json', path.join(dir, 'video.mp4.partial'),
      ], {timeout:30000});
      probe = JSON.parse(stdout);
    } catch {
      fail('media_probe_failed');
    }
    const expected = evidence.video[0], actual = probe.streams?.[0];
    if (actual?.width !== expected.width || actual.height !== expected.height) fail('dimensions_mismatch');
    const duration = Number(probe.format?.duration);
    if (!Number.isFinite(duration) || duration <= 0 || Math.abs(duration - expected.duration) > Math.max(2, expected.duration * 0.01)) fail('duration_mismatch');
    if (duration > LIMITS.duration) fail('duration_limit');
    // link() publishes exclusively; unlike rename(), it cannot overwrite a file.
    await fs.link(path.join(dir, 'video.mp4.partial'), path.join(dir, 'video.mp4'));
    videoCreated = true;
    await fs.unlink(path.join(dir, 'video.mp4.partial')); partialCreated = false;
    const result = {status:'downloaded', semantic_status:'needs_review', video_id:id, video:path.join(dir, 'video.mp4'), duration:evidence.video[0].duration, bytes:offset, sha256:hash.digest('hex'), chunks:sequence, backend:'chromium_page_fetch'};
    event('media_saved', {bytes:offset, chunks:sequence});
    await write('events.json', events);
    await write('result.json.partial', result);
    await fs.rename(path.join(dir, 'result.json.partial'), path.join(dir, 'result.json'));
    return result;
  } catch (e) {
    const code = safeCode(e, stage);
    const failure = {status:'failed', semantic_status:'needs_review', video_id:typeof id === 'string' && /^\d{10,25}$/.test(id) ? id : null, code, error:code};
    event('failed', {code});
    if (file) { await file.close().catch(() => {}); file = null; }
    if (dir) {
      if (partialCreated) await fs.unlink(path.join(dir, 'video.mp4.partial')).catch(() => {});
      if (videoCreated) await fs.unlink(path.join(dir, 'video.mp4')).catch(() => {});
      await write('failure.json', failure).catch(() => {});
      await write('events.json', events).catch(() => {});
    }
    return failure;
  } finally {
    // Only our unique invocation key; never pause playback or touch other state.
    if (page && dir) await page.evaluate(cleanupCurrentFetch, key).catch(() => {});
  }
}
