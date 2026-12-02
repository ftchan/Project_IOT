import type { WorkspaceData } from "./workspace";

// Loaded only for an unchecked browser profile/origin, before recording its SQLite migration receipt.
export async function readLegacyWorkspace(): Promise<WorkspaceData | undefined> {
  const factory = window.indexedDB;
  if (!factory) return;
  const name = "pcb-cell-twin";
  if (factory.databases && !(await factory.databases()).some(database => database.name === name)) return;

  return new Promise((resolve, reject) => {
    const open = factory.open(name);
    let missing = false;
    open.onupgradeneeded = event => {
      // Browsers without databases() may reach this branch. Abort creation of a missing database.
      missing = event.oldVersion === 0;
      open.transaction?.abort();
    };
    open.onerror = () => missing ? resolve(undefined) : reject(open.error);
    open.onblocked = () => reject(new Error("旧工作区正被另一页面占用。"));
    open.onsuccess = () => {
      const db = open.result;
      try {
        const storeName = "scene-revisions";
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        const revisions = store.get("published");
        const plan = store.get("work-plan");
        tx.oncomplete = () => resolve({ revisions: revisions.result, workPlan: plan.result });
        tx.onabort = () => reject(tx.error ?? new Error("旧工作区读取中断。"));
      } catch (error) {
        reject(error);
      } finally {
        db.close(); // Existing read transactions finish before the connection closes.
      }
    };
  });
}
