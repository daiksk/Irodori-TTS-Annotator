import { useCallback, useEffect, useRef, useState } from "react";
import { useDoc } from "../store/doc";
import { STREAM_THRESHOLD, useGeneration } from "../store/generation";
import { useSettings } from "../store/settings";
import { api, isMock } from "../api";
import { Field, NullableNumber, Segmented } from "./fields";
import { launchView, useNow } from "./launch";
import { TakesList } from "./TakesList";
import { VoiceDialog } from "../voice/VoiceDialog";
import { VoiceInfo } from "../voice/VoiceInfo";
import { voiceLabel } from "../voice/voiceId";

function LaunchLog() {
  const [lines, setLines] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLPreElement>(null);
  const load = useCallback(async () => {
    try {
      setLines(await api.ttsLaunchLog(200));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines]);
  return (
    <div className="launch-log">
      <pre ref={ref} tabIndex={0} aria-label="TTS サーバーのログ（末尾 200 行）">
        {error ?? (lines === null ? "読み込み中…" : lines.length ? lines.join("\n") : "（ログはまだありません）")}
      </pre>
      <button type="button" className="link" onClick={() => void load()}>
        取り直す
      </button>
    </div>
  );
}

function LaunchControls() {
  const launch = useGeneration((s) => s.launch);
  const reachable = useGeneration((s) => s.server.reachable);
  const launchError = useGeneration((s) => s.launchError);
  const start = useGeneration((s) => s.startServer);
  const stop = useGeneration((s) => s.stopServer);
  const [confirming, setConfirming] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const now = useNow(launch?.state === "starting");
  const view = launchView(launch, reachable, now);
  useEffect(() => {
    if (!view.canStop) setConfirming(false);
  }, [view.canStop]);
  if (!launch) return null;

  return (
    <div className="launch" data-launch={launch.state}>
      {view.starting && (
        <div className="launch-progress" role="status">
          <span className="spinner" /> モデルを読み込んでいます…<span className="launch-elapsed">{view.elapsed} 秒</span>
        </div>
      )}
      {launch.state === "stopping" && (
        <div className="launch-progress" role="status">
          <span className="spinner" /> 停止しています…
        </div>
      )}
      {view.canStart && (
        <button type="button" className="btn launch-start" onClick={() => void start()}>
          TTS サーバーを起動
        </button>
      )}
      {view.canStop && !confirming && (
        <button type="button" className="link launch-stop" onClick={() => setConfirming(true)}>
          停止
        </button>
      )}
      {view.canStop && confirming && (
        <span className="launch-confirm" role="alertdialog" aria-label="停止の確認">
          生成中のものは失われます。止めますか？
          <button type="button" className="btn small" onClick={() => setConfirming(false)}>
            やめる
          </button>
          <button
            type="button"
            className="btn danger small"
            onClick={() => {
              setConfirming(false);
              void stop();
            }}
          >
            止める
          </button>
        </span>
      )}
      {view.idleNote && <p className="launch-note">{view.idleNote}</p>}
      {launch.state === "failed" && (
        <div className="launch-failed" role="alert">
          <p>起動に失敗しました：{launch.message ?? "理由は分かりません"}</p>
          <button type="button" className="link" onClick={() => setShowLog((v) => !v)}>
            {showLog ? "ログを閉じる" : "ログを見る"}
          </button>
          {showLog && <LaunchLog />}
        </div>
      )}
      {launchError && <p className="server-hint">{launchError}</p>}
    </div>
  );
}

function ServerStatus() {
  const server = useGeneration((s) => s.server);
  const launch = useGeneration((s) => s.launch);
  const refresh = useGeneration((s) => s.refreshServer);
  const refreshLaunch = useGeneration((s) => s.refreshLaunch);
  const refreshAll = useCallback(() => {
    void refresh();
    void refreshLaunch();
  }, [refresh, refreshLaunch]);
  useEffect(() => {
    refreshAll();
    const t = setInterval(refreshAll, 15000);
    return () => clearInterval(t);
  }, [refreshAll]);
  // 起動中・停止中は 2 秒おきに状態を見る
  const transitioning = launch?.state === "starting" || launch?.state === "stopping";
  useEffect(() => {
    if (!transitioning) return;
    const t = setInterval(() => void refreshLaunch(), 2000);
    return () => clearInterval(t);
  }, [transitioning, refreshLaunch]);

  const state = server.reachable === null ? "checking" : server.reachable ? "ok" : "down";
  return (
    <div className={`server server-${state}`}>
      <span className="dot" />
      <span className="server-text">
        {state === "checking" && "TTS サーバーを確認中…"}
        {state === "ok" && `TTS サーバーに接続済み${isMock ? "（モック）" : ""}`}
        {state === "down" && (launch?.state === "starting" ? "TTS サーバーを起動しています" : "TTS サーバーに届きません")}
      </span>
      <button type="button" className="link" onClick={refreshAll} title="状態を取り直す">
        再確認
      </button>
      {state === "down" && launch?.state !== "starting" && (
        <p className="server-hint">
          {server.message ?? "Irodori-TTS-Server（127.0.0.1:8088）が起動しているか確認してください。"} 生成ボタンは押せません。
        </p>
      )}
      <LaunchControls />
    </div>
  );
}

function Settings() {
  const s = useSettings();
  const voices = useGeneration((g) => g.voices);
  const lastSeed = useGeneration((g) => g.lastSeed);
  const [registering, setRegistering] = useState(false);
  const current = voices.find((v) => v.id === s.voiceId);
  return (
    <details className="settings" open>
      <summary>話者と生成の設定</summary>
      <div className="settings-body">
        <Segmented
          label="話者"
          value={s.speakerKind}
          onChange={(speakerKind) => s.set({ speakerKind })}
          options={[
            { value: "default", label: "サーバーの既定" },
            { value: "voice", label: "登録済みの声" },
            { value: "caption", label: "Voice キャプション" },
          ]}
        />
        {s.speakerKind === "voice" && (
          <>
            <Field label="声">
              <div className="voice-select-row">
                <select value={s.voiceId} onChange={(e) => s.set({ voiceId: e.target.value })}>
                  <option value="">（選んでください）</option>
                  {voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {voiceLabel(v)}
                    </option>
                  ))}
                  {s.voiceId && !current && <option value={s.voiceId}>{s.voiceId}（一覧にない）</option>}
                </select>
                <button type="button" className="btn" onClick={() => setRegistering(true)} title="音声ファイルを声として登録する">
                  声を登録
                </button>
              </div>
            </Field>
            {current && <VoiceInfo voice={current} />}
            {registering && <VoiceDialog onClose={() => setRegistering(false)} />}
          </>
        )}
        {s.speakerKind === "caption" && (
          <Field label="Voice キャプション" hint="声質の記述。256 トークンまで">
            <textarea
              rows={2}
              value={s.voiceCaption}
              placeholder="例：落ち着いた若い女性の声"
              onChange={(e) => s.set({ voiceCaption: e.target.value })}
            />
          </Field>
        )}
        <Field label="Style キャプション" hint="話し方の記述。256 トークンまで">
          <input type="text" value={s.styleCaption} placeholder="任意" onChange={(e) => s.set({ styleCaption: e.target.value })} />
        </Field>

        <div className="field">
          <span className="field-label">seed</span>
          <div className="seed-row">
            <Segmented
              label="seed"
              value={s.seedMode}
              onChange={(seedMode) => s.set({ seedMode })}
              options={[
                { value: "random", label: "ランダム" },
                { value: "fixed", label: "固定" },
              ]}
            />
            {s.seedMode === "fixed" && (
              <input
                className="num"
                type="number"
                value={s.seed}
                step={1}
                min={0}
                onChange={(e) => s.set({ seed: Math.max(0, Math.round(Number(e.target.value) || 0)) })}
              />
            )}
          </div>
          {lastSeed !== null && (
            <div className="seed-last">
              直近の seed <b>{lastSeed}</b>
              {(s.seedMode !== "fixed" || s.seed !== lastSeed) && (
                <button type="button" className="link" onClick={() => s.set({ seedMode: "fixed", seed: lastSeed })}>
                  固定にする
                </button>
              )}
            </div>
          )}
        </div>

        <div className="grid3">
          <Field label="cfg_scale_tag" hint="タグへの追従の強さ">
            <NullableNumber value={s.cfgScaleTag} onChange={(v) => s.set({ cfgScaleTag: v })} step={0.5} min={0} max={20} />
          </Field>
          <Field label="ステップ数">
            <NullableNumber value={s.numSteps} onChange={(v) => s.set({ numSteps: v })} step={1} min={1} max={200} integer />
          </Field>
          <Field label="速度">
            <NullableNumber value={s.speed} onChange={(v) => s.set({ speed: v })} step={0.1} min={0.25} max={4} />
          </Field>
        </div>
      </div>
    </details>
  );
}

export function GenerateTab() {
  const phase = useGeneration((s) => s.phase);
  const playing = useGeneration((s) => s.playing);
  const error = useGeneration((s) => s.error);
  const last = useGeneration((s) => s.last);
  const server = useGeneration((s) => s.server);
  const generate = useGeneration((s) => s.generate);
  const stop = useGeneration((s) => s.stop);
  const hasSelection = useDoc((s) => s.sel.from !== s.sel.to);
  const hasText = useDoc((s) => s.text.trim().length > 0);

  const busy = phase === "generating";
  const blocked = busy || server.reachable !== true;
  const why = server.reachable !== true ? "TTS サーバーに届いていません" : busy ? "生成中です" : undefined;

  return (
    <div className="gen">
      <ServerStatus />

      <div className="gen-actions">
        {(busy || playing) && (
          <button className="btn danger" onClick={stop} title={busy ? "生成を中断して再生を止める" : "再生を止める"}>
            停止
          </button>
        )}
        <button className="btn" disabled={blocked || !hasText} title={why ?? "カーソルのある文を生成（選択があれば選択範囲）"} onClick={() => void generate("cursor")}>
          カーソルの文<kbd>Ctrl+Enter</kbd>
        </button>
        <button className="btn" disabled={blocked || !hasSelection} title={why ?? "選択範囲だけを生成"} onClick={() => void generate("selection")}>
          選択範囲
        </button>
        <button className="btn primary" disabled={blocked || !hasText} title={why ?? `全文を生成（${STREAM_THRESHOLD} 字を超えるときはストリームで順に再生）`} onClick={() => void generate("full")}>
          全文を生成
        </button>
      </div>

      {busy && (
        <div className="progress" role="status">
          <span className="spinner" /> 生成中…
        </div>
      )}
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}

      {last && (
        <details className="last">
          <summary>
            直近の送信{last.streamed ? "（ストリーム）" : ""}
            {last.carried ? <span className="carried"> ・足したもの：{last.carried}</span> : <span className="dim"> ・足したものなし</span>}
          </summary>
          <pre>{last.sent}</pre>
        </details>
      )}

      <Settings />
      <TakesList />
    </div>
  );
}
