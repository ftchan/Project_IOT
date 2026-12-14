export type PhotoCompression = { quality: number; maxEdge?: number };

export function photoSize(width: number, height: number, maxEdge?: number) {
  const scale = maxEdge ? Math.min(1, maxEdge / Math.max(width, height)) : 1;
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

export async function encodePhoto(source: HTMLVideoElement | ImageBitmap, width: number, height: number,
  compression?: PhotoCompression) {
  const canvas = document.createElement("canvas");
  const size = photoSize(width, height, compression?.maxEdge);
  canvas.width = size.width;
  canvas.height = size.height;
  const drawing = canvas.getContext("2d");
  if (!drawing) throw new Error("无法读取相机画面");
  drawing.imageSmoothingQuality = "high";
  drawing.drawImage(source, 0, 0, size.width, size.height);
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new Error("无法编码相机图像"));
  }, "image/jpeg", compression?.quality ?? 0.94));
}
