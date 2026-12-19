import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { activate, addAuthor, as, catchRedirect, form, jsonRequest, signIn, startTestApp, withEnv } from "./helpers/app.mjs";
import { published } from "./stubs/qstash.mjs";

// The daily limit on campaign emails (lib/send-limit.js), with a start of 4 so each case sends a handful. Sends go through
// the real code: QStash's send batches are kept by the stub and run here.
const START = 4;
const HOUR = 3_600_000;
let app;
let m;
let processed = 0;

async function runJobs() {
	while (processed < published.length) {
		const { url, body } = published[processed++];
		if (url.endsWith("/api/jobs/send-batch")) await m.sendBatchRoute.POST(jsonRequest(url, { method: "POST", body }));
	}
}

async function setup(email, contacts) {
	const user = await signIn(email);
	await activate(user);
	const slug = email.split("@")[0].replace(/[^a-z0-9]/g, "-");
	const url = await as(user, () =>
		catchRedirect(
			m.newsletters.saveNewsletter(
				null,
				form({ name: `${slug} news`, slug, fromEmail: `hello@${slug}.mailcheapmail.com`, postalAddress: "1 Main St, Paris" })
			)
		)
	);
	user.newsletterId = url.split("/").at(-1);
	await addAuthor(user);
	const rows = Array.from({ length: contacts }, (_, index) => ({ email: `reader${index}@${slug}.example.org`, status: "active" }));
	await as(user, () => m.contacts.importContacts({ newsletterId: user.newsletterId, consent: true, rows }));
	return user;
}

async function draft(user, subject = "Issue") {
	const url = await as(user, () => catchRedirect(m.campaigns.createCampaign(user.newsletterId)));
	const id = url.split("/").at(-1);
	await as(user, () => m.campaigns.saveCampaign(id, { subject, previewText: "This week", body: "<p>Hello</p>" }));
	return id;
}

// A send of `count` that went out, finished hoursAgo.
async function sentIssue(user, count, hoursAgo = 5) {
	const id = await draft(user, `Sent ${count}`);
	assert.deepEqual(await as(user, () => m.campaigns.sendCampaign(id, { audienceLimit: count })), { ok: true });
	await runJobs();
	await m.Campaign.updateOne({ accountId: user.accountId, _id: id }, { $set: { finishedAt: new Date(Date.now() - hoursAgo * HOUR) } });
	return id;
}

async function dailyLimit(user) {
	return (await m.Account.findById(user.accountId).lean()).sendLimit?.daily;
}

before(async () => {
	app = await startTestApp({ SEND_LIMIT_START: String(START), QSTASH_CURRENT_SIGNING_KEY: "sig-current", QSTASH_NEXT_SIGNING_KEY: "sig-next" });
	m = {
		newsletters: await import("../app/(app)/newsletters/actions.js"),
		campaigns: await import("../app/(app)/campaigns/actions.js"),
		contacts: await import("../app/(app)/contacts/actions.js"),
		admin: await import("../app/admin/actions.js"),
		sendBatchRoute: await import("../app/api/jobs/send-batch/route.js"),
		sendLimit: await import("../lib/send-limit.js"),
		cronRoute: await import("../app/api/cron/clicksender/route.js"),
		runAction: (await import("../lib/actions/run-action.js")).runAction,
		Account: (await import("../models/Account.js")).default,
		Campaign: (await import("../models/Campaign.js")).default,
		Message: (await import("../models/Message.js")).default,
		Notification: (await import("../models/Notification.js")).default,
	};
});

after(() => app?.stop());

describe("refusing", () => {
	test("a send over the daily limit is refused, fewer contacts go, and what's left counts the day's sends", async () => {
		const user = await setup("limit-send@example.com", 5);
		const id = await draft(user);
		assert.deepEqual(await as(user, () => m.campaigns.sendTestCampaign(id)), { ok: true }, "a test email doesn't count");
		assert.deepEqual(await as(user, () => m.campaigns.sendCampaign(id, {})), {
			error:
				"Your account can send 4 emails a day for now, and this send needs 5. The limit doubles after each send that goes out well. Send to fewer contacts, or email support@example.com for more.",
			code: "send_limit",
		});
		assert.equal((await m.Campaign.findOne({ accountId: user.accountId, _id: id }).lean()).status, "draft");

		assert.deepEqual(await as(user, () => m.campaigns.sendCampaign(id, { audienceLimit: 3 })), { ok: true });
		await runJobs();
		const next = await draft(user, "Next");
		assert.equal(
			(await as(user, () => m.campaigns.sendCampaign(next, { audienceLimit: 2 }))).error,
			"Your account can send 4 emails a day for now, and this send needs 2 (1 left today). The limit doubles after each send that goes out well. Send to fewer contacts, or email support@example.com for more."
		);
		assert.deepEqual(await as(user, () => m.campaigns.sendCampaign(next, { audienceLimit: 1 })), { ok: true });
	});

	test("scheduling over the limit is refused", async () => {
		const user = await setup("limit-schedule@example.com", 5);
		const id = await draft(user);
		const soon = new Date(Date.now() + 2 * HOUR).toISOString();
		assert.equal((await as(user, () => m.campaigns.scheduleCampaign(id, { scheduledAt: soon }))).code, "send_limit");
		assert.deepEqual(await as(user, () => m.campaigns.scheduleCampaign(id, { scheduledAt: soon, audienceLimit: START })), { ok: true });
	});

	test("get_billing has the limit and the day's sends", async () => {
		const user = await setup("limit-billing@example.com", 2);
		await sentIssue(user, 2, 0);
		const account = await m.Account.findById(user.accountId).lean();
		const { sendLimit } = await m.runAction("get_billing", { account, user: { id: user.id }, input: {}, via: "dashboard" });
		assert.deepEqual(sendLimit, { daily: START, sentLastDay: 2 });
	});

	test("a self-hosted server has no daily limit", () => {
		const cloud = process.env.MAILCHEAP_CLOUD;
		process.env.MAILCHEAP_CLOUD = "false";
		try {
			assert.equal(m.sendLimit.getDailySendLimit({}), null);
		} finally {
			process.env.MAILCHEAP_CLOUD = cloud;
		}
	});
});

describe("raising", () => {
	test("a clean send that used half the limit doubles it once, and its owner hears of it", async () => {
		const user = await setup("limit-raise@example.com", 3);
		await sentIssue(user, 2);
		await m.sendLimit.raiseSendLimits();
		assert.equal(await dailyLimit(user), START * 2);
		const notification = await m.Notification.findOne({ accountId: user.accountId, kind: "send-limit-raised" }).lean();
		assert.equal(notification.title, "You can now send 8 emails a day");

		await m.sendLimit.raiseSendLimits();
		assert.equal(await dailyLimit(user), START * 2, "each send is looked at once");
	});

	test("a send too recent, too small or with bounces over the pause level raises nothing", async () => {
		const user = await setup("limit-stay@example.com", 3);
		const recent = await sentIssue(user, 2, 1);
		await m.sendLimit.raiseSendLimits();
		assert.equal(await dailyLimit(user), undefined, "4 hours haven't passed");
		// Each case on its own: the emails before would leave no room in the day.
		const forget = (id) => Promise.all([m.Campaign.deleteOne({ accountId: user.accountId, _id: id }), m.Message.deleteMany({ accountId: user.accountId, campaignId: id })]);
		await forget(recent);

		const small = await sentIssue(user, 1);
		await m.sendLimit.raiseSendLimits();
		assert.equal(await dailyLimit(user), undefined, "a send under half the limit");
		await forget(small);

		const bounced = await sentIssue(user, 2);
		await m.Campaign.updateOne({ accountId: user.accountId, _id: bounced }, { $set: { "stats.sent": 200, "stats.bounced": 20 } });
		await m.sendLimit.raiseSendLimits();
		assert.equal(await dailyLimit(user), undefined, "a 10% bounce rate");
	});

	test("an admin's number replaces the limit, grows from there, and only an admin sets it", async () => {
		const user = await setup("limit-admin@example.com", 3);
		const admin = await signIn("admin@example.com");
		const limits = (emailsPerDay) => form({ accountId: user.accountId, emailsPerMonth: "", subscribers: "", emailsPerDay });
		await assert.rejects(as(user, () => m.admin.saveLimits(null, limits("1000000"))));
		assert.equal(await dailyLimit(user), undefined);

		assert.equal((await as(admin, () => m.admin.saveLimits(null, limits("2")))).ok, true);
		const { sendLimit } = await m.Account.findById(user.accountId).lean();
		assert.equal(sendLimit.daily, 2);
		assert.equal(sendLimit.by, "admin@example.com");
		await sentIssue(user, 2);
		await m.sendLimit.raiseSendLimits();
		assert.equal(await dailyLimit(user), 4);

		assert.equal((await as(admin, () => m.admin.saveLimits(null, limits("")))).ok, true);
		assert.equal(await dailyLimit(user), undefined, "empty goes back to the start");
	});
});

describe("the hourly cron", () => {
	test("Clicksender's own cron runs only with CRON_SECRET, and raises the limits sends that went out well earned", async () => {
		const CRON_SECRET = "clicksender-cron-secret-0123456789";
		const call = (authorization) =>
			m.cronRoute.GET(new Request("http://localhost:3000/api/cron/clicksender", { headers: authorization ? { authorization } : {} }));
		assert.equal((await withEnv({ CRON_SECRET: "" }, () => call(`Bearer ${CRON_SECRET}`))).status, 503, "never open without one");
		const user = await setup("limit-cron@example.com", 3);
		await sentIssue(user, 2);
		await withEnv({ CRON_SECRET }, async () => {
			for (const authorization of [undefined, CRON_SECRET, `Bearer ${CRON_SECRET}x`, "Bearer someone-elses-secret-0123456789"]) {
				assert.equal((await call(authorization)).status, 401, String(authorization));
			}
			assert.equal(await dailyLimit(user), undefined);
			const response = await call(`Bearer ${CRON_SECRET}`);
			assert.equal(response.status, 200);
			const { ownSes, sendLimits } = await response.json();
			assert.equal(typeof ownSes.checked, "number", "customers' own Amazon SES connections");
			assert.ok(sendLimits.raised >= 1, "and the daily limits");
		});
		assert.equal(await dailyLimit(user), START * 2);
	});
});
