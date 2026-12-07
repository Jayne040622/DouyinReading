# 抖音下载与转录

按一条完整作品链接保存视频，可同时生成字幕和候选画面，并在阅读站中打开原片。用于平台和权利人允许下载与处理的素材。实际授权范围见 [抖音用户服务协议](https://www.douyin.com/draft/douyin_agreement/douyin_agreement_user.html?id=6773906068725565448)。

## 只保存原片

先按 [README](../README.md) 安装 Python 依赖和 FFmpeg，再安装 Node.js 20+ 并运行：

```sh
npm ci
npx playwright-core install chromium

export DR_DATA_DIR="$PWD/data/library"
URL='https://www.douyin.com/video/作品ID'
python -m reading download-douyin "$URL" --download-only
```

把例子中的 `作品ID` 换成真实作品页里的数字 ID。分享链接如果以 `v.douyin.com` 开头，可用浏览器打开后复制完整的 `www.douyin.com/video/…` 地址。

成功后会显示原片路径、时长和 SHA-256。视频、公开页面信息以及下载回执保存在 `DR_DATA_DIR/downloads/douyin/<作品ID>/media/`。同一作品重复运行会先核对并复用已下载的原片。读取失败或作品与文件不匹配时会报错。

## 转录、抽帧并加入阅读库

安装可选的本地语音识别依赖。首次使用时显式下载 Whisper 模型，之后转录可离线运行。

```sh
python -m pip install -r requirements-media.txt
hf download Systran/faster-whisper-base --local-dir "$DR_DATA_DIR/models/whisper-base"
python -m reading download-douyin "$URL" --model "$DR_DATA_DIR/models/whisper-base"
```

也可指定已有的 UTF-8 SRT 并跳过语音识别：

```sh
python -m reading download-douyin "$URL" --srt /path/to/subtitles.srt
```

阅读站使用同一个 `DR_DATA_DIR` 时，入库的视频会显示在「全部收藏」，标为待复核，同时保留原作链接。音轨不存在时仍会保存原片和候选画面。章节和观点可按 [本地复核流程](local-import.md) 添加。

## 浏览器、失败和复用

默认使用独立的临时 Chromium 会话。原站要求登录时，可让 Chromium 在独立目录中开启窗口，由本人完成登录并关闭窗口，再将同一目录传给下载命令：

```sh
npx playwright-core open --user-data-dir "$DR_DATA_DIR/douyin-profile" https://www.douyin.com/
python -m reading download-douyin "$URL" --browser-profile "$DR_DATA_DIR/douyin-profile" --download-only
```

- 下载匹配当前可播放作品的合并 MP4，保存前核对作品 ID、字节数、尺寸和时长。当前页面只声明低清规格时，可保存通过同样核验的低清原片。
- 浏览器配置、Cookie 和下载内容由本机保存。下载用的临时媒体地址留在浏览器会话中。下载限制为每条 256 MiB，自动转录与入库上限为 30 分钟。
- Whisper 模型不可用时，原片依然保留。安装模型或提供 SRT 后重新运行，可从已核验的原片继续。原站的播放器或媒体格式不符合要求时，可通过平台提供的保存方式取得文件，再用 [本地导入](local-import.md)。
