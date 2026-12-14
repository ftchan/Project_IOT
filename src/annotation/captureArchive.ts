import { unzipSync, Zip, ZipPassThrough } from "fflate";

export const photoLimit = 12 * 1024 * 1024;
const batchLimit = 256 * 1024 * 1024;
const maxPhotos = 500;
const batchError = "每包最多 500 张，照片合计不超过 256 MiB，请分批处理。";
const photoPattern = /\.(jpe?g|png)$/i;

function basename(path: string) {
  return path.split(/[\\/]/).pop() || "";
}

export async function packPhotos(files: File[], progress: (done: number) => void) {
  if (!files.length) throw new Error("请先选择照片。");
  if (files.length > maxPhotos || files.reduce((sum, file) => sum + file.size, 0) > batchLimit) {
    throw new Error(batchError);
  }
  const names = new Set<string>();
  const parts: Blob[] = [];
  // JPEG and PNG are already compressed. Store each original without re-encoding.
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    parts.push(new Blob([chunk as Uint8Array<ArrayBuffer>]));
  });
  for (const [index, file] of files.entries()) {
    const base = basename(file.name).replace(/[<>:"|?*]/g, "_") || "photo";
    const ext = base.match(photoPattern)?.[0] ?? (file.type === "image/png" ? ".png" : ".jpg");
    const stem = base.replace(photoPattern, "");
    let name = stem + ext;
    for (let n = 2; names.has(name.toLowerCase()); n++) name = stem + "_" + n + ext;
    names.add(name.toLowerCase());
    const entry = new ZipPassThrough(name);
    zip.add(entry);
    entry.push(new Uint8Array(await file.arrayBuffer()), true);
    progress(index + 1);
  }
  zip.end();
  return new Blob(parts, { type: "application/zip" });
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
