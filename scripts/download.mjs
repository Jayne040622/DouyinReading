import path from 'node:path';
import { chromium } from 'playwright-core';
import { downloadCurrentVideo } from './douyin_media_download.mjs';

const [id, output, profile] = process.argv.slice(2);
let browser;
let context;
let result;
try {
  if (!/^[0-9]{10,25}$/.test(id ?? '') || !output || !path.isAbsolute(output) || (profile && !path.isAbsolute(profile))) {
    throw new Error('invalid_arguments');
  }
  const options = { headless: true, executablePath: process.env.DR_CHROMIUM_EXECUTABLE || undefined, timeout: 30000 };
  if (profile) {
    context = await chromium.launchPersistentContext(profile, options);
  } else {
    browser = await chromium.launch(options);
    context = await browser.newContext();
  }
  const url = `https://www.douyin.com/video/${id}`;
  const page = context.pages()[0] ?? await context.newPage();
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (!response?.ok() || page.url() !== url) {
    result = { status: 'failed', code: 'source_page_unavailable' };
  } else {
    await page.waitForFunction(() => [...document.querySelectorAll('video')].some(
      video => video.readyState >= 1 && video.videoWidth > 0 && video.currentSrc && Number.isFinite(video.duration),
    ), null, { timeout: 15000 });
    result = await downloadCurrentVideo({ page, id, outputDir: output });
  }
} catch (error) {
  const code = error.message === 'invalid_arguments' ? 'invalid_arguments'
    : error.name === 'TimeoutError' ? 'page_not_ready' : 'browser_start_or_navigation_failed';
  result = { status: 'failed', code };
} finally {
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
}
process.stdout.write(JSON.stringify({ status: result.status, code: result.code }));
