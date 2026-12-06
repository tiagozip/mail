async function fetchScore(env, text) {
  if (!env.SPAMTON_URL || !env.SPAMTON_TOKEN) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(env.SPAMTON_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${env.SPAMTON_TOKEN}`, "content-type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({ text }),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function classifySpam(env, { from, subject, text }) {
  const body = String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 4000);
  const data = await fetchScore(env, `From: ${from}\nSubject: ${subject}\n\n${body}`);
  if (typeof data?.spam !== "number") return null;
  return { spam: data.spam >= 0.5, score: data.spam, reason: "spamton", via: "spamton" };
}
