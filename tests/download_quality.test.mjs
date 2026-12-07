import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { downloadCurrentVideo, inspectCurrentPlayer, safeCode } from '../scripts/douyin_media_download.mjs';

const ID = '9900000000000000107';
const OTHER_ID = '9900000000000000108';
const URL = `https://www.douyin.com/video/${ID}`;
const CDN = 'https://fixture.douyinvod.com';
const LOW = '/544.mp4';
const HD = '/720.mp4';
const renditions = new Map();
let dir, browser;

before(async () => {
  dir = await mkdtemp(join(await realpath(tmpdir()), 'douyin-quality-'));
  for (const [name, width, height] of [[LOW, 960, 544], [HD, 1280, 720]]) {
    const output = join(dir, name);
    execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', `color=blue:s=${width}x${height}:d=3`,
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=3',
      '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      '-movflags', '+faststart', output,
    ]);
    const bytes = await readFile(output);
    // Equal lengths let the test serve the wrong container while passing the byte-count guard.
    renditions.set(name, {
      body: Buffer.concat([bytes, Buffer.alloc(65536 - bytes.length)]),
      spec: {format:'mp4', videoFormat:'mp4', width, height, dataSize:65536, playAddr:[{src:CDN + name}]},
    });
  }
  const executablePath = process.env.DR_CHROMIUM_EXECUTABLE || undefined;
  browser = await chromium.launch({headless:true, executablePath});
});

after(async () => {
  await browser?.close();
  if (dir) await rm(dir, {recursive:true, force:true});
});

async function fixture(t, {name, rates, initial = LOW, onLow, substituteFetch = null, blob = false}) {
  const context = await browser.newContext({serviceWorkers:'block'});
  t.after(() => context.close());
  const page = await context.newPage();
  const fetched = [];
  const item = {awemeId:ID, video:{duration:3000, bitRateList:rates.map(rate => renditions.get(rate).spec)}};
  await page.route('**/*', async route => {
    const request = route.request();
    if (request.url() === URL) {
      const source = blob
        ? `URL.createObjectURL(new Blob([Uint8Array.from(atob("${renditions.get(initial).body.toString('base64')}"), c => c.charCodeAt(0))], {type:"video/mp4"}))`
        : JSON.stringify(CDN + initial);
      await route.fulfill({
        contentType:'text/html',
        body:`<video autoplay muted playsinline></video><script>
          const video = document.querySelector("video");
          video.__reactFiberFixture = {memoizedProps:{awemeInfo:${JSON.stringify(item)}}};
          video.src = ${source};
        </script>`,
      });
    } else {
      const rendition = [...renditions.keys()].find(key => request.url() === CDN + key);
      if (!rendition) return route.abort();
      const isFetch = request.resourceType() === 'fetch';
      if (isFetch) fetched.push(rendition);
      await route.fulfill({
        contentType:'video/mp4', headers:{'access-control-allow-origin':'*'},
        body:renditions.get((isFetch && substituteFetch) || rendition).body,
      });
    }
  });
  await page.goto(URL);
  const initialHeight = await page.waitForFunction(() => {
    const video = document.querySelector('video');
    return video.readyState >= 1 && video.videoHeight;
  });
  assert.equal(await initialHeight.jsonValue(), renditions.get(initial).spec.height);
  let lowObservations = 0;
  const observedPage = {
    url: () => page.url(),
    waitForFunction: (...args) => page.waitForFunction(...args),
    async evaluate(fn, args) {
      try {
        return await page.evaluate(fn, args);
      } catch (error) {
        if (fn === inspectCurrentPlayer && safeCode(error) === 'current_quality_below_720') {
          lowObservations++;
          if (lowObservations === 1) await onLow?.(page);
        }
        throw error;
      }
    },
  };
  const outputDir = join(dir, name);
  const result = await downloadCurrentVideo({page:observedPage, id:ID, outputDir});
  return {result, outputDir, fetched, lowObservations};
}

test('downloads the matching 960×544 original when the work only declares low merged MP4', async t => {
  const {result, outputDir, fetched} = await fixture(t, {name:'only-544', rates:[LOW]});
  assert.equal(result.status, 'downloaded', result.code);
  assert.equal(result.semantic_status, 'needs_review');
  assert.deepEqual(fetched, [LOW]);
  const evidence = JSON.parse(await readFile(join(outputDir, 'page-evidence.json')));
  assert.equal(evidence.video_id, ID);
  assert.deepEqual(evidence.quality, {
    status:'verified_low_resolution', reason:'all_declared_merged_specs_below_720', width:960, height:544,
  });
  assert.deepEqual(await readFile(join(outputDir, 'video.mp4')), renditions.get(LOW).body);
});

test('matches decoded same-origin blob playback to the work’s declared 960×544 CDN original', async t => {
  const {result, outputDir, fetched} = await fixture(t, {name:'blob-544', rates:[LOW], blob:true});
  assert.equal(result.status, 'downloaded', result.code);
  assert.deepEqual(fetched, [LOW]);
  const evidence = JSON.parse(await readFile(join(outputDir, 'page-evidence.json')));
  assert.equal(evidence.source_mode, 'same_origin_blob');
  assert.equal(evidence.quality.height, 544);
});

test('waits on the same work for decoded 720p and downloads only that rendition', async t => {
  const {result, outputDir, fetched, lowObservations} = await fixture(t, {
    name:'rises-to-720', rates:[LOW, HD],
    onLow:page => page.evaluate(src => { document.querySelector('video').src = src; }, CDN + HD),
  });
  assert.equal(result.status, 'downloaded', result.code);
  assert.ok(lowObservations >= 1);
  assert.deepEqual(fetched, [HD]);
  const evidence = JSON.parse(await readFile(join(outputDir, 'page-evidence.json')));
  assert.deepEqual(evidence.video[0], {duration:3, width:1280, height:720});
  assert.equal(evidence.quality, undefined);
});

test('keeps the existing immediate 720p path', async t => {
  const {result, fetched, lowObservations} = await fixture(t, {name:'starts-at-720', rates:[LOW, HD], initial:HD});
  assert.equal(result.status, 'downloaded', result.code);
  assert.equal(lowObservations, 0);
  assert.deepEqual(fetched, [HD]);
});

test('fails without fetching either rendition when decoded playback stays low with declared HD', {timeout:15000}, async t => {
  const {result, outputDir, fetched, lowObservations} = await fixture(t, {name:'stuck-at-544', rates:[LOW, HD]});
  assert.equal(result.code, 'current_quality_below_720');
  assert.ok(lowObservations >= 2);
  assert.deepEqual(fetched, []);
  await assert.rejects(readFile(join(outputDir, 'video.mp4')), {code:'ENOENT'});
});

test('stops when the page changes works during the quality wait', async t => {
  const {result, fetched} = await fixture(t, {
    name:'wrong-work', rates:[LOW, HD],
    onLow:page => page.evaluate(({id, src}) => {
      history.replaceState({}, '', `/video/${id}`);
      const video = document.querySelector('video');
      video.__reactFiberFixture.memoizedProps.awemeInfo.awemeId = id;
      video.src = src;
    }, {id:OTHER_ID, src:CDN + HD}),
  });
  assert.equal(result.code, 'source_mismatch');
  assert.deepEqual(fetched, []);
});

test('rejects a low rendition whose fetched MP4 disagrees with its verified player dimensions', async t => {
  const {result, outputDir, fetched} = await fixture(t, {name:'wrong-container', rates:[LOW], substituteFetch:HD});
  assert.equal(result.code, 'dimensions_mismatch');
  assert.deepEqual(fetched, [LOW]);
  await assert.rejects(readFile(join(outputDir, 'video.mp4')), {code:'ENOENT'});
  await assert.rejects(readFile(join(outputDir, 'video.mp4.partial')), {code:'ENOENT'});
});

test('rejects a mislabeled 720p download even when its byte count matches', async t => {
  const {result, outputDir, fetched} = await fixture(t, {
    name:'mismatched-720-file', rates:[LOW, HD], initial:HD, substituteFetch:LOW,
  });
  assert.equal(result.code, 'dimensions_mismatch');
  assert.deepEqual(fetched, [HD]);
  await assert.rejects(readFile(join(outputDir, 'video.mp4')), {code:'ENOENT'});
});


test('imports a Chromium download with its source and verified bytes using the public CLI', async t => {
  const {result, outputDir} = await fixture(t, {name:'raw-for-import', rates:[LOW]});
  assert.equal(result.status, 'downloaded');
  const data = join(dir, 'reading-library');
  const cached = join(data, 'downloads', 'douyin', ID, 'media');
  await mkdir(dirname(cached), {recursive:true});
  await rename(outputDir, cached);
  const subtitle = join(dir, 'sample.srt');
  await writeFile(subtitle, '1\n00:00:00,000 --> 00:00:02,000\nLocal demo.\n');
  const python = process.env.DR_TEST_PYTHON || 'python3';
  const args = ['-m', 'reading', 'download-douyin', URL, '--srt', subtitle];
  const env = {...process.env, DR_DATA_DIR:data};
  const article = JSON.parse(execFileSync(python, args, {env, encoding:'utf8'}));
  assert.equal(article.status, 'needs_review');
  assert.equal(article.sha256, result.sha256);
  assert.equal(article.url, URL);
  assert.deepEqual(await readFile(article.path), renditions.get(LOW).body);
  assert.equal(JSON.parse(execFileSync(python, args, {env, encoding:'utf8'})).status, 'already_imported');
});
