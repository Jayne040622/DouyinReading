import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { chromium } from "playwright-core";

const ARTICLE = "9900000000000001001";
const PYTHON = process.env.DR_TEST_PYTHON || "python3";
const SERVER = `
import os
import socket
import uvicorn

with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    port = listener.getsockname()[1]
    os.environ["DR_ORIGIN"] = f"http://127.0.0.1:{port}"
    print(os.environ["DR_ORIGIN"], flush=True)
    config = uvicorn.Config("reading.site:create_app", factory=True, log_level="warning")
    uvicorn.Server(config).run(sockets=[listener])
`;

test("read, seek, classify and export the sample against the real app", { timeout: 30_000 }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "douyin-reading-demo-"));
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server?.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
    await rm(temp, { recursive: true, force: true });
  });

  const password = "browser-fixture-password";
  const env = { ...process.env, DR_DATA_DIR: path.join(temp, "data"), DR_OWNER_PASSWORD: password };
  execFileSync(PYTHON, ["-m", "reading", "import", "examples/manifest.json"], { env });
  execFileSync(PYTHON, ["-m", "reading", "review", ARTICLE, "examples/review.json"], { env });
  server = spawn(PYTHON, ["-c", SERVER], { env, stdio: ["ignore", "pipe", "inherit"] });
  const lines = createInterface({ input: server.stdout });
  const [origin] = await Promise.race([once(lines, "line"), once(server, "exit").then(() => [])]);
  assert.match(origin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  await page.goto(origin);
  assert.equal((await page.request.get(`${origin}/api/library`)).status(), 401);
  await page.locator("#password-input").fill(password);
  await page.locator('button[type="submit"]').click();
  await page.getByText("整理视频时，先写下想回答的问题", { exact: true }).waitFor();
  await page.getByRole("link", { name: /用时间戳回到视频证据/ }).click();
  await page.locator('#sec-chapters [data-seek="4"]').first().click();
  await page.waitForFunction(() => Math.abs(document.querySelector("video").currentTime - 4) < 0.3);
  assert.equal(new URL(page.url()).searchParams.get("t"), "4");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await page.locator("#edit-classification-btn").click();
  await page.locator("#classification-category-input").fill("演示素材");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator("#classification-saved-status").filter({ hasText: "已保存" }).waitFor();
  assert.equal((await (await page.request.get(`${origin}/api/articles/${ARTICLE}`)).json()).category, "演示素材");
  await page.getByText("本地导入", { exact: true }).waitFor();

  const downloading = page.waitForEvent("download");
  await page.locator("#download-zip-link").click();
  const download = await downloading;
  const zip = path.join(temp, download.suggestedFilename());
  await download.saveAs(zip);
  const vault = path.join(temp, "vault");
  await mkdir(vault);
  const imported = JSON.parse(execFileSync(PYTHON, ["-m", "reading.obsidian_import", "--vault", vault, zip]));
  assert.equal(imported.results[0].status, "imported");
});
