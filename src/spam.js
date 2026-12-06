import topDomains from "./top-domains.txt";

const OPEN_SENDERS = new Set([
  "gmail.com",
  "googlemail.com",
  "google.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "onmicrosoft.com",
  "microsoft.com",
  "sharepoint.com",
  "yahoo.com",
  "ymail.com",
  "aol.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "gmx.com",
  "gmx.net",
  "gmx.de",
  "web.de",
  "mail.ru",
  "yandex.ru",
  "yandex.com",
  "qq.com",
  "163.com",
  "126.com",
  "zoho.com",
  "tutanota.com",
  "tuta.io",
  "fastmail.com",
  "mail.com",
  "sendgrid.net",
  "mailchimp.com",
  "mcsv.net",
  "amazonses.com",
  "mailgun.org",
  "sparkpostmail.com",
  "paypal.com",
  "intuit.com",
  "docusign.net",
  "docusign.com",
  "dropbox.com",
  "wetransfer.com",
  "firebaseapp.com",
  "web.app",
  "github.io",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "workers.dev",
  "blogspot.com",
  "wordpress.com",
  "wixsite.com",
  "weebly.com",
  "squarespace.com",
  "canva.com",
  "linktr.ee",
  "typeform.com",
  "jotform.com",
  "hubspot.com",
  "salesforce.com",
  "force.com",
]);

let top;

export function isTopDomain(domain) {
  top ??= new Set(topDomains.split("\n"));
  const labels = String(domain || "")
    .toLowerCase()
    .split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const d = labels.slice(i).join(".");
    if (OPEN_SENDERS.has(d)) return false;
    if (top.has(d)) return true;
  }
  return false;
}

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
