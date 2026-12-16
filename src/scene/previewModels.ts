import { ASSETS, getAssetFile, referencedModels, type Asset, type SceneBundle } from "./document";

// Resolve all preview URLs together, without blocking the initial UI or loading GLB bytes.
const productionPreviews = import.meta.env.PROD
  ? import("./productionPreviews").catch(() => undefined)
  : undefined;

export async function previewUrl(asset: Asset) {
  const name = asset.filename;
  if (!name || !ASSETS.some(entry => entry.id === asset.id && entry.filename === name)) return "";
  const urls = await productionPreviews;
  return urls?.default["../../models/monitor/" + name] ?? "/models/monitor/" + encodeURIComponent(name);
}

export async function previewUrls(bundle: SceneBundle) {
  const { assets, instances } = bundle.document;
  const models = referencedModels(assets, instances, bundle.files).filter(asset => !getAssetFile(bundle, asset));
  return (await Promise.all(models.map(previewUrl))).filter(Boolean);
}
