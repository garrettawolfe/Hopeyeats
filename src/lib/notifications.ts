/**
 * Notification service for the Resy Reservation Monitor.
 *
 * Supports two free server-side channels (browser notifications are sent by the page itself):
 * 1. Webhook (Discord, Slack, or any URL that accepts POST JSON)
 * 2. ntfy.sh (free push notifications — no account needed)
 *
 * All channels are optional and independently configurable.
 */

import type { AvailabilitySlot } from "./resyApi";
import type { MonitoredRestaurant } from "./resyMonitor";
import { isSafeOutboundUrl } from "./appUrl";

const NTFY_DEFAULT_SERVER = "https://ntfy.sh";
const NTFY_TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidNtfyTopic(topic: unknown): topic is string {
  return typeof topic === "string" && NTFY_TOPIC_RE.test(topic);
}

/**
 * Keep only well-formed, safe notification settings from untrusted input.
 * Anything else (bad topic, non-https or private-network URL) is dropped.
 */
export function sanitizeNotificationConfig(input: unknown): NotificationConfig {
  const out: NotificationConfig = {};
  if (!input || typeof input !== "object") return out;
  const cfg = input as NotificationConfig;
  if (cfg.ntfy?.enabled && isValidNtfyTopic(cfg.ntfy.topic)) {
    const server = cfg.ntfy.server && isSafeOutboundUrl(cfg.ntfy.server) ? cfg.ntfy.server.replace(/\/+$/, "") : undefined;
    out.ntfy = { enabled: true, topic: cfg.ntfy.topic, ...(server ? { server } : {}) };
  }
  if (cfg.webhook?.enabled && isSafeOutboundUrl(cfg.webhook.url)) {
    const type = cfg.webhook.type === "slack" || cfg.webhook.type === "generic" ? cfg.webhook.type : "discord";
    out.webhook = { enabled: true, url: cfg.webhook.url, type };
  }
  return out;
}

/** Send one plain push message via ntfy. Returns false on any failure. */
export async function sendNtfyMessage(
  ntfy: { topic: string; server?: string },
  message: { title: string; body: string; priority?: "urgent" | "high" | "default" | "low"; tags?: string; click?: string },
): Promise<boolean> {
  if (!isValidNtfyTopic(ntfy.topic)) return false;
  const server = ntfy.server && isSafeOutboundUrl(ntfy.server) ? ntfy.server.replace(/\/+$/, "") : NTFY_DEFAULT_SERVER;
  try {
    const res = await fetch(`${server}/${ntfy.topic}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        // ntfy header values must be latin-1; keep titles ASCII.
        Title: message.title.replace(/[^\x20-\x7e]/g, "").slice(0, 120),
        Priority: message.priority ?? "default",
        ...(message.tags ? { Tags: message.tags } : {}),
        ...(message.click ? { Click: message.click } : {}),
      },
      body: message.body,
    });
    if (!res.ok) {
      console.error(`[Notify] ntfy failed: ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[Notify] ntfy error:", err instanceof Error ? err.message : err);
    return false;
  }
}

// ─── Configuration ───────────────────────────────────────────────────────────

export interface NotificationConfig {
  webhook?: {
    enabled: boolean;
    url: string; // Discord or Slack webhook URL
    type: "discord" | "slack" | "generic";
  };
  ntfy?: {
    enabled: boolean;
    topic: string; // e.g., "hopeyeats-alerts" — subscribe via ntfy.sh/hopeyeats-alerts
    server?: string; // defaults to https://ntfy.sh
  };
}

// ─── Message Formatting ─────────────────────────────────────────────────────

interface SlotAlert {
  restaurant: MonitoredRestaurant;
  newSlots: AvailabilitySlot[];
}

export function formatTime12(time24: string): string {
  if (!time24) return "";
  const [h, m] = time24.split(":").map(Number);
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
}

export function formatDate(dateStr: string): string {
  if (!dateStr) return "";
  const d = new Date(dateStr + "T12:00:00");
  return d.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

/** Short format used by ntfy body and generic webhook. */
function formatShort(alerts: SlotAlert[]): string {
  const parts: string[] = [];
  for (const alert of alerts) {
    for (const slot of alert.newSlots) {
      parts.push(
        `${alert.restaurant.name}: ${formatDate(slot.date)} ${formatTime12(slot.time)} ${slot.resyUrl}`,
      );
    }
  }
  return parts.slice(0, 5).join("\n");
}

/** Discord webhook embed format. */
function formatDiscord(alerts: SlotAlert[]): object {
  const totalNew = alerts.reduce((sum, a) => sum + a.newSlots.length, 0);

  const embeds = alerts.map((alert) => ({
    title: `${alert.restaurant.name} — ${alert.newSlots.length} new slot${alert.newSlots.length !== 1 ? "s" : ""}`,
    color: 0x22c55e, // green
    fields: alert.newSlots.slice(0, 10).map((slot) => ({
      name: `${formatDate(slot.date)} at ${formatTime12(slot.time)}`,
      value: `${slot.tableType} (${slot.minParty}-${slot.maxParty}p)\n[Book on Resy](${slot.resyUrl})`,
      inline: true,
    })),
    timestamp: new Date().toISOString(),
  }));

  return {
    content: `**${totalNew} new Resy slot${totalNew !== 1 ? "s" : ""} found!**`,
    embeds: embeds.slice(0, 10), // Discord limit
  };
}

/** Slack webhook block format. */
function formatSlack(alerts: SlotAlert[]): object {
  const totalNew = alerts.reduce((sum, a) => sum + a.newSlots.length, 0);

  const blocks: object[] = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: `${totalNew} New Resy Slot${totalNew !== 1 ? "s" : ""} Found`,
      },
    },
  ];

  for (const alert of alerts) {
    const slotLines = alert.newSlots
      .slice(0, 10)
      .map(
        (slot) =>
          `• *${formatDate(slot.date)}* at ${formatTime12(slot.time)} — ${slot.tableType} (<${slot.resyUrl}|Book>)`,
      );

    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${alert.restaurant.name}*\n${slotLines.join("\n")}`,
      },
    });
  }

  return { blocks };
}

// ─── Notification Dispatch ───────────────────────────────────────────────────

/** Send webhook notification (Discord, Slack, or generic POST). */
async function sendWebhook(
  config: NonNullable<NotificationConfig["webhook"]>,
  alerts: SlotAlert[],
): Promise<boolean> {
  let payload: object;

  switch (config.type) {
    case "discord":
      payload = formatDiscord(alerts);
      break;
    case "slack":
      payload = formatSlack(alerts);
      break;
    default:
      payload = {
        event: "new_slots",
        timestamp: new Date().toISOString(),
        alerts: alerts.map((a) => ({
          restaurant: a.restaurant.name,
          venueId: a.restaurant.resyVenueId,
          newSlots: a.newSlots.map((s) => ({
            date: s.date,
            time: s.time,
            tableType: s.tableType,
            partySize: `${s.minParty}-${s.maxParty}`,
            bookUrl: s.resyUrl,
          })),
        })),
      };
  }

  if (!isSafeOutboundUrl(config.url)) {
    console.error("[Notify] Webhook URL rejected (must be public https)");
    return false;
  }

  try {
    const res = await fetch(config.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      console.error(`[Notify] Webhook failed: ${res.status}`);
      return false;
    }
    console.log(`[Notify] Webhook sent to ${config.type}`);
    return true;
  } catch (err) {
    console.error("[Notify] Webhook error:", err);
    return false;
  }
}

/** Send push notification via ntfy.sh (free, no account needed). */
async function sendNtfy(
  config: NonNullable<NotificationConfig["ntfy"]>,
  alerts: SlotAlert[],
): Promise<boolean> {
  const totalNew = alerts.reduce((sum, a) => sum + a.newSlots.length, 0);
  const firstSlot = alerts[0]?.newSlots[0];
  return sendNtfyMessage(config, {
    title: `${totalNew} new Resy slot${totalNew !== 1 ? "s" : ""}`,
    body: formatShort(alerts),
    priority: totalNew >= 3 ? "high" : "default",
    tags: "fork_and_knife,sparkles",
    click: firstSlot?.resyUrl || "https://resy.com",
  });
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Send notifications for new slot alerts across all configured channels.
 * Only sends if there are actual new slots to report.
 */
export async function sendNotifications(
  config: NotificationConfig,
  alerts: SlotAlert[],
): Promise<{ sent: string[]; failed: string[] }> {
  const activeAlerts = alerts.filter((a) => a.newSlots.length > 0);
  if (activeAlerts.length === 0) {
    return { sent: [], failed: [] };
  }

  const sent: string[] = [];
  const failed: string[] = [];
  const promises: Promise<void>[] = [];

  if (config.webhook?.enabled) {
    promises.push(
      sendWebhook(config.webhook, activeAlerts).then((ok) => {
        (ok ? sent : failed).push(`webhook:${config.webhook!.type}`);
      }),
    );
  }

  if (config.ntfy?.enabled) {
    promises.push(
      sendNtfy(config.ntfy, activeAlerts).then((ok) => {
        (ok ? sent : failed).push("ntfy");
      }),
    );
  }

  await Promise.all(promises);

  return { sent, failed };
}
