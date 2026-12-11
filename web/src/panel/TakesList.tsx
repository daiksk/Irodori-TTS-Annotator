import { useMemo, useState } from "react";
import { diffTokens } from "../generation/textDiff";
import { useDoc } from "../store/doc";
import { useGeneration, type Take } from "../store/generation";
import { replaceEditorText } from "./restore";
import { VoiceDialog } from "../voice/VoiceDialog";
import { speakerDisplay } from "../voice/voiceId";

const TARGET_LABEL = { full: "全文", selection: "選択", cursor: "文" } as const;

function TakeDiff({ take }: { take: Take }) {
  const current = useDoc((s) => s.text);
  const ops = useMemo(() => diffTokens(current, take.sent), [current, take.sent]);
  const same = ops.every((o) => o.kind === "same");
  return (
    <div className="take-diff">
      <div className="take-diff-label">
        {take.target === "full" ? "エディターの今の本文との違い" : "このテイクに送った本文（一部）"}
        {take.target === "full" && same && <span className="dim"> ・同じです</span>}
      </div>
      <pre className="take-diff-body" aria-label="送った本文">
        {take.target === "full"
          ? ops.map((o, i) =>
              o.kind === "same" ? (
                <span key={i}>{o.text}</span>
              ) : o.kind === "add" ? (
                <ins key={i} title="このテイクにだけある">
                  {o.text}
                </ins>
              ) : (
                <del key={i} title="エディターの今の本文にだけある">
                  {o.text}
                </del>
              ),
            )
          : take.sent}
      </pre>
      {take.target === "full" && !same && <div className="take-diff-legend dim"><ins>緑</ins> テイクにだけある　<del>赤</del> 今の本文にだけある</div>}
      {take.carried && <div className="take-diff-legend dim">足したもの：{take.carried}</div>}
    </div>
  );
}

function TakeRow({ take }: { take: Take }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState(take.note);
  const [restored, setRestored] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const voices = useGeneration((s) => s.voices);
  const playingId = useGeneration((s) => s.playingTakeId);
  const playing = useGeneration((s) => s.playing);
  const loading = useGeneration((s) => s.loadingTakeId === take.id);
  const compare = useGeneration((s) => s.compare);
  const g = useGeneration.getState();
  const on = playing && playingId === take.id;
  const synced = take.sync === "synced";
  const slot = compare.a === take.id ? "A" : compare.b === take.id ? "B" : null;

  return (
    <li className={`take${on ? " on" : ""}${take.starred ? " starred" : ""}`} data-id={take.id} data-sync={take.sync}>
      <div className="take-row">
        <button className="play" onClick={() => void g.playTake(take.id)} title={on ? "停止" : "再生"} aria-label={on ? "停止" : "再生"}>
          {loading ? <span className="spinner" /> : on ? "■" : "▶"}
        </button>
        <button className="take-main" onClick={() => setOpen((v) => !v)} aria-expanded={open} title="詳細を開く・閉じる">
          <span className="take-text">
            {slot && <span className={`ab-badge ab-${slot}`}>{slot}</span>}
            {take.preview || "（本文なし）"}
          </span>
          <span className="take-meta">
            <span className="badge">{TARGET_LABEL[take.target]}</span>
            {speakerDisplay(take, voices)} ・ seed {take.seed ?? "—"}
            {take.duration !== null && ` ・ ${take.duration.toFixed(1)} 秒`}
            {take.note && ` ・ ${take.note.slice(0, 20)}`}
          </span>
        </button>
        <button
          className={`star${take.starred ? " on" : ""}`}
          aria-pressed={take.starred}
          aria-label={take.starred ? "星を外す" : "星を付ける"}
          title={synced ? (take.starred ? "星を外す" : "星を付ける") : "保存が済むと星を付けられます"}
          disabled={!synced}
          onClick={() => void g.toggleStar(take.id)}
        >
          {take.starred ? "★" : "☆"}
        </button>
      </div>
      {take.sync === "saving" && <div className="take-sync">文書に保存中…（その間も再生できます）</div>}
      {take.sync === "failed" && (
        <div className="take-sync failed" role="alert">
          保存できませんでした
          <button className="link" onClick={() => void g.retrySave(take.id)} title={take.syncError}>
            再送
          </button>
          <span className="dim">{take.syncError}</span>
        </div>
      )}
      {open && (
        <div className="take-detail">
          <TakeDiff take={take} />
          <label className="take-note">
            <span className="field-label">メモ</span>
            <textarea
              rows={2}
              value={note}
              placeholder="聞いた感想など"
              disabled={!synced}
              onChange={(e) => setNote(e.target.value)}
              onBlur={() => void g.setNote(take.id, note)}
            />
          </label>
          <div className="take-actions">
            <button className={`btn${slot === "A" ? " primary" : ""}`} onClick={() => g.setCompare("a", take.id)} title="聞き比べの A にする">
              A にする
            </button>
            <button className={`btn${slot === "B" ? " primary" : ""}`} onClick={() => g.setCompare("b", take.id)} title="聞き比べの B にする">
              B にする
            </button>
            <button className="btn" onClick={() => void g.downloadTake(take.id)} title="WAV を保存">
              WAV
            </button>
            {take.target === "full" && (
              <button
                className="btn"
                title="エディターの本文を、このテイクに送った本文に置き換える（Ctrl+Z で戻せます）"
                onClick={() => setRestored(replaceEditorText(take.sent))}
              >
                {restored ? "戻しました" : "本文をエディターに戻す"}
              </button>
            )}
            <button
              className="btn"
              onClick={() => setVoiceOpen(true)}
              disabled={!synced}
              title={synced ? "参照音声にすると、長文でも声色がそろいます" : "保存が済むと登録できます"}
            >
              このテイクを声として登録
            </button>
            <button className="btn danger" onClick={() => g.requestDelete(take.id)} disabled={take.sync === "saving"}>
              削除
            </button>
          </div>
        </div>
      )}
      {voiceOpen && <VoiceDialog take={take} onClose={() => setVoiceOpen(false)} />}
    </li>
  );
}

function CompareBar() {
  const compare = useGeneration((s) => s.compare);
  const takes = useGeneration((s) => s.takes);
  const abPlaying = useGeneration((s) => s.abPlaying);
  const loadingId = useGeneration((s) => s.loadingTakeId);
  const g = useGeneration.getState();
  if (!compare.a && !compare.b) return null;
  const label = (id: string | null) => takes.find((t) => t.id === id)?.preview || "未選択";
  const ready = !!compare.a && !!compare.b;
  const slot = (which: "A" | "B", id: string | null) => (
    <div className={`ab-slot${abPlaying === which ? " on" : ""}`}>
      <button
        className={`btn ab-play ab-${which}`}
        disabled={!id}
        aria-pressed={abPlaying === which}
        onClick={() => void g.playAB(which)}
        title={`${which} を再生。もう一方を再生中に押すと、同じ位置から切り替わります`}
      >
        {loadingId === id && id ? <span className="spinner" /> : abPlaying === which ? "■" : "▶"} {which}
      </button>
      <span className="ab-label">{label(id)}</span>
      <button className="link" onClick={() => g.setCompare(which === "A" ? "a" : "b", id)} disabled={!id} aria-label={`${which} を外す`}>
        ×
      </button>
    </div>
  );
  return (
    <div className="ab-bar" role="group" aria-label="聞き比べ">
      <div className="ab-title">
        聞き比べ <span className="dim">{ready ? "再生中に A / B を押すと同じ位置から続きます" : "もう 1 つ選んでください（詳細の「A にする」「B にする」）"}</span>
      </div>
      {slot("A", compare.a)}
      {slot("B", compare.b)}
    </div>
  );
}

export function TakesList() {
  const takes = useGeneration((s) => s.takes);
  const loading = useGeneration((s) => s.takesLoading);
  const loadError = useGeneration((s) => s.takesError);
  const onlyStarred = useGeneration((s) => s.onlyStarred);
  const setOnlyStarred = useGeneration((s) => s.setOnlyStarred);
  const shown = onlyStarred ? takes.filter((t) => t.starred) : takes;
  const starCount = takes.filter((t) => t.starred).length;
  return (
    <section className="takes">
      <div className="takes-head">
        <h3>
          テイク <span className="dim">（{onlyStarred ? `${shown.length} / ` : ""}{takes.length} 件・文書に保存されます）</span>
        </h3>
        <button className={`chip-toggle${onlyStarred ? " on" : ""}`} aria-pressed={onlyStarred} onClick={() => setOnlyStarred(!onlyStarred)} title="星付きのテイクだけを表示">
          ★ だけ{starCount > 0 && ` (${starCount})`}
        </button>
      </div>
      <CompareBar />
      {loading && (
        <p className="dim">
          <span className="spinner" /> 読み込み中…
        </p>
      )}
      {loadError && <div className="error">テイクを読み込めませんでした：{loadError}</div>}
      {!loading && shown.length === 0 ? (
        <p className="dim">{onlyStarred ? "星付きのテイクはありません。" : "まだありません。生成するとここに並びます。"}</p>
      ) : (
        <ul>
          {shown.map((t) => (
            <TakeRow key={t.key} take={t} />
          ))}
        </ul>
      )}
    </section>
  );
}
