import { useEffect, useState } from "react";
import { ApiError, api, type VoiceDetail } from "../api";
import { NAME_MAX, NOTE_MAX } from "./voiceId";
import { useGeneration } from "../store/generation";
import { useSettings } from "../store/settings";
import { useToast } from "../store/toast";

/** 選んだ声の詳細（メモ・由来）と削除。 */
export function VoiceInfo({ voice }: { voice: VoiceDetail }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(voice.name);
  const [note, setNote] = useState(voice.note);
  useEffect(() => {
    setEditing(false);
    setConfirming(false);
    setName(voice.name);
    setNote(voice.note);
  }, [voice.id, voice.name, voice.note]);
  if (voice.id === "none") return null;
  const src = voice.source;

  const save = async () => {
    setBusy(true);
    try {
      await api.patchVoice(voice.id, { name: name.trim(), note: note.trim() });
      await useGeneration.getState().refreshVoices();
      setEditing(false);
    } catch (e) {
      useToast.getState().push({ message: `名前を変えられませんでした：${e instanceof Error ? e.message : String(e)}`, ttl: 7000 });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await api.deleteVoice(voice.id);
      useSettings.getState().set({ voiceId: "" });
      await useGeneration.getState().refreshVoices();
      useToast.getState().push({ message: `声「${voice.id}」を削除しました` });
    } catch (e) {
      const msg = e instanceof ApiError && e.code === "voice_not_deletable" ? e.message : `声を削除できませんでした：${e instanceof Error ? e.message : String(e)}`;
      useToast.getState().push({ message: msg, ttl: 9000 });
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <div className="voice-info" aria-label="選んだ声の詳細">
      {editing ? (
        <div className="voice-edit">
          <label className="field">
            <span className="field-label">名前</span>
            <input className="voice-edit-name" type="text" value={name} maxLength={NAME_MAX} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="field">
            <span className="field-label">メモ</span>
            <textarea rows={2} value={note} maxLength={NOTE_MAX} onChange={(e) => setNote(e.target.value)} />
          </label>
          <span className="voice-confirm-btns">
            <button type="button" className="btn" onClick={() => setEditing(false)}>
              やめる
            </button>
            <button type="button" className="btn primary voice-edit-save" disabled={busy} onClick={() => void save()}>
              保存
            </button>
          </span>
        </div>
      ) : (
        <>
          {voice.name && <div className="voice-info-name">{voice.name}</div>}
          {voice.note && <div className="voice-info-note">{voice.note}</div>}
        </>
      )}
      {src && (
        <div className="dim voice-info-src">
          テイクから登録{src.seed !== null && `（seed ${src.seed}）`}
          {src.voice_caption && <div>キャプション：{src.voice_caption}</div>}
          {src.style_caption && <div>Style：{src.style_caption}</div>}
          {src.text && <div className="voice-info-text">本文：{src.text}</div>}
        </div>
      )}
      {!voice.note && !voice.name && !src && !editing && <div className="dim">メモはありません。</div>}
      {!editing && !confirming && voice.registered_at && (
        <button type="button" className="btn voice-rename" onClick={() => setEditing(true)}>
          名前を変える
        </button>
      )}
      {confirming ? (
        <span className="voice-confirm-btns" role="alertdialog" aria-label="声の削除の確認">
          声「{voice.id}」を TTS サーバーから消します。
          <button type="button" className="btn" onClick={() => setConfirming(false)}>
            やめる
          </button>
          <button type="button" className="btn danger" disabled={busy} onClick={() => void remove()}>
            削除する
          </button>
        </span>
      ) : (
        <button type="button" className="btn" onClick={() => setConfirming(true)} aria-label={`声「${voice.id}」を削除`}>
          削除
        </button>
      )}
    </div>
  );
}
