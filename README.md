# DouyinReading · 收藏阅读

在手机上精读你有权保存的视频和文章。章节、观点、字幕和关键画面可以跳回原片，读完可把 Markdown 和证据一起导入 Obsidian。

这是一个单用户的自部署阅读库。它支持本地文件导入，也可按单条链接下载抖音视频。演示内容由项目自制，无需抖音账号、模型服务或外部 API。

## 在本机试用

安装 Python 3.12 和 FFmpeg（含 `ffprobe`）。以下命令适用于 macOS 和 Linux。安装 Python 依赖需要联网，运行演示可离线。

```sh
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt

export DR_DATA_DIR="$PWD/data/demo"
export DR_ORIGIN=http://127.0.0.1:8000
export DR_OWNER_PASSWORD="$(python -c 'import secrets; print(secrets.token_urlsafe(18))')"
python -m reading import examples/manifest.json
python -m reading review 9900000000000001001 examples/review.json
printf 'http://127.0.0.1:8000\n登录口令 %s\n' "$DR_OWNER_PASSWORD"
python -m uvicorn reading.site:create_app --factory --host 127.0.0.1 --port 8000
```

打开终端显示的网址，粘贴登录口令。点击 **用时间戳回到视频证据**，打开第 4 秒的章节或观点引文。页面底部可下载 Obsidian ZIP。另一条示例是纯文字文章，可以用来查看无视频时的阅读体验。示例数据放在 `data/demo/`。

解压 ZIP 到你的 vault，即可从 `note.md` 打开笔记及其相对链接。也可以用导入命令，让程序在 vault 内校验文件和识别重复版本：

```sh
python -m reading.obsidian_import --vault /path/to/vault /path/to/export.zip
```

## 下载一条抖音视频

安装 Node.js 20+ 和 Chromium 后，传入作品页的完整 URL。命令可仅保存经过核验的原片，也可用本地 Whisper 生成字幕、抽帧并加入阅读库。查看 [抖音下载与转录](docs/douyin-download.md) 的安装和使用方式。

## 使用自己的内容

把 MP4、SRT、图片或原文整理成 [本地导入清单](docs/local-import.md)，切换 `DR_DATA_DIR` 到新的目录，再运行 `python -m reading import /path/to/manifest.json`。`examples/` 提供完整样本。分类、标签和已读状态在阅读页维护。

| 环境变量 | 用途 |
| --- | --- |
| `DR_DATA_DIR` | SQLite 和素材目录。默认 `./data`。 |
| `DR_ORIGIN` | 与浏览器地址一致的 origin。默认 `http://127.0.0.1:8000`。 |
| `DR_OWNER_PASSWORD` | 阅读库口令。首次运行时按上面的命令生成。 |
| `DR_TIMEZONE` | 今日列表的时区。默认 `Asia/Hong_Kong`。 |
| `DR_VAPID_KEY`、`DR_VAPID_SUBJECT` | 可选 Web Push 的私钥路径和联系地址。 |

在另一台设备上使用时，将应用放在 HTTPS 反向代理后，设置与访问地址一致的 `DR_ORIGIN`。保持单用户部署，为登录路径设置限流，并使用独立数据目录和随机口令。浏览器只缓存应用外壳，阅读记录、媒体和导出走登录会话。Web Push 需要 HTTPS、浏览器授权及自行配置的 VAPID 密钥，演示无需启用。

## 开发验证

```sh
python -m pip install -r requirements-test.txt
python -m pytest -q tests
npm ci
npx playwright-core install chromium --only-shell
npm test
```

Node.js 用于抖音下载和浏览器测试。运行阅读站无需前端构建。应用以 FastAPI、SQLite 和浏览器原生 JavaScript 实现。

项目源码、应用图标和原创演示素材采用 [MIT](LICENSE)。依赖使用各自的许可证，见 [第三方说明](NOTICE.md)。
