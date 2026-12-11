// localStorage を安全に使う入口。使えない環境（プライベートモード・テスト）では何もしない。
// テストでは setStorage で差し替える。

export interface KeyValueStorage {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

let override: KeyValueStorage | null | undefined;

export function setStorage(s: KeyValueStorage | null | undefined) {
  override = s;
}

function backend(): KeyValueStorage | null {
  if (override !== undefined) return override;
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readItem(key: string): string | null {
  try {
    return backend()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeItem(key: string, value: string): boolean {
  try {
    backend()?.setItem(key, value);
    return backend() !== null;
  } catch {
    return false; // 容量超過など。保存できなくても編集は続けられる。
  }
}

export function removeItem(key: string) {
  try {
    backend()?.removeItem(key);
  } catch {
    // 何もしない
  }
}

export function memoryStorage(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}
