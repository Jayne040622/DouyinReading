# 本地导入

选择你有权使用的素材。导入命令读取清单和同目录的 `material/` 目录。每条作品用一个 **10–25 位数字字符串**作为唯一 ID，重复导入同一作品时沿用原 ID。

```text
manifest.json
material/
  <id>/
    media/video.mp4
    transcript.srt
    frames.json
    frames/f-0001.jpg
```

清单是一个 JSON 数组。照着 [演示清单](../examples/manifest.json) 复制一项并修改：

- `id`、`kind`、`decision`、`reason` 必填。视频用 `kind: "video"`，文章或图文用 `"article"` 或 `"note"`。可导入的条目用 `decision: "candidate"`，`reason` 写一句素材说明。
- 视频提供 UTF-8 的 SRT、`frames.json` 和 `duration_seconds`。可用 `ffprobe -v error -show_entries format=duration -of csv=p=0 <MP4>` 查视频时长。有原片时放入 `media/video.mp4`，这样才能在站内按时间点回看。关键帧可用 `ffmpeg -ss 4 -i <MP4> -frames:v 1 frames/f-0001.jpg` 生成。`frames.json` 用数组记录每张图的 `id`、`seconds`、`path`。只有字幕时可写空数组 `[]`。
- 文章和图文提供 UTF-8 的 `original.txt`，时长留空。可选图片使用 `images/i-0001.jpg`、`.png` 或 `.webp`，序号按阅读顺序排列。
- `material.checksums` 填素材相对路径到 SHA-256 的映射。计算单个文件可用 `shasum -a 256 <文件>`。更换素材后同时更新校验值。导入只复制校验通过的文件。
- `title`、`caption`、`author` 和 `draft` 可选。`draft` 可包含摘要、正文和章节。章节的 `start_seconds` 取自 SRT 的起点或关键帧的时间。

```sh
python -m reading import /path/to/manifest.json
```

待复核条目仍可阅读和导出。核对过原片、字幕与画面后，可先生成复核包：

```sh
python -m reading review-material <ID> /path/to/review.zip
```

解压并填写其中的 `review-draft.json`。保留两个素材哈希，填写摘要、章节和论点，并引用实际字幕与画面。视频示例的 [复核记录](../examples/review.json) 展示了填写方式。核对完成后提交：

```sh
python -m reading review <ID> /path/to/review-draft.json
```

下载的 Obsidian ZIP 保留 Markdown、字幕、相对路径下的关键画面和机器可读证据。视频仍由阅读库保存。
