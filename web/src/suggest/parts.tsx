import type { SuggestCandidate } from "../api";

const LABEL: Record<SuggestCandidate["kind"], string> = { delivery: "話し方", event: "音", pause: "間" };

export function KindBadge({ kind }: { kind: SuggestCandidate["kind"] }) {
  return <span className={`kind kind-${kind}`}>{LABEL[kind]}</span>;
}
