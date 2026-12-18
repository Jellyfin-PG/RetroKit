export type DemoCard = Uint8Array | Record<string, Uint8Array>;

type SavedData = Uint8Array | DemoCard;
const DB = 'retrokit-demo-saves';
const STORE = 'saves';

function openStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function readSave<T extends SavedData>(
  key: string,
): Promise<T | undefined> {
  const db = await openStore();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const request = db.transaction(STORE).objectStore(STORE).get(key);
      request.onsuccess = () => resolve(request.result as T | undefined);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

export async function writeSave(key: string, data: SavedData): Promise<void> {
  const db = await openStore();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE, 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.objectStore(STORE).put(data, key);
    });
  } finally {
    db.close();
  }
}

export function encodeCard(card: Record<string, Uint8Array>): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(card).map(([name, bytes]) => {
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        return [name, btoa(binary)];
      }),
    ),
  );
}

export function decodeCard(text: string): Record<string, Uint8Array> {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a memory-card JSON export.');
  }
  const entries = Object.entries(value);
  if (
    !entries.length ||
    entries.some(([, bytes]) => typeof bytes !== 'string')
  ) {
    throw new Error('The memory-card export has no valid files.');
  }
  return Object.fromEntries(
    entries.map(([key, bytes]) => [
      key,
      Uint8Array.from(atob(bytes as string), (char) => char.charCodeAt(0)),
    ]),
  );
}
