import { useEffect, useRef } from "react";

const WHEEL_DURATION = 180;

export function useResultsScroll() {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = listRef.current;
    if (!element) return;
    const list = element;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let target = list.scrollTop;
    let lastApplied = target;
    let precisionWheelUntil = 0;

    function stop() {
      window.cancelAnimationFrame(frame);
      frame = 0;
      target = list.scrollTop;
    }

    function onWheel(event: WheelEvent) {
      const unit = event.deltaMode;
      const delta = event.deltaY;
      const size = Math.abs(delta);
      const now = performance.now();
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey ||
          event.deltaX || !size || reduceMotion.matches || !event.cancelable) return;

      // Preserve small, high-resolution trackpad input and its native momentum.
      const wheelNotch = size >= 48 && Number.isInteger(size) && (size % 100 === 0 || size % 120 === 0);
      if (unit === WheelEvent.DOM_DELTA_PIXEL && !wheelNotch) {
        precisionWheelUntil = now + 120;
        stop();
        return;
      }
      if (unit === WheelEvent.DOM_DELTA_PIXEL && now < precisionWheelUntil) return;

      const max = list.scrollHeight - list.clientHeight;
      if (max <= 0) return;
      const from = list.scrollTop;
      const distance = unit === WheelEvent.DOM_DELTA_LINE ? delta * 20 :
        unit === WheelEvent.DOM_DELTA_PAGE ? delta * list.clientHeight : delta;
      const base = frame && Math.sign(target - from) === Math.sign(distance) ? target : from;
      const next = Math.max(0, Math.min(max, base + distance));
      if (!frame && next === from) return;

      event.preventDefault();
      window.cancelAnimationFrame(frame);
      target = next;
      lastApplied = from;
      function scroll(time: number) {
        // Native scrollbar or keyboard input takes over immediately.
        if (Math.abs(list.scrollTop - lastApplied) > 1) {
          stop();
          return;
        }
        const progress = Math.max(0, Math.min(1, (time - now) / WHEEL_DURATION));
        list.scrollTop = from + (target - from) * (1 - (1 - progress) ** 3);
        lastApplied = list.scrollTop;
        frame = progress < 1 ? window.requestAnimationFrame(scroll) : 0;
      }
      frame = window.requestAnimationFrame(scroll);
    }

    list.addEventListener("wheel", onWheel, { passive: false });
    list.addEventListener("pointerdown", stop);
    list.addEventListener("keydown", stop);
    reduceMotion.addEventListener("change", stop);
    return () => {
      window.cancelAnimationFrame(frame);
      list.removeEventListener("wheel", onWheel);
      list.removeEventListener("pointerdown", stop);
      list.removeEventListener("keydown", stop);
      reduceMotion.removeEventListener("change", stop);
    };
  }, []);

  return listRef;
}
