import { Button } from "@cloudflare/kumo";
import { X } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { api } from "../api.js";

export function PqBanner({ user, setUser }) {
  const [open, setOpen] = useState(user.settings?.pqNotice === "new");

  const pending = user.settings?.pqNotice === "new";
  useEffect(() => {
    if (pending) setOpen(true);
  }, [pending]);

  useEffect(() => {
    const onMigrated = () => setOpen(true);
    window.addEventListener("em-pq-migrated", onMigrated);
    return () => window.removeEventListener("em-pq-migrated", onMigrated);
  }, []);

  async function dismiss() {
    setOpen(false);
    try {
      const d = await api.me();
      const saved = await api.saveSettings({
        displayName: d.user.displayName,
        signature: d.user.signature,
        settings: { ...d.user.settings, pqNotice: "seen" },
      });
      if (saved?.user) setUser(saved.user);
    } catch {}
  }

  if (!open) return null;
  return (
    <div className="em-pqbanner" role="status">
      <span className="em-pqbanner-text">
        We've migrated your email encryption to post-quantum. Your existing mail opens as before.
      </span>
      <Button
        size="sm"
        variant="ghost"
        shape="square"
        aria-label="Dismiss"
        icon={X}
        onClick={dismiss}
      />
    </div>
  );
}
