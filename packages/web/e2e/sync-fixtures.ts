type Scope = { accountId: string | null; generation: number };

async function writeProof(scope: Scope | undefined, complete: boolean) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('depot-offline');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['syncControl', 'personalState'], 'readwrite');
      const mark = ({ accountId, generation }: Scope) => {
        const key = ['initial-reconciliation', accountId!, generation];
        const store = tx.objectStore('syncControl');
        if (complete) store.put({ phase: 'complete' }, key);
        else store.delete(key);
      };
      if (scope) mark(scope);
      else {
        const request = tx.objectStore('personalState').get('current');
        request.onsuccess = () => mark(request.result);
      }
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const markReconciled = (scope?: Scope) => writeProof(scope, true);
export const removeReconciliationProof = (scope?: Scope) => writeProof(scope, false);
