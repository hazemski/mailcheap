import { connectDb } from "@/lib/db";
import { isRateLimited } from "@/lib/rate-limit";
import { handleOwnSesEvent } from "@/lib/ses-events";
import { handleSnsRequest } from "@/lib/sns-webhook";
import { isObjectIdString } from "@/lib/validation";
import Account from "@/models/Account";

// Bounces, complaints and deliveries from one customer's own Amazon SES (lib/own-ses.js), through the SNS topic created
// in their AWS account. Only that topic is accepted, and only events tagged with this account. Its owner can publish
// there too, so each account has a limit: past it, a 503 has SNS deliver the event again later.
const EVENTS_LIMIT = { name: "ses-own-webhook", limit: 50_000, window: "1 h" };
export async function POST(request, { params }) {
	const { accountId } = await params;
	if (!isObjectIdString(accountId)) return Response.json({ error: "Not found" }, { status: 404 });
	await connectDb();
	const account = await Account.findById(accountId).select({ "ownSes.topicArn": 1 }).lean();
	const topicArn = account?.ownSes?.topicArn;
	if (!topicArn) return Response.json({ error: "Not found" }, { status: 404 });
	if (await isRateLimited({ ...EVENTS_LIMIT, key: accountId })) return Response.json({ error: "Too many events" }, { status: 503 });
	return handleSnsRequest(request, {
		topicArn,
		label: "ses-own-webhook",
		handle: (event) => handleOwnSesEvent(accountId, event),
		alertOnFailure: false,
	});
}
