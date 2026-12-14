import { useCallback, useEffect, useRef, useState } from "react";

export function useToast(durationMs = 3500) {
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const showToast = useCallback(
    (msg: string) => {
      setToastMsg(msg);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setToastMsg(null);
        timerRef.current = null;
      }, durationMs);
    },
    [durationMs],
  );

  return { toastMsg, showToast };
}
