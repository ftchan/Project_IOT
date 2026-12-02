import { Matrix4, Quaternion, Vector3 } from "three";
import { clamp } from "../sim/types";
import { newInstance, validateDocument, type Instance, type SceneDocument } from "./document";

export function worldMatrix(instances: Map<string, Instance>, instance: Instance): Matrix4 {
  const local = new Matrix4().compose(
    new Vector3().fromArray(instance.position),
    new Quaternion().fromArray(instance.rotation),
    new Vector3().fromArray(instance.scale),
  );
  const parent = instance.parentId ? instances.get(instance.parentId) : undefined;
  return parent ? worldMatrix(instances, parent).multiply(local) : local;
}

export function moveToParent(instances: Map<string, Instance>, instance: Instance, parent?: Instance): Partial<Instance> {
  const world = worldMatrix(instances, instance);
  const position = new Vector3();
  const rotation = new Quaternion();
  const scale = new Vector3();
  const transform = parent ? worldMatrix(instances, parent).invert().multiply(world) : world;
  transform.decompose(position, rotation, scale);
  return { parentId: parent?.id ?? null, anchorId: null, position: position.toArray(),
    rotation: rotation.normalize().toArray(), scale: scale.toArray() };
}

export function copyInstances(doc: SceneDocument, selected: Set<string>) {
  const originals = doc.instances.filter(instance => selected.has(instance.id));
  const assets = new Map(doc.assets.map(asset => [asset.id, asset]));
  const ids = new Map(originals.map(instance => [instance.id, newInstance(assets.get(instance.assetId)!, instance.position, null, null).id]));
  const copiedAnchors = new Map(doc.anchors.filter(anchor => ids.has(anchor.ownerId)).map((anchor, index) => [anchor.id, {
    ...anchor, id: "anchor-" + index + "-" + ids.get(anchor.ownerId)!.slice(-16), ownerId: ids.get(anchor.ownerId)!,
  }]));
  const copies = originals.map(instance => {
    const parentCopy = instance.parentId ? ids.get(instance.parentId) : undefined;
    const position = [...instance.position] as Instance["position"];
    if (!parentCopy) position[0] = clamp(position[0] + (position[0] > 249.85 ? -0.15 : 0.15), -250, 250);
    return { ...instance, referenceCheck: undefined, position, id: ids.get(instance.id)!, driven: false, label: instance.label.slice(0, 87) + " 副本",
      parentId: parentCopy ?? instance.parentId,
      anchorId: instance.anchorId ? copiedAnchors.get(instance.anchorId)?.id ?? instance.anchorId : null };
  });
  const document = validateDocument({ ...doc, instances: [...doc.instances, ...copies], anchors: [...doc.anchors, ...copiedAnchors.values()] });
  return { document, selection: copies.map(instance => instance.id) };
}

export function removeInstances(doc: SceneDocument, selected: Set<string>) {
  const byId = new Map(doc.instances.map(instance => [instance.id, instance]));
  const instances = doc.instances.filter(instance => !selected.has(instance.id)).map(instance => {
    if (!instance.parentId || !selected.has(instance.parentId)) return instance;
    let parent = byId.get(instance.parentId);
    while (parent && selected.has(parent.id)) parent = parent.parentId ? byId.get(parent.parentId) : undefined;
    return { ...instance, ...moveToParent(byId, instance, parent) };
  });
  return validateDocument({ ...doc, instances, anchors: doc.anchors.filter(anchor => !selected.has(anchor.ownerId)) });
}
