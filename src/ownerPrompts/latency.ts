/**
 * The latency class and the delivery of an owner prompt of Hermes for each origin channel
 * (change owner-prompt-store, design.md, decision 4). The action guard does not use this table: its
 * owner prompts always go by SMS.
 */
import type { DeliveryRoute, LatencyClass, OriginChannel } from "./types.js";

export const ORIGIN_DELIVERY: Record<OriginChannel, { latencyClass: LatencyClass; route: DeliveryRoute; requestLabel: string }> = {
  jchat: { latencyClass: "interactive", route: "card", requestLabel: "a jChat chat" },
  sms: { latencyClass: "interactive", route: "sms", requestLabel: "your text messages" },
  slack: { latencyClass: "interactive", route: "chat", requestLabel: "a Slack chat" },
  telegram: { latencyClass: "interactive", route: "chat", requestLabel: "a Telegram chat" },
  email: { latencyClass: "async", route: "none", requestLabel: "an email thread" },
  other: { latencyClass: "other", route: "sms", requestLabel: "a task of your companion" },
};
