const PREFIX = "rate:";

export async function rateLimitHit(db, kind, ip, { max = 10, lockMs = 15 * 60 * 1000 } = {}) {
  const emailKey = PREFIX + kind;
  const nowIso = new Date().toISOString();
  const row = await db.prepare("SELECT failures, locked_until FROM login_attempts WHERE email = ? AND ip = ?").get(emailKey, ip);
  if (row?.locked_until && row.locked_until > nowIso) {
    return { blocked: true, message: "Too many tries. Wait a few minutes and try again." };
  }
  const failures = Number(row?.failures || 0) + 1;
  const locked_until = failures >= max ? new Date(Date.now() + lockMs).toISOString() : null;
  await db.prepare(`INSERT INTO login_attempts (email, ip, failures, locked_until) VALUES (?, ?, ?, ?)
    ON CONFLICT(email, ip) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until`)
    .run(emailKey, ip, Math.min(failures, max), locked_until);
  if (failures >= max) {
    return { blocked: true, message: "Too many tries. Wait a few minutes and try again." };
  }
  return { blocked: false };
}