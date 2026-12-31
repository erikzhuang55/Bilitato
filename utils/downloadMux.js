import { FFmpeg } from "../node_modules/@ffmpeg/ffmpeg/dist/esm/index.js";
import { hasMediaHeader } from "./mediaDownload.js";

const memoryGB = globalThis.navigator?.deviceMemory || 4;
export const maxMergeBytes = Math.min(384, memoryGB * 96) * 1024 * 1024;
export const largeMediaMessage = "音视频文件过大，请降低清晰度或分别保存。";

export async function mergeDownloadMedia(video, audio, { coreURL, signal, onProgress }) {
  if (video.size + audio.size > maxMergeBytes) throw new Error(largeMediaMessage);
  signal.throwIfAborted();
  const ffmpeg = new FFmpeg();
  const terminate = () => ffmpeg.terminate();
  signal.addEventListener("abort", terminate, { once: true });
  try {
    await ffmpeg.load({ coreURL });
    await ffmpeg.createDir("/inputs");
    const mounted = await ffmpeg.mount("WORKERFS", { blobs: [
      { name: "video.mp4", data: video },
      { name: "audio.m4a", data: audio }
    ] }, "/inputs");
    if (!mounted) throw new Error("浏览器无法读取音视频，请分别保存。");
    onProgress();
    signal.throwIfAborted();
    ffmpeg.on("progress", ({ progress }) => {
      if (Number.isFinite(progress) && progress > 0 && progress < 1) onProgress(Math.floor(progress * 100));
    });
    const code = await ffmpeg.exec([
      "-copyts", "-i", "/inputs/video.mp4", "-i", "/inputs/audio.m4a",
      "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-movflags", "+faststart", "output.mp4"
    ]);
    if (code !== 0) throw new Error("音视频合并失败，请重试或分别保存。");
    const data = await ffmpeg.readFile("output.mp4");
    signal.throwIfAborted();
    if (!hasMediaHeader(data) || data.length < 32) throw new Error("合并文件无效，请重试或分别保存。");
    onProgress(100);
    return new Blob([data], { type: "video/mp4" });
  } finally {
    signal.removeEventListener("abort", terminate);
    ffmpeg.terminate();
  }
}
