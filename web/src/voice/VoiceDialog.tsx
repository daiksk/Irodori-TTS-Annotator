import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, api } from "../api";
import type { Take } from "../generation/takeModel";
import { useDocument } from "../store/document";
import { useGeneration } from "../store/generation";
import { useSettings } from "../store/settings";
import { useToast } from "../store/toast";
import { NAME_MAX, NOTE_MAX, audioFileDuration, autoVoiceId, checkVoiceId, idFromName, nameFromFilename, referenceAdvice, speakerDisplay } from "./voiceId";

/** 声を登録するダイアログ。take があればそのテイクから、なければ音声ファイルから。
 *  主な入力は「名前」（日本語可）。ID は自動で作り、「詳細」を開けば変えられる。 */
export function VoiceDialog({ take, onClose }: { take?: Take; onClose: () => void }) {
  const voices = useGeneration((g) => g.voices);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  /** 手で入れた ID。null なら自動（名前が規則に合えば名前、合わなければ voice_日付_乱数） */
  const [manualId, setManualId] = useState<string | null>(null);
  const [note, setNote] = useState(() => (take?.speakerSpec.type === "caption" ? take.speakerSpec.voice_caption.slice(0, NOTE_MAX) : ""));
  const [duration, setDuration] = useState<number | null>(take?.duration ?? null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const fallbackId = useRef(autoVoiceId());
  const pickSeq = useRef(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  useEffect(() => {
    if (take) nameRef.current?.focus();
  }, [take]);

  const pick = async (f: File | null) => {
    const seq = ++pickSeq.current;
    setFile(f);
    setError(null);
    setDuration(null);
    setConfirming(false);
    if (!f) return;
    if (!nameTouched) setName(nameFromFilename(f.name));
    const sec = await audioFileDuration(f);
    if (seq === pickSeq.current) setDuration(sec); // 選び直した後に古い結果で上書きしない
  };

  const isAuto = manualId === null;
  const effectiveId = isAuto ? (idFromName(name) ?? fallbackId.current) : manualId.trim();
  const idError = isAuto ? null : manualId.trim() === "" ? "声の ID を入れてください" : checkVoiceId(manualId.trim());
  const exists = useMemo(() => voices.some((v) => v.id === effectiveId), [voices, effectiveId]);
  const advice = referenceAdvice(duration);
  const synced = !take || take.sync === "synced";
  const ready = !busy && !idError && (take ? synced : !!file) && note.length <= NOTE_MAX && Array.from(name).length <= NAME_MAX;

  const submit = async (replace: boolean) => {
    if (!ready) return;
    let id = effectiveId;
    if (isAuto) {
      // 自動で作った ID は、重なったら作り直す（置き換えはしない）
      while (voices.some((v) => v.id === id)) id = autoVoiceId();
    } else if (exists && !replace) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const body = { voice_id: id, name: name.trim(), note: note.trim(), replace: !isAuto && replace };
          if (take) {
            const docId = useDocument.getState().docId;
            if (!docId) throw new ApiError("no_doc", "文書がまだ保存されていません", 0);
            await api.registerTakeVoice(docId, take.id, body);
          } else if (file) {
            await api.registerVoice(file, file.name, body);
          }
          break;
        } catch (e) {
          if (isAuto && attempt < 3 && e instanceof ApiError && e.code === "voice_exists") {
            id = autoVoiceId(); // 一覧になかった同じ ID（フォルダーに直接置かれた声など）
            continue;
          }
          throw e;
        }
      }
      await useGeneration.getState().refreshVoices();
      useSettings.getState().set({ speakerKind: "voice", voiceId: id });
      useToast.getState().push({ message: `声「${name.trim() || id}」を登録し、話者にしました` });
      onClose();
    } catch (e) {
      if (e instanceof ApiError && e.code === "voice_exists" && !replace) {
        void useGeneration.getState().refreshVoices();
        setConfirming(true);
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setBusy(false);
    }
  };

  // シート（transform あり）の中でも画面全体に出るよう、body に描く
  return createPortal(
    <div className="modal-back" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="modal voice-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={take ? "このテイクを声として登録" : "声を登録"}
        onSubmit={(e) => {
          e.preventDefault();
          void submit(false);
        }}
      >
        <div className="modal-head">
          <h2>{take ? "このテイクを声として登録" : "声を登録"}</h2>
          <button type="button" className="btn" onClick={onClose}>
            閉じる
          </button>
        </div>
        <p className="dim voice-lead">
          {take ? "参照音声にすると、長文でも声色がそろいます。" : "音声ファイルを TTS サーバーに登録して、参照音声として使います。"}
        </p>

        {take ? (
          <div className="voice-take">
            <span className="field-label">登録するテイク</span>
            <div>
              {take.preview || "（本文なし）"}
              <span className="dim">
                {" "}
                ・ {speakerDisplay(take, voices)}
                {take.duration !== null && ` ・ ${take.duration.toFixed(1)} 秒`}
              </span>
            </div>
            {!synced && <div className="dim">文書への保存が済むと登録できます。</div>}
          </div>
        ) : (
          <label className="field">
            <span className="field-label">音声ファイル</span>
            <input type="file" accept="audio/*" onChange={(e) => void pick(e.target.files?.[0] ?? null)} />
          </label>
        )}
        {advice && (
          <div className="voice-advice" role="status">
            {advice}
          </div>
        )}

        <label className="field">
          <span className="field-label">名前</span>
          <input
            ref={nameRef}
            className="voice-name"
            type="text"
            value={name}
            maxLength={NAME_MAX}
            placeholder="例：ひなた"
            onChange={(e) => {
              setName(e.target.value);
              setNameTouched(true);
              setConfirming(false);
            }}
          />
        </label>

        <details className="voice-id-details">
          <summary>
            詳細：ID <code>{effectiveId}</code>
            {isAuto ? "（自動）" : ""}
          </summary>
          <label className="field">
            <span className="field-label">声の ID</span>
            <input
              className="voice-id"
              type="text"
              value={manualId ?? effectiveId}
              maxLength={80}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={!!idError}
              aria-describedby="voice-id-msg"
              onChange={(e) => {
                setManualId(e.target.value);
                setConfirming(false);
              }}
            />
          </label>
          <div id="voice-id-msg" className={`voice-id-msg${idError ? " bad" : ""}`} role="status">
            {idError ??
              (isAuto
                ? "自動で作った ID です。名前が半角の英数字・_・- だけならその名前、それ以外は voice_日付_乱数になります。"
                : exists
                  ? "同じ ID の声があります（登録すると置き換えるか確認します）"
                  : "半角の英数字・_・- が使えます（64 文字まで）")}
          </div>
          {!isAuto && (
            <button type="button" className="link" onClick={() => setManualId(null)}>
              自動に戻す
            </button>
          )}
        </details>

        <label className="field">
          <span className="field-label">メモ（任意）</span>
          <textarea rows={2} value={note} maxLength={NOTE_MAX} placeholder="例：落ち着いた女性" onChange={(e) => setNote(e.target.value)} />
        </label>

        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        {confirming ? (
          <div className="voice-confirm" role="alertdialog" aria-label="置き換えの確認">
            ID「{effectiveId}」の声はすでにあります。置き換えますか？
            <span className="voice-confirm-btns">
              <button type="button" className="btn" onClick={() => setConfirming(false)}>
                やめる
              </button>
              <button type="button" className="btn danger" disabled={busy} onClick={() => void submit(true)}>
                置き換えて登録
              </button>
            </span>
          </div>
        ) : (
          <div className="voice-actions">
            <button type="submit" className="btn primary" disabled={!ready}>
              {busy ? <span className="spinner" /> : null} 登録
            </button>
          </div>
        )}
      </form>
    </div>,
    document.body,
  );
}
