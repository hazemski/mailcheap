import "server-only";
import { connectDb } from "@/lib/db";
import { handleEmailEvent } from "@/lib/email-events";
import { normalizeSesEvent } from "@/lib/ses-event-mapping";
import Message from "@/models/Message";

export { getSesEventPlan } from "@/lib/ses-event-mapping";

// SES events from every account's configuration set (/api/webhooks/ses). Each names its account in the
// account_id tag; one that matches no message of that account only shows in the logs.
export function handleSesEvent(sesEvent) {
	return handleEmailEvent(normalizeSesEvent(sesEvent));
}

// Events from a customer's own SES (/api/webhooks/ses-own/<accountId>). They come through a topic in the customer's own
// AWS account, so its owner can publish anything there: only the kinds its configuration set sends, for an email this
// account sent through that SES, by both its ids. None of them reach the never-email list every account shares.
const OWN_EVENT_TYPES = new Set(["sent", "delivered", "bounce", "complaint", "dropped", "deferred"]);
// What's kept of each one: an owner's forged events never fill the database.
const MAX_OWN_EVENT_DATA = 8 * 1024;

export async function handleOwnSesEvent(accountId, sesEvent) {
	const event = normalizeSesEvent(sesEvent);
	if (!event || !OWN_EVENT_TYPES.has(event.type) || String(event.accountId ?? "") !== String(accountId)) return { handled: false };
	if (!event.providerMessageId || !event.messageId) return { handled: false };
	await connectDb();
	const message = await Message.findOne({ accountId, _id: event.messageId }).select({ via: 1, providerMessageId: 1 }).lean();
	if (!message) return { handled: false };
	// Sent a moment ago, its SES id not saved yet: SNS delivers it again.
	if (!message.providerMessageId) throw ownEventTooEarly();
	if (message.via !== "own" || message.providerMessageId !== event.providerMessageId) return { handled: false };
	const data = JSON.stringify(event.data ?? null).length > MAX_OWN_EVENT_DATA ? { eventType: event.recordAs, trimmed: true } : event.data;
	return handleEmailEvent({ ...event, data }, { allowGlobalSuppression: false });
}

function ownEventTooEarly() {
	return Object.assign(new Error("The email's SES id isn't saved yet"), { name: "OwnEventTooEarly" });
}
