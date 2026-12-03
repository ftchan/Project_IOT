import { strFromU8, strToU8, unzip, zip, type Zippable } from "fflate";
import { getAssetFile, ID, MAX_SCENE_ASSETS, modelUrl, referencedModels, upgradeModelBundle, validateDocument, type Asset, type SceneBundle, type SceneDocument } from "./document";

const LIMIT = 256 * 1024 * 1024;
const MANIFEST_LIMIT = 1024 * 1024;
export const assetPath = (id: string) => "assets/" + id + ".glb";

export async function validateGlb(bytes: Blob, asset: Asset) {
  if (bytes.size < 24 || bytes.size > LIMIT) throw new Error(asset.label + "的 GLB 文件大小无效");
  const header = new DataView(await bytes.slice(0, 20).arrayBuffer());
  const jsonSize = header.getUint32(12, true);
  if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(4, true) !== 2 ||
    header.getUint32(8, true) !== bytes.size || header.getUint32(16, true) !== 0x4e4f534a ||
    jsonSize > bytes.size - 20 || jsonSize > 12 * MANIFEST_LIMIT) {
    throw new Error(asset.label + "的 GLB 文件头无效");
  }
  let gltf: { nodes?: Array<{ name?: string }>; asset?: { version?: string }; buffers?: Array<{ uri?: string }>; images?: Array<{ uri?: string }> };
  try {
    gltf = JSON.parse(await bytes.slice(20, 20 + jsonSize).text());
  } catch {
    throw new Error(asset.label + "的模型结构无法读取");
  }
  if (gltf?.asset?.version !== "2.0" || !Array.isArray(gltf.nodes) || !gltf.nodes.length) {
    throw new Error(asset.label + "缺少 glTF 2.0 场景节点");
  }
  if ([...(gltf.buffers ?? []), ...(gltf.images ?? [])].some(item => item?.uri && !item.uri.startsWith("data:"))) {
    throw new Error(asset.label + "引用了外部资源，请使用自包含 GLB");
  }
  const names = new Set(gltf.nodes.map(node => node?.name));
  for (const binding of Object.values(asset.nodeBindings)) {
    if (!names.has(binding)) throw new Error(asset.label + "缺少可动节点 " + binding);
  }
}

export async function exportScene(bundle: SceneBundle): Promise<Blob> {
  bundle = await upgradeModelBundle(bundle);
  const original = validateDocument(bundle.document);
  const document: SceneDocument = { ...original, assets: referencedModels(original.assets, original.instances, bundle.files) };
  const data: Zippable = { "scene.json": strToU8(JSON.stringify(document, null, 2)) };
  let total = 0;

  for (const asset of document.assets) {
    if (!asset.filename) continue;
    let file = getAssetFile(bundle, asset);
    if (!file) {
      const response = await fetch(modelUrl(asset));
      if (!response.ok) throw new Error("无法读取 " + asset.filename);
      file = await response.blob();
    }
    total += file.size;
    if (total > LIMIT) throw new Error("模型包超过 256 MiB");
    await validateGlb(file, asset);
    data[assetPath(asset.id)] = [new Uint8Array(await file.arrayBuffer()), { level: 0 }];
  }

  return new Promise((resolve, reject) => zip(data, { level: 4 }, (error, archive) => {
    if (error) reject(error);
    else resolve(new Blob([new Uint8Array(archive)], { type: "application/zip" }));
  }));
}

export async function importScene(file: File): Promise<SceneBundle> {
  if (file.size > LIMIT + 2 * MANIFEST_LIMIT) throw new Error("ZIP 超过 258 MiB");
  const bytes = new Uint8Array(await file.arrayBuffer());
  let size = 0;
  let count = 0;
  const names = new Set<string>();
  const data = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    unzip(bytes, {
      filter(entry) {
        if (entry.name === "assets/") return false;
        const id = entry.name.startsWith("assets/") && entry.name.endsWith(".glb") ? entry.name.slice(7, -4) : "";
        if (entry.name !== "scene.json" && !ID.test(id)) throw new Error("ZIP 包含不支持的文件路径");
        // A full scene may also include the attached robot tool and its manifest.
        if (names.has(entry.name) || ++count > MAX_SCENE_ASSETS + 2) throw new Error("ZIP 包含重复文件或文件数量超限");
        names.add(entry.name);
        size += entry.originalSize;
        if (size > LIMIT + MANIFEST_LIMIT || (entry.name === "scene.json" && entry.originalSize > MANIFEST_LIMIT)) {
          throw new Error("ZIP 解压后的数据超过限制");
        }
        return true;
      },
    }, (error, files) => error ? reject(error) : resolve(files));
  });
  if (!data["scene.json"]) throw new Error("ZIP 内缺少 scene.json");
  let input: unknown;
  try {
    input = JSON.parse(strFromU8(data["scene.json"]));
  } catch {
    throw new Error("scene.json 不是有效的 JSON");
  }
  const document = validateDocument(input);
  const entries: Array<[string, Blob]> = [];
  for (const asset of document.assets) {
    if (!asset.filename) continue;
    const buffer = data[assetPath(asset.id)];
    if (!buffer) throw new Error("ZIP 缺少引用的模型 " + asset.filename);
    const glb = new Blob([new Uint8Array(buffer)], { type: "model/gltf-binary" });
    await validateGlb(glb, asset);
    entries.push([asset.id, glb]);
  }
  return upgradeModelBundle({ document, files: Object.fromEntries(entries) });
}
