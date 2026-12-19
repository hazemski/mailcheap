import { withCronSecret } from "@/lib/cron";
import { recheckOwnSesConnections } from "@/lib/own-ses";
import { raiseSendLimits } from "@/lib/send-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Every hour, Clicksender's own checks, apart from MailCheap's hourly cron so that its updates merge cleanly: customers'
// own Amazon SES connections, and the daily limits that sends going out well raise.
export const GET = withCronSecret(async () => {
	const [ownSes, sendLimits] = await Promise.all([recheckOwnSesConnections(), raiseSendLimits()]);
	console.info(`[clicksender] ${JSON.stringify({ ownSes, sendLimits })}`);
	return { ownSes, sendLimits };
});
