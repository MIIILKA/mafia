import { useEffect, useState } from "react";
import "./Timer.scss";

export default function Timer({ endsAt, isPaused }) {
  const [remaining, setRemaining] = useState(getRemaining(endsAt));

  useEffect(() => {
    setRemaining(getRemaining(endsAt));
    if (!endsAt || isPaused) return;

    const interval = setInterval(() => {
      setRemaining(getRemaining(endsAt));
    }, 1000);

    return () => clearInterval(interval);
  }, [endsAt, isPaused]);

  if (!endsAt) return null;

  const seconds = Math.max(0, Math.ceil(remaining / 1000));
  const isLow = !isPaused && seconds <= 10;

  return (
      <div className={`timer ${isLow ? "timer--low" : ""} ${isPaused ? "timer--paused" : ""}`}>
        <span className="timer__value">{isPaused ? `⏸ ${seconds}s` : `${seconds}s`}</span>
      </div>
  );
}

function getRemaining(endsAt) {
  if (!endsAt) return 0;
  return endsAt - Date.now();
}