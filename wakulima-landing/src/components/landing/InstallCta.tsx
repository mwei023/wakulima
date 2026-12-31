import { useEffect, useState } from "react";

type InstallEvent = Event & { prompt: () => Promise<void> };

// Shows only when the browser allows installing (needs a PWA manifest).
export default function InstallCta() {
  const [evt, setEvt] = useState<InstallEvent | null>(null);

  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setEvt(e as InstallEvent);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    return () => window.removeEventListener("beforeinstallprompt", onPrompt);
  }, []);

  if (!evt) return null;
  return (
    <section className="wa-wrap">
      <h2>Keep us on your phone</h2>
      <button className="wa-btn" onClick={async () => { await evt.prompt(); setEvt(null); }}>
        Install app
      </button>
    </section>
  );
}
