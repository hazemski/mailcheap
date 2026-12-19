import "server-only";
import { ERROR_CODES, codedError } from "@/lib/account-state";
import { SEND_LIMIT, getSendLimitStart, getSupportEmail, isCloud } from "@/lib/config";
import { connectDb } from "@/lib/db";
import { formatNumber } from "@/lib/format";
import { notify } from "@/lib/notifications";
import { getAccountLimits } from "@/lib/plans";
import { CAMPAIGN_MESSAGE_KINDS, getCampaignRateProblem } from "@/lib/sending-rules";
import Account from "@/models/Account";
import Campaign from "@/models/Campaign";
import Message from "@/models/Message";

const HOUR_MS = 60 * 60 * 1000;


// The campaign emails the account can send in 24 hours, or null: on a self-hosted server, or without SEND_LIMIT_START.
export function getDailySendLimit(account) {
	const start = getSendLimitStart();
	if (!isCloud() || start === null) return null;
	return account?.sendLimit?.daily ?? start;
}

// The account's campaign emails sent in the last 24 hours.
export function countSentLastDay(accountId, now = new Date()) {
	return Message.countDocuments({
		accountId,
		sentAt: { $gte: new Date(now.getTime() - SEND_LIMIT.windowHours * HOUR_MS) },
		kind: { $in: CAMPAIGN_MESSAGE_KINDS },
	});
}

// For get_billing: { daily, sentLastDay }, or null without a limit.
export async function getSendLimitOutput(account) {
	const daily = getDailySendLimit(account);
	if (daily === null) return null;
	return { daily, sentLastDay: await countSentLastDay(account._id) };
}

// recipients: the emails this send adds. queued: the account's other sends' emails not out yet.
export async function assertWithinSendLimit(account, { recipients, queued = 0, now = new Date() }) {
	const limit = getDailySendLimit(account);
	if (limit === null || recipients === 0) return;
	const sent = await countSentLastDay(account._id, now);
	const left = Math.max(0, limit - sent - queued);
	if (recipients <= left) return;
	const support = getSupportEmail();
	throw codedError({
		code: ERROR_CODES.sendLimit,
		message: [
			`Your account can send ${formatNumber(limit)} emails a day for now, and this send needs ${formatNumber(recipients)}${left < limit ? ` (${formatNumber(left)} left today)` : ""}.`,
			"The limit doubles after each send that goes out well.",
			`Send to fewer contacts${support ? `, or email ${support} for more` : ""}.`,
		].join(" "),
	});
}

// Every hour: the sends that finished checkAfterHours ago or more, each looked at once. One whose bounces, complaints,
// refusals and unsubscribes reach no level (lib/rate-levels.js), and that used at least minShare of the limit, doubles
// it, up to what covers the plan's month.
export async function raiseSendLimits(now = new Date()) {
	if (getSendLimitStart() === null || !isCloud()) return { checked: 0, raised: 0 };
	await connectDb();
	const campaigns = await Campaign.find({
		status: "sent",
		finishedAt: { $lte: new Date(now.getTime() - SEND_LIMIT.checkAfterHours * HOUR_MS), $gte: new Date(now.getTime() - SEND_LIMIT.lookHours * HOUR_MS) },
		sendLimitCheckedAt: null,
	})
		.select({ accountId: 1, stats: 1, lastChance: 1 })
		.setOptions({ crossAccount: true })
		.limit(500)
		.lean();
	let raised = 0;
	for (const campaign of campaigns) {
		const { modifiedCount } = await Campaign.updateOne(
			{ accountId: campaign.accountId, _id: campaign._id, sendLimitCheckedAt: null },
			{ $set: { sendLimitCheckedAt: now } }
		);
		if (modifiedCount === 0) continue;
		if (await raiseAfter(campaign, now)) raised++;
	}
	return { checked: campaigns.length, raised };
}

async function raiseAfter(campaign, now) {
	if (getCampaignRateProblem(campaign.stats, campaign.lastChance)) return false;
	const account = await Account.findById(campaign.accountId).lean();
	const limit = account && getDailySendLimit(account);
	if (!limit) return false;
	const sent = (campaign.stats?.sent ?? 0) + (campaign.lastChance?.sent ?? 0);
	if (sent < limit * SEND_LIMIT.minShare) return false;
	const monthly = getAccountLimits(account)?.emails;
	if (monthly != null && limit >= monthly) return false;
	const daily = Math.round(limit * SEND_LIMIT.growth);
	// Only over the limit it was judged against: an admin's number set meanwhile stays.
	const { modifiedCount } = await Account.updateOne(
		{ _id: account._id, ...(account.sendLimit?.daily == null ? { "sendLimit.daily": null } : { "sendLimit.daily": limit }) },
		{ $set: { "sendLimit.daily": daily, "sendLimit.raisedAt": now } }
	);
	if (modifiedCount === 0) return false;
	await notify({
		accountId: account._id,
		key: `send-limit:${daily}`,
		kind: "send-limit-raised",
		title: `You can now send ${formatNumber(daily)} emails a day`,
		body: "Your last send went out well, so your daily limit doubled.",
		path: "/campaigns",
		at: now,
	});
	return true;
}

// An admin's number, which keeps growing from there; undefined goes back to SEND_LIMIT_START.
export async function setSendLimit(accountId, { daily, by }) {
	await connectDb();
	const update =
		daily === undefined
			? { $unset: { sendLimit: 1 } }
			: { $set: { "sendLimit.daily": daily, "sendLimit.by": by, "sendLimit.raisedAt": new Date() } };
	const { matchedCount } = await Account.updateOne({ _id: accountId }, update);
	return matchedCount > 0;
}
