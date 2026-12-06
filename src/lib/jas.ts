/** Jas, the Telegram assistant. Links open the Telegram app; a lead link starts a chat about that lead. */
export const JAS_BOT = "ApertureAssistant_bot";

export function jasLink(leadId?: string) {
  return leadId ? `https://t.me/${JAS_BOT}?start=lead_${leadId.replace(/-/g, "")}` : `https://t.me/${JAS_BOT}`;
}
