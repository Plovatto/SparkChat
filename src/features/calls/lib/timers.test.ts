import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cancelInterval, cancelTimeout, settleWithin, sleep, takeTimed } from "./timers";

describe("call timers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("cancels a pending timeout and returns null", () => {
    const fn = vi.fn();
    const handle: ReturnType<typeof setTimeout> = setTimeout(() => {
      fn();
    }, 100);
    expect(cancelTimeout(handle)).toBeNull();
    expect(cancelTimeout(null)).toBeNull();
    vi.advanceTimersByTime(200);
    expect(fn).not.toHaveBeenCalled();
  });

  it("cancels a running interval and returns null", () => {
    const fn = vi.fn();
    const handle: ReturnType<typeof setInterval> = setInterval(() => {
      fn();
    }, 50);
    vi.advanceTimersByTime(60);
    expect(cancelInterval(handle)).toBeNull();
    expect(cancelInterval(null)).toBeNull();
    vi.advanceTimersByTime(200);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("sleep resolves after the delay", async () => {
    const done = vi.fn();
    void sleep(100).then(done);
    await vi.advanceTimersByTimeAsync(99);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalled();
  });

  it("takeTimed clears the entry timer and removes it from the map", () => {
    const fired = vi.fn();
    const entries = new Map<
      string,
      { timer: ReturnType<typeof setTimeout>; value: number }
    >([
      [
        "a",
        {
          timer: setTimeout(() => {
            fired();
          }, 100),
          value: 1,
        },
      ],
    ]);
    expect(takeTimed(entries, "a")?.value).toBe(1);
    expect(entries.has("a")).toBe(false);
    expect(takeTimed(entries, "a")).toBeUndefined();
    vi.advanceTimersByTime(200);
    expect(fired).not.toHaveBeenCalled();
  });

  it("settles with the promise when it is fast enough and rejects when it never settles", async () => {
    await expect(settleWithin(Promise.resolve("ok"), 100)).resolves.toBe("ok");
    await expect(settleWithin(Promise.reject(new Error("broken")), 100)).rejects.toThrow("broken");

    const pending = settleWithin(new Promise<string>(() => undefined), 100);
    const outcome = expect(pending).rejects.toThrow("Timed out.");
    await vi.advanceTimersByTimeAsync(100);
    await outcome;
  });
});
