import { useEffect, useState } from "react";
import type { TtsLaunch } from "../api";

export interface LaunchView {
  /** 「起動」ボタンを出す */
  canStart: boolean;
  /** 「停止」ボタンを出す（本アプリが起動したもので、動いているとき） */
  canStop: boolean;
  starting: boolean;
  /** 起動してからの秒数 */
  elapsed: number;
  idleNote: string | null;
}

/** 起動・停止の状態と TTS への到達性から、生成パネルに何を出すかを決める。 */
export function launchView(launch: TtsLaunch | null, reachable: boolean | null, now: number): LaunchView {
  const none: LaunchView = { canStart: false, canStop: false, starting: false, elapsed: 0, idleNote: null };
  if (!launch) return none;
  const startable = reachable === false && (launch.state === "stopped" || launch.state === "failed");
  const starting = launch.state === "starting";
  const started = launch.started_at ? Date.parse(launch.started_at) : NaN;
  const running = launch.state === "running" && launch.managed;
  return {
    canStart: startable,
    canStop: running,
    starting,
    elapsed: starting && Number.isFinite(started) ? Math.max(0, Math.floor((now - started) / 1000)) : 0,
    idleNote: running && launch.idle_stop_minutes > 0 ? `使っていないと ${launch.idle_stop_minutes} 分で止まります` : null,
  };
}

/** 有効なあいだ 1 秒ごとに更新される現在時刻（ms）。 */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}
