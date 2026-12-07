// iw-plain — say what an intrusion-watch page means in everyday words (Neo, 1 Dec 2026: "too technical, I have to ask again")
//
// Every page keeps its original technical text, but BELOW a short plain block:
//   headline (what happened) · what it means · what to do.
// Rules are matched on the page KEY, so alert-snooze, tiering and cooldowns (all key-based) are untouched.
// Fail safe: a key with no rule is returned unchanged — an unknown page is never hidden or softened.
// Already-plain families (resources:*, brain:agent:*) are left alone on purpose.

const h = (host) => host || "a machine";

// [test(key, level), build({ host, key, level, parts }) → { headline, means, todo }]
const RULES = [
  [(k) => k.startsWith("maint:"), ({ host }) => ({
    headline: `Planned work on ${h(host)} (nothing wrong)`,
    means: "Maintenance was announced for this machine, so changes are expected. They are listed below for the record.",
    todo: "Nothing.",
  })],
  [(k) => k.startsWith("silent:"), ({ host }) => ({
    headline: `${h(host)} has stopped reporting in`,
    means: "The watcher on that machine has not checked in. Either the machine is off or lost its network, or its watcher was switched off.",
    todo: "Ask Claude Code to check it. If it is off on purpose, tell me and I will mute this.",
  })],
  [(k) => k.startsWith("login:"), ({ host, level }) => ({
    headline: level === "critical" ? `Unrecognised login on ${h(host)}` : `Login from a new place on ${h(host)}`,
    means: level === "critical"
      ? `Someone signed in to ${h(host)} with a key that is not on our approved list.`
      : `Someone signed in to ${h(host)} with one of our known keys, but from a place we have not seen before.`,
    todo: "If it was you or the team, reply with the 'allow' line shown in the detail below. If it was not, tell Claude Code straight away and it will lock the machine down.",
  })],
  [(k) => k.startsWith("sudo:"), ({ host }) => ({
    headline: `Unexpected admin command on ${h(host)}`,
    means: "Someone ran a command with full admin rights that is not on the expected list.",
    todo: "If it was Claude or a deploy, fine. If you are not sure, ask Claude Code to check.",
  })],
  [(k) => k.startsWith("tsssh:") || /^posture:[^:]+:tsssh$/.test(k) || k.startsWith("tailnet:ssh:"), ({ host }) => ({
    headline: `Remote-login back door is on again (${h(host)})`,
    means: "Tailscale's built-in remote login was switched off everywhere on 25 Sep, because that is how the intruder got in. It is on again.",
    todo: "Tell Claude Code to switch it off and find out who turned it on.",
  })],
  [(k) => k.startsWith("users:"), ({ host }) => ({
    headline: `Login accounts changed on ${h(host)}`,
    means: "Someone added, removed or changed a user account on the machine.",
    todo: "If you did not ask for that, tell Claude Code right away.",
  })],
  [(k) => k.startsWith("pkg:"), ({ host }) => ({
    headline: `New software installed on ${h(host)}`,
    means: "Programs were installed. The intruder's first move last time was installing software.",
    todo: "If Claude or a deploy did it, ignore. If you are not sure, ask Claude Code.",
  })],
  [(k, l, p) => k.startsWith("change:") && p[2] === "egress", ({ host }) => ({
    headline: `${h(host)} is talking to a new outside address`,
    means: "A program on the machine connected to a network it had not used before.",
    todo: "Usually a new service or a deploy, so ignore it if you expect that. Otherwise ask Claude Code to trace it.",
  })],
  [(k) => k.startsWith("change:"), ({ host, level, parts }) => ({
    headline: level === "critical" ? `Access settings changed on ${h(host)} (${parts[2] || "?"})` : `Settings changed on ${h(host)} (${parts[2] || "?"})`,
    means: level === "critical"
      ? "Something that controls who can get into the machine, or what starts by itself, was changed."
      : "A setting on the machine changed. This is normal after a deploy.",
    todo: level === "critical" ? "Ask Claude Code to confirm who did it, now." : "If it was a deploy, ignore. Otherwise ask Claude Code to check.",
  })],
  [(k) => /^posture:[^:]+:pw$/.test(k), ({ host }) => ({
    headline: `Password login switched on at ${h(host)}`,
    means: "Machines are only meant to accept key logins since 25 Sep, because passwords can be guessed.",
    todo: "Tell Claude Code to turn it off.",
  })],
  [(k) => /^posture:[^:]+:funnel$/.test(k), ({ host }) => ({
    headline: `${h(host)} is exposed to the whole internet`,
    means: "Tailscale Funnel publishes a machine to the public internet. The intruder did exactly this to tr-home.",
    todo: "Tell Claude Code to shut it off right now.",
  })],
  [(k) => /^posture:[^:]+:preload$/.test(k), ({ host }) => ({
    headline: `Hidden startup hook found on ${h(host)}`,
    means: "A preload file is a classic hiding place for malware.",
    todo: "Tell Claude Code to inspect it now.",
  })],
  [(k) => k.startsWith("tailnet:new:"), () => ({
    headline: "A new device joined our private network",
    means: "Something new appeared on the private network that links our machines. Last time the intruder sat on it for four months before acting.",
    todo: "If you did not add it, tell Claude Code to remove it.",
  })],
  [(k) => k.startsWith("github:key:"), () => ({
    headline: "A new login key was added to your GitHub account",
    means: "That key can read and change our code.",
    todo: "If it was not you, tell Claude Code right away. It will remove the key and change the secrets.",
  })],
  [(k) => k.startsWith("github:public:"), () => ({
    headline: "A GitHub project became public",
    means: "Public projects can leak passwords or keys by accident.",
    todo: "If you meant to publish it, ignore. Otherwise tell Claude Code to make it private and check for leaked secrets.",
  })],
  [(k) => k.startsWith("github:event:"), () => ({
    headline: "Unusual activity on your GitHub account",
    means: "GitHub reported an event we do not normally see.",
    todo: "If you do not recognise it, ask Claude Code to look.",
  })],
  [(k) => k.startsWith("hetzner:server:"), () => ({
    headline: "A new server appeared on our Hetzner account",
    means: "Servers cost money and can be used to attack us. Nobody should create one without you knowing.",
    todo: "If you did not create it, tell Claude Code now.",
  })],
  [(k) => k.startsWith("hetzner:key:"), () => ({
    headline: "A new login key was added on Hetzner",
    means: "That key can log in to our Hetzner servers.",
    todo: "If it was not you, tell Claude Code right away.",
  })],
  [(k) => k === "brain:auth-users", () => ({
    headline: "Someone has an account on the memory database",
    means: "Nobody should: sign-ups are off. This is how the password safe was exposed in September.",
    todo: "Tell Claude Code right away.",
  })],
  [(k) => k === "watchdog:stale", () => ({
    headline: "The backup watcher has gone quiet",
    means: "The second watcher that covers an EdgeXpert outage is not reporting.",
    todo: "Ask Claude Code to check it.",
  })],
  [(k) => k === "siti:line", () => ({
    headline: "Siti's WhatsApp is down",
    means: "Siti cannot send or receive WhatsApp right now, so this came by text and e-mail instead of through her.",
    todo: "Check that her SIM is in the Oppo with WhatsApp signed in. If WhatsApp says she was logged out, tell Claude Code to re-link her (it needs a QR scan).",
  })],
  [(k) => k.startsWith("vault:unknown:"), () => ({
    headline: "Our password safe was opened by a key we do not know",
    means: "Something we do not recognise just read secrets from the safe.",
    todo: "Tell Claude Code immediately. It will lock that key and change the secrets.",
  })],
  [(k) => k.startsWith("vault:bulk:"), () => ({
    headline: "Someone is copying many secrets from the password safe",
    means: "One key read more different secrets in a few minutes than its alarm line allows. A thief copies everything; a scheduled job repeats the same set every day.",
    todo: "Tell Claude Code. It checks whether the secrets are the key's usual set from its usual address (then it is a false alarm and the line is raised), or something new (then the key is rotated).",
  })],
  [(k) => k.startsWith("vault:never:"), () => ({
    headline: "A public-facing program opened the password safe",
    means: "Programs that face the internet must never touch the safe.",
    todo: "Tell Claude Code now.",
  })],
  [(k) => k.startsWith("vault:new:"), () => ({
    headline: "A program read a secret it has never used before",
    means: "Usually a new deploy or a new tool.",
    todo: "If something new was just deployed, ignore. Otherwise ask Claude Code what asked for it.",
  })],
  [(k) => k.startsWith("lane:"), () => ({
    headline: "An automatic helper keeps failing",
    means: "One of the background helpers that do jobs for us has been failing repeatedly.",
    todo: "Not urgent. Ask Claude Code to look when you can.",
  })],
  [(k) => k === "spend:daily-crit", () => ({
    headline: "Anthropic spend today is far above normal",
    means: "The AI bill is running much higher than usual. On 23 Sep a day like this was a stolen key.",
    todo: "Tell Claude Code to find which key is spending.",
  })],
  [(k) => k === "spend:daily-warn", () => ({
    headline: "Anthropic spend today is higher than usual",
    means: "The AI bill is above a normal day.",
    todo: "If you ran something big today, ignore. Otherwise ask Claude Code to check.",
  })],
  [(k) => /^token:github:[^:]+$/.test(k), () => ({
    headline: "A GitHub token has stopped working",
    means: "Helpers that use it are failing quietly.",
    todo: "Ask Claude Code to replace it.",
  })],
  [(k) => /^token:github:[^:]+:expiry$/.test(k), () => ({
    headline: "A GitHub token will expire soon",
    means: "When it expires, helpers that use it will stop working.",
    todo: "Ask Claude Code to replace it before then.",
  })],
  [(k) => k.startsWith("token:openai:"), () => ({
    headline: "An OpenAI key is expiring or has expired",
    means: "The Astra writer, Studio, the crypto brief and ClaudeN stop working when it lapses.",
    todo: "Ask Claude Code to replace it with a key that never expires.",
  })],
  [(k) => k.startsWith("door:"), () => ({
    headline: "A public website is down",
    means: "A page the public uses has failed several checks in a row.",
    todo: "Ask Claude Code to fix it.",
  })],
  [(k) => k.startsWith("lab-egress:"), ({ host }) => ({
    headline: `The sandbox on ${h(host)} tried to reach our private network`,
    means: "Something running in the locked-down sandbox tried to get out to our machines. The wall blocked it.",
    todo: "Tell Claude Code to check what was running in the sandbox.",
  })],
];

/**
 * plainify({ key, level, host, signal, body }) → { signal, body, short }
 *   signal  the new plain headline (or the original if no rule)
 *   body    plain explanation + what to do + the original technical text underneath
 *   short   headline + explanation + what to do only (for SMS)
 */
export function plainify({ key = "", level = "warning", host = null, signal = "", body = "" } = {}) {
  const k = String(key);
  const parts = k.split(":");
  for (const [test, build] of RULES) {
    let p;
    try { if (!test(k, level, parts)) continue; p = build({ host, key: k, level, parts }); } catch { return { signal, body, short: body }; }
    const plain = `${p.means}\nWhat to do: ${p.todo}`;
    const detail = [signal, body].filter(Boolean).join("\n").trim();
    return {
      signal: p.headline,
      body: detail ? `${plain}\n\n— technical detail (only if you need it) —\n${detail}` : plain,
      short: plain,
    };
  }
  return { signal, body, short: body };
}
