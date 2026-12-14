import { unzipSync, Zip, ZipPassThrough } from "fflate";

export const photoLimit = 12 * 1024 * 1024;
const batchLimit = 256 * 1024 * 1024;
const maxPhotos = 500;
const batchError = "每包最多 500 张，照片合计不超过 256 MiB，请分批处理。";
const photoPattern = /\.(jpe?g|png)$/i;

function basename(path: string) {
  return path.split(/[\\/]/).pop() || "";
}

// Saved samples are loaded one at a time so a large batch doesn't start hundreds of requests.
type PhotoSource = File | (() => Promise<File>);

export async function packPhotos(files: PhotoSource[], progress: (done: number) => void) {
  if (!files.length) throw new Error("请先选择照片。");
  const knownSize = files.reduce((sum, file) => sum + (typeof file === "function" ? 0 : file.size), 0);
  if (files.length > maxPhotos || knownSize > batchLimit) throw new Error(batchError);
  let total = 0;
  const names = new Set<string>();
  const parts: Blob[] = [];
  // JPEG and PNG are already compressed. Store each original without re-encoding.
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    parts.push(new Blob([chunk as Uint8Array<ArrayBuffer>]));
  });
  for (const [index, source] of files.entries()) {
    const file = typeof source === "function" ? await source() : source;
    if (!file.size || file.size > photoLimit) throw new Error(file.name + " 为空或超过 12 MiB。");
    total += file.size;
    if (total > batchLimit) throw new Error(batchError);
    const base = basename(file.name).replace(/^[.]+/, "_").replace(/[<>:"|?*]/g, "_") || "photo";
    const ext = base.match(photoPattern)?.[0] ?? (file.type === "image/png" ? ".png" : ".jpg");
    const stem = Array.from(base.replace(photoPattern, ""));
    let name = stem.slice(0, 255 - ext.length).join("") + ext;
    for (let n = 2; names.has(name.toLowerCase()); n++) {
      const suffix = "_" + n + ext;
      name = stem.slice(0, 255 - suffix.length).join("") + suffix;
    }
    names.add(name.toLowerCase());
    const entry = new ZipPassThrough(name);
    zip.add(entry);
    entry.push(new Uint8Array(await file.arrayBuffer()), true);
    progress(index + 1);
  }
  zip.end();
  return new Blob(parts, { type: "application/zip" });
}

export function downloadPhotoZip(blob: Blob, name: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "小智AI-" + name + "-" + new Date().toISOString().replace(/[-:.TZ]/g, "") + ".zip";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

export async function unpackPhotos(file: File) {
  if (file.size > batchLimit + 1024 * 1024) throw new Error(batchError);
  const bytes = new Uint8Array(await file.arrayBuffer());
  let total = 0;
  let skipped = 0;
  const names = new Set<string>();
  let entries;
  try {
    entries = unzipSync(bytes, {
      filter({ name, originalSize, size, compression }) {
        const leaf = basename(name);
        if (!photoPattern.test(leaf) || leaf.startsWith(".") || /(^|[\\/])__MACOSX[\\/]/.test(name)) return false;
        if (names.has(name) || !originalSize || originalSize > photoLimit ||
            (compression !== 0 && compression !== 8) || (!compression && size !== originalSize)) {
          skipped++;
          return false;
        }
        names.add(name);
        total += originalSize;
        if (names.size > maxPhotos || total > batchLimit) throw new Error(batchError);
        return true;
      },
    });
  } catch (error) {
    if (error instanceof Error && error.message === batchError) throw error;
    throw new Error("无法解压，请选择完整、未加密的 ZIP 文件。");
  }
  if (!names.size) throw new Error("压缩包中没有可用的 JPEG 或 PNG 照片，每张需不超过 12 MiB。");
  const photos = Array.from(names, name => new File([entries[name] as Uint8Array<ArrayBuffer>], basename(name), {
    type: /\.png$/i.test(name) ? "image/png" : "image/jpeg",
  }));
  return { photos, skipped };
}
