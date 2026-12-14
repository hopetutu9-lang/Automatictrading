import { all, first, run } from "./database";

export type NotificationType =
  | "POSITION_OPENED"
  | "TP_PLACED"
  | "SL_PLACED"
  | "TP_FILLED"
  | "SL_FILLED"
  | "BREAK_EVEN"
  | "TRAILING_ACTIVATED"
  | "TRAILING_UPDATED"
  | "POSITION_CLOSED"
  | "PROTECTION_FAILED"
  | "PROTECTION_UNVERIFIED"
  | "EMERGENCY_CLOSE";

export interface NotificationInput {
  type: NotificationType;
  level: "info" | "success" | "warning" | "error";
  title: string;
  message: string;
  symbol?: string;
  direction?: "LONG" | "SHORT";
  entry?: number | null;
  exit?: number | null;
  quantity?: number | null;
  reason?: string | null;
  pnl?: number | null;
  /** Same key => same event. Prevents duplicates across retries, restarts and stream replays. */
  dedupeKey: string;
}

export interface NotificationRecord {
  id: number;
  type: NotificationType;
  level: NotificationInput["level"];
  title: string;
  message: string;
  symbol: string | null;
  direction: "LONG" | "SHORT" | null;
  entry: number | null;
  exit: number | null;
  quantity: number | null;
  reason: string | null;
  pnl: number | null;
  createdAt: string;
  read: boolean;
}

const redact = (text: string) =>
  text.replace(/(?:api[_ -]?key|secret|signature|token)[=: ]+[^\s,;]+/gi, "[redacted]").slice(0, 500);

/**
 * Stores an in-app notification (shown by the bell) and mirrors it to the audit log.
 * Never throws: a notification failure must not interrupt trading logic.
 * Returns true only when a new notification was created.
 */
export function notify(input: NotificationInput): boolean {
  try {
    const existing = first<{ id: number }>("SELECT id FROM notifications WHERE dedupe_key = ?", [input.dedupeKey]);
    if (existing) return false;
    const now = new Date().toISOString();
    run(
      `INSERT INTO notifications
        (type,level,title,message,symbol,direction,entry,exit,quantity,reason,pnl,dedupe_key,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        input.type,
        input.level,
        input.title.slice(0, 120),
        redact(input.message),
        input.symbol ?? null,
        input.direction ?? null,
        input.entry ?? null,
        input.exit ?? null,
        input.quantity ?? null,
        input.reason ?? null,
        input.pnl ?? null,
        input.dedupeKey,
        now,
      ],
    );
    run("INSERT INTO logs(level,message,created_at) VALUES (?,?,?)", [
      input.level === "error" ? "error" : input.level === "warning" ? "warning" : "trade",
      redact(`${input.title}: ${input.message}`).slice(0, 300),
      now,
    ]);
    // Keep the table bounded.
    run("DELETE FROM notifications WHERE id <= (SELECT MAX(id) FROM notifications) - 500");
    return true;
  } catch {
    return false;
  }
}

export function listNotifications(limit = 50): NotificationRecord[] {
  return all<Record<string, unknown>>(
    "SELECT * FROM notifications ORDER BY id DESC LIMIT ?",
    [Math.min(Math.max(limit, 1), 200)],
  ).map((row) => ({
    id: Number(row.id),
    type: String(row.type) as NotificationType,
    level: String(row.level) as NotificationInput["level"],
    title: String(row.title),
    message: String(row.message),
    symbol: row.symbol === null ? null : String(row.symbol),
    direction: row.direction === null ? null : (String(row.direction) as "LONG" | "SHORT"),
    entry: row.entry === null ? null : Number(row.entry),
    exit: row.exit === null ? null : Number(row.exit),
    quantity: row.quantity === null ? null : Number(row.quantity),
    reason: row.reason === null ? null : String(row.reason),
    pnl: row.pnl === null ? null : Number(row.pnl),
    createdAt: String(row.created_at),
    read: row.read_at !== null,
  }));
}

export function unreadNotificationCount(): number {
  return Number(first<{ count: number }>("SELECT COUNT(*) AS count FROM notifications WHERE read_at IS NULL")?.count ?? 0);
}

export function markNotificationsRead(ids?: number[]): void {
  const now = new Date().toISOString();
  if (!ids) {
    run("UPDATE notifications SET read_at = ? WHERE read_at IS NULL", [now]);
    return;
  }
  for (const id of ids) run("UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL", [now, id]);
}
