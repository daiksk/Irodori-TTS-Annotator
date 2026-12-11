import { describe, expect, it } from "vitest";
import type { TtsLaunch } from "../api";
import { launchView } from "./launch";

const base: TtsLaunch = {
  state: "stopped",
  managed: false,
  pid: null,
  started_at: null,
  ready_at: null,
  message: null,
  idle_stop_minutes: 0,
};

describe("launchView", () => {
  it("設定がなければ何も出さない", () => {
    expect(launchView(null, false, 0)).toMatchObject({ canStart: false, canStop: false, starting: false });
  });
  it("届かず止まっていれば起動できる。確認中や接続済みでは出さない", () => {
    expect(launchView(base, false, 0).canStart).toBe(true);
    expect(launchView(base, null, 0).canStart).toBe(false);
    expect(launchView(base, true, 0).canStart).toBe(false);
    expect(launchView({ ...base, state: "failed", message: "x" }, false, 0).canStart).toBe(true);
  });
  it("起動中は経過秒数", () => {
    const started = Date.parse("2026-01-01T00:00:00Z");
    const v = launchView({ ...base, state: "starting", managed: true, started_at: "2026-01-01T00:00:00Z" }, false, started + 12_900);
    expect(v).toMatchObject({ starting: true, elapsed: 12, canStart: false });
  });
  it("停止できるのは本アプリが起動して動いているものだけ。使っていない時間の表示", () => {
    const running = { ...base, state: "running" as const, managed: true, idle_stop_minutes: 10 };
    expect(launchView(running, true, 0)).toMatchObject({ canStop: true, idleNote: "使っていないと 10 分で止まります" });
    expect(launchView({ ...running, managed: false, state: "external" }, true, 0).canStop).toBe(false);
    expect(launchView({ ...running, idle_stop_minutes: 0 }, true, 0).idleNote).toBeNull();
  });
});
