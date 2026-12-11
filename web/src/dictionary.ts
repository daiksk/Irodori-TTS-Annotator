import type { Classification } from "./markup";
import type { DescriptionsResponse } from "./api/types";

export interface DictEntry {
  tag: string;
  tier: number;
  kind: string;
  category: string;
  ja: string;
}

/** 辞書（/api/v1/spec/descriptions）。補完・色分け・未収録の検査に使う。 */
export class Dictionary {
  private readonly map = new Map<string, DictEntry>();
  /** tier 昇順 → 長さ → アルファベット */
  readonly sorted: DictEntry[];

  constructor(entries: DictEntry[]) {
    for (const e of entries) this.map.set(e.tag, e);
    this.sorted = [...entries].sort(compareEntries);
  }

  get size(): number {
    return this.map.size;
  }

  /** 小文字・前後の空白除去済みの記述で引く。 */
  get(lower: string): DictEntry | undefined {
    return this.map.get(lower);
  }

  has(lower: string): boolean {
    return this.map.has(lower);
  }

  lookup = (lower: string): Classification | undefined => {
    const e = this.map.get(lower);
    return e ? { kind: e.kind as Classification["kind"], category: e.category } : undefined;
  };

  /** 前方一致。並びは tier → 長さ → アルファベット（sorted の順）。 */
  complete(prefix: string, limit: number): DictEntry[] {
    const out: DictEntry[] = [];
    for (const e of this.sorted) {
      if (e.tag.startsWith(prefix)) {
        out.push(e);
        if (out.length >= limit) break;
      }
    }
    return out;
  }
}

export function compareEntries(a: DictEntry, b: DictEntry): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.tag.length !== b.tag.length) return a.tag.length - b.tag.length;
  return a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0;
}

export function dictionaryFromColumns(res: DescriptionsResponse): Dictionary {
  const idx = (name: string) => res.columns.indexOf(name);
  const [it, ie, ik, ic, ij] = ["tag", "tier", "kind", "category", "ja"].map(idx) as [number, number, number, number, number];
  if (it < 0) throw new Error("descriptions: tag 列がありません");
  const entries: DictEntry[] = res.rows.map((r) => ({
    tag: String(r[it]),
    tier: ie < 0 ? 3 : Number(r[ie]),
    kind: ik < 0 ? "delivery" : String(r[ik]),
    category: ic < 0 ? "other" : String(r[ic]),
    ja: ij < 0 ? "" : String(r[ij] ?? ""),
  }));
  return new Dictionary(entries);
}
