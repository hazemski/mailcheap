import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, test } from "node:test";
import { getOwnSesNames, getOwnSesSenderProblem, isAccessKeyId, isOwnSesInCharge, isSecretAccessKey } from "../lib/own-ses-rules.js";
import { getAccountLimits } from "../lib/plans.js";
import { buildSigningString } from "../lib/sns.js";
import { activate, addAuthor, addVerifiedDomain, as, catchRedirect, form, jsonRequest, platformEmails, signIn, startTestApp } from "./helpers/app.mjs";
import { published } from "./stubs/qstash.mjs";
import { addOwnAwsAccount, calls, ownAws, sent, state, verifyOwnIdentity } from "./stubs/ses.mjs";

// A customer's own Amazon SES, through the real actions, with their AWS account and Clicksender's in memory.
const SECRET = "s".repeat(40);
let app;
let m;
let processed = 0;
let keys = 0;

function newKey() {
	return `AKIA${String(++keys).padStart(16, "0")}`;
}

async function runJobs() {
	while (processed < published.length) {
		const { url, body } = published[processed++];
		if (url.endsWith("/api/jobs/send-batch")) await m.sendBatchRoute.POST(jsonRequest(url, { method: "POST", body }));
	}
}

async function customer(email, slug, { domain = `${slug}-mail.com`, plan = "own-starter" } = {}) {
	const user = await signIn(email);
	await activate(user, { plan });
	const url = await as(user, () => catchRedirect(m.newsletters.saveNewsletter(null, form({ name: slug, slug, postalAddress: "1 Main St, Paris", archiveEnabled: "on" }))));
	user.newsletterId = url.split("/").at(-1);
	await addAuthor(user);
	await addVerifiedDomain(user, domain);
	user.domain = domain;
	const saved = await as(user, () =>
		m.newsletters.saveNewsletter(null, form({ id: user.newsletterId, name: slug, slug, fromEmail: `hello@${domain}`, postalAddress: "1 Main St, Paris", archiveEnabled: "on" }))
	);
	assert.equal(saved?.error, undefined);
	return user;
}

function connect(user, fields) {
	return as(user, () => m.actions.connectOwnSesAction(null, form({ region: "eu-west-1", secretAccessKey: SECRET, ...fields })));
}

// Connected and verified in their AWS account: their SES sends from here on.
async function connectActive(user) {
	const accessKeyId = newKey();
	const aws = addOwnAwsAccount(accessKeyId);
	assert.deepEqual(await connect(user, { accessKeyId }), { ok: true, status: "pending" });
	verifyOwnIdentity(accessKeyId, user.domain);
	assert.deepEqual(await as(user, () => m.actions.checkOwnSesAction()), { ok: true, status: "active" });
	return { accessKeyId, aws };
}

async function draft(user) {
	const url = await as(user, () => catchRedirect(m.campaigns.createCampaign(user.newsletterId)));
	const id = url.split("/").at(-1);
	await as(user, () => m.campaigns.saveCampaign(id, { subject: "Issue", previewText: "This week", body: "<p>Hello</p>" }));
	return id;
}

async function sendToReaders(user, count = 2) {
	const rows = Array.from({ length: count }, (_, index) => ({ email: `reader${index}@${user.newsletterId}.example.org`, status: "active" }));
	await as(user, () => m.contacts.importContacts({ newsletterId: user.newsletterId, consent: true, rows }));
	const id = await draft(user);
	assert.deepEqual(await as(user, () => m.campaigns.sendCampaign(id, {})), { ok: true });
	await runJobs();
	return id;
}

const account = (user) => m.Account.findById(user.accountId).select("+ownSes.accessKeyId +ownSes.secretAccessKey").lean();

before(async () => {
	app = await startTestApp({
		CREDENTIALS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
		OWN_SES_OFFERED: "true",
		QSTASH_CURRENT_SIGNING_KEY: "sig-current",
		QSTASH_NEXT_SIGNING_KEY: "sig-next",
	});
	m = {
		actions: await import("../app/(app)/domains/own-ses-actions.js"),
		newsletters: await import("../app/(app)/newsletters/actions.js"),
		campaigns: await import("../app/(app)/campaigns/actions.js"),
		contacts: await import("../app/(app)/contacts/actions.js"),
		domains: await import("../app/(app)/domains/actions.js"),
		sendBatchRoute: await import("../app/api/jobs/send-batch/route.js"),
		webhook: await import("../app/api/webhooks/ses-own/[accountId]/route.js"),
		ownSes: await import("../lib/own-ses.js"),
		Account: (await import("../models/Account.js")).default,
		Alert: (await import("../models/Alert.js")).default,
		Campaign: (await import("../models/Campaign.js")).default,
		Domain: (await import("../models/Domain.js")).default,
		Message: (await import("../models/Message.js")).default,
		Suppression: (await import("../models/Suppression.js")).default,
		GlobalSuppression: (await import("../models/GlobalSuppression.js")).default,
	};
});

after(() => app?.stop());

describe("rules", () => {
	test("keys look like AWS's, and only a domain verified in their AWS account sends while their SES is in charge", () => {
		assert.equal(isAccessKeyId("AKIAIOSFODNN7EXAMPLE"), true);
		for (const value of ["AKIA123", "akiaiosfodnn7example", "AKIAIOSFODNN7EXAMPLE1", ""]) assert.equal(isAccessKeyId(value), false, value);
		assert.equal(isSecretAccessKey("a".repeat(40)), true);
		assert.equal(isSecretAccessKey("a".repeat(39)), false);

		assert.equal(isOwnSesInCharge({ ownSes: { status: "pending" } }), false);
		assert.equal(isOwnSesInCharge({ ownSes: { status: "active" } }), true);
		assert.equal(isOwnSesInCharge({ ownSes: { status: "broken" } }), true, "a broken connection waits, it doesn't fall back");
		assert.equal(isOwnSesInCharge({}), false);

		const active = { ownSes: { status: "active" } };
		const domains = [{ domain: "mine.com", ownSes: { verified: true } }, { domain: "other.com" }];
		assert.equal(getOwnSesSenderProblem(active, { identity: "mine.com", isShared: false }, domains), null);
		assert.match(getOwnSesSenderProblem(active, { identity: "other.com", isShared: false }, domains), /other\.com/);
		assert.ok(getOwnSesSenderProblem(active, { identity: "x.mailcheapmail.com", isShared: true }, domains));
		assert.equal(getOwnSesSenderProblem({ ownSes: { status: "pending" } }, { identity: "other.com", isShared: false }, domains), null);
	});

	test("their SES in charge lifts the monthly email allowance, never the subscriber limit", () => {
		const base = { plan: "own-starter", subscriptionStatus: "active" };
		const limits = getAccountLimits(base);
		assert.equal(limits.emails, 2000);
		const active = getAccountLimits({ ...base, ownSes: { status: "active" } });
		assert.equal(active.emails, null);
		assert.equal(active.subscribers, limits.subscribers);
		assert.equal(getAccountLimits({ ...base, ownSes: { status: "pending" } }).emails, 2000);
	});
});

describe("connecting", () => {
	test("isn't offered while OWN_SES_OFFERED is off", async () => {
		const user = await customer("own-off@example.com", "own-off");
		addOwnAwsAccount(newKey());
		process.env.OWN_SES_OFFERED = "false";
		try {
			assert.deepEqual(await connect(user), { error: "Connecting your own Amazon SES isn't available" });
		} finally {
			process.env.OWN_SES_OFFERED = "true";
		}
		assert.equal((await account(user)).ownSes?.status ?? null, null, "nothing was connected");
	});

	test("checks the keys, saves them encrypted and sets up a topic, configuration set, tenant and identity in their AWS account", async () => {
		const user = await customer("own-connect@example.com", "own-connect");
		const accessKeyId = newKey();
		const aws = addOwnAwsAccount(accessKeyId, { maxSendRate: 40 });
		assert.deepEqual(await connect(user, { accessKeyId }), { ok: true, status: "pending" });

		const saved = await account(user);
		const names = getOwnSesNames(user.accountId);
		assert.equal(saved.ownSes.status, "pending");
		assert.equal(saved.ownSes.keyHint, accessKeyId.slice(-4));
		assert.equal(saved.ownSes.maxSendRate, 40);
		assert.equal(JSON.stringify(saved).includes(accessKeyId), false, "the access key ID is encrypted");
		assert.equal(JSON.stringify(saved).includes(SECRET), false, "the secret is encrypted");
		assert.equal(saved.ownSes.topicArn, `arn:aws:sns:eu-west-1:444455556666:${names.topicName}`);
		assert.equal(aws.state.topics.get(saved.ownSes.topicArn).endpoint, `${process.env.APP_URL}/api/webhooks/ses-own/${user.accountId}`);
		assert.ok(aws.state.configurationSets.has(names.configurationSet));
		assert.ok(aws.state.tenants.has(names.tenantName));
		assert.equal(aws.state.identities.get(user.domain).mailFromDomain, `bounce-own.${user.domain}`, "next to Clicksender's bounce.<domain>");
		assert.ok(aws.state.associations.get(names.tenantName).has(`identity/${user.domain}`));
		assert.equal((await m.Domain.findOne({ accountId: user.accountId }).lean()).ownSes.createdByClicksender, true);

		const shown = m.ownSes.describeOwnSes(saved, await m.Domain.find({ accountId: user.accountId }).lean());
		assert.equal(JSON.stringify(shown).includes(accessKeyId), false);
		assert.equal(shown.domains[0].records.length, 4, "its 3 DKIM records and the MAIL FROM's MX");

		assert.match((await connect(user, { accessKeyId: newKey() })).error, /already connected/);
	});

	test("refuses keys AWS refuses, a sandbox account, a paused one and keys that don't look right, and saves nothing", async () => {
		const user = await customer("own-refused@example.com", "own-refused");
		assert.match((await connect(user, { accessKeyId: newKey() })).error, /Check the key and the IAM policy/);
		const sandbox = newKey();
		addOwnAwsAccount(sandbox, { productionAccess: false });
		assert.match((await connect(user, { accessKeyId: sandbox })).error, /sandbox/);
		const paused = newKey();
		addOwnAwsAccount(paused, { sendingEnabled: false });
		assert.match((await connect(user, { accessKeyId: paused })).error, /paused/);
		assert.match((await connect(user, { accessKeyId: "AKIA123" })).error, /access key ID/);
		assert.match((await connect(user, { accessKeyId: newKey(), region: "mars-1" })).error, /region/);
		assert.match((await connect(user, { accessKeyId: newKey(), secretAccessKey: "short" })).error, /secret access key/);
		assert.equal((await account(user)).ownSes?.status, undefined);
	});

	test("needs a plan", async () => {
		const user = await signIn("own-noplan@example.com");
		const accessKeyId = newKey();
		addOwnAwsAccount(accessKeyId);
		assert.match((await connect(user, { accessKeyId })).error, /Pick a plan/);
	});
});

describe("sending", () => {
	test("pending sends through Clicksender; active sends every email with their keys, uncapped, and tells the owner once", async () => {
		const user = await customer("own-send@example.com", "own-send");
		const accessKeyId = newKey();
		addOwnAwsAccount(accessKeyId);
		await connect(user, { accessKeyId });
		const platformBefore = sent.length;
		await sendToReaders(user, 1);
		assert.equal(sent.length, platformBefore + 1, "pending: Clicksender's SES");

		verifyOwnIdentity(accessKeyId, user.domain);
		assert.deepEqual(await as(user, () => m.actions.checkOwnSesAction()), { ok: true, status: "active" });
		assert.equal(await m.Alert.countDocuments({ accountId: user.accountId, key: `own-ses-active:${user.accountId}` }), 1);
		assert.deepEqual(await as(user, () => m.actions.checkOwnSesAction()), { ok: true, status: "active" });
		assert.equal(await m.Alert.countDocuments({ accountId: user.accountId, key: `own-ses-active:${user.accountId}` }), 1, "once");

		// Past the plan's 2,000 emails: their own SES pays for these.
		await m.Account.updateOne({ _id: user.accountId }, { $set: { "usage.emailsSent": 5000 } });
		const ownBefore = ownAws.sent.length;
		const id = await sendToReaders(user, 3);
		assert.equal(sent.length, platformBefore + 1, "nothing more through Clicksender");
		const own = ownAws.sent.slice(ownBefore);
		assert.equal(own.length, 3);
		const names = getOwnSesNames(user.accountId);
		for (const email of own) {
			assert.equal(email.tenantName, names.tenantName);
			assert.equal(email.configurationSet, names.configurationSet);
			assert.equal(email.tags.find(({ name }) => name === "account_id").value, String(user.accountId));
		}
		const messages = await m.Message.find({ accountId: user.accountId, campaignId: id }).lean();
		assert.deepEqual(
			messages.map(({ via, status }) => [via, status]),
			messages.map(() => ["own", "sent"])
		);
		assert.equal((await m.Campaign.findOne({ accountId: user.accountId, _id: id }).lean()).status, "sent");
	});

	test("while active, a shared address or a domain not verified in their AWS account can't send", async () => {
		const user = await customer("own-shared@example.com", "own-shared");
		await connectActive(user);
		const saved = await as(user, () =>
			m.newsletters.saveNewsletter(
				null,
				form({ id: user.newsletterId, name: "own-shared", slug: "own-shared", fromEmail: "hello@own-shared.mailcheapmail.com", postalAddress: "1 Main St, Paris", archiveEnabled: "on" })
			)
		);
		const id = await draft(user);
		const result = await as(user, () => m.campaigns.sendTestCampaign(id));
		assert.ok(saved?.error || result?.error, "refused at save or at send");
	});

	test("keys AWS refuses mid-send pause the send and tell the owner; nothing falls back to Clicksender", async () => {
		const user = await customer("own-broken@example.com", "own-broken");
		const { aws } = await connectActive(user);
		aws.refused = "InvalidClientTokenId";
		const platformBefore = sent.length;
		const emailsBefore = platformEmails.length;
		const id = await sendToReaders(user, 2);
		assert.equal(sent.length, platformBefore, "nothing through Clicksender's SES");
		assert.equal((await account(user)).ownSes.status, "broken");
		const campaign = await m.Campaign.findOne({ accountId: user.accountId, _id: id }).lean();
		assert.equal(campaign.status, "paused");
		assert.equal(await m.Alert.countDocuments({ accountId: user.accountId, key: `own-ses-broken:${user.accountId}` }), 1);
		const told = platformEmails.slice(emailsBefore).filter(({ to }) => to.includes("own-broken@example.com"));
		assert.ok(told.some(({ subject }) => /Amazon SES refused/.test(subject)), "the owner, by email");
		assert.equal(told.some(({ text }) => text.includes(SECRET)), false);

		// Fixed in AWS: checking again brings it back.
		aws.refused = null;
		assert.deepEqual(await as(user, () => m.actions.checkOwnSesAction()), { ok: true, status: "active" });
	});

	test("their SES refusing an email over its own setup pauses the send for its owner, never for the admins", async () => {
		const user = await customer("own-rejects@example.com", "own-rejects");
		const { aws } = await connectActive(user);
		aws.rejectSend = "MessageRejected";
		const adminAlerts = await m.Alert.countDocuments({ accountId: null });
		const platformBefore = sent.length;
		const id = await sendToReaders(user, 1);
		const campaign = await m.Campaign.findOne({ accountId: user.accountId, _id: id }).lean();
		assert.equal(campaign.status, "paused");
		assert.match(campaign.pauseReason, /Your Amazon SES refused the email \(MessageRejected\)/);
		assert.equal(await m.Alert.countDocuments({ accountId: null }), adminAlerts, "nothing for the admins");
		assert.equal(sent.length, platformBefore);
		assert.equal((await account(user)).ownSes.status, "active", "the keys still work");
	});

	test("bounces and complaints turned off in their AWS account pause sending at the hourly check, until they're back", async () => {
		const user = await customer("own-events-off@example.com", "own-events-off");
		const { aws } = await connectActive(user);
		const names = getOwnSesNames(user.accountId);
		aws.state.destinations.get(names.configurationSet).enabled = false;
		await m.Account.updateOne({ _id: user.accountId }, { $set: { "ownSes.checkedAt": new Date(Date.now() - 2 * 3_600_000) } });
		const { checked } = await m.ownSes.recheckOwnSesConnections();
		assert.ok(checked >= 1);
		const saved = await account(user);
		assert.equal(saved.ownSes.status, "broken");
		assert.match(saved.ownSes.statusReason, /stopped sending its bounces and complaints/);
		assert.equal(await m.Alert.countDocuments({ accountId: user.accountId, key: `own-ses-broken:${user.accountId}` }), 1);

		const platformBefore = sent.length;
		const ownBefore = ownAws.sent.length;
		const id = await sendToReaders(user, 1);
		assert.equal((await m.Campaign.findOne({ accountId: user.accountId, _id: id }).lean()).status, "paused");
		assert.deepEqual([sent.length, ownAws.sent.length], [platformBefore, ownBefore], "nothing went out anywhere");

		aws.state.topics.get(saved.ownSes.topicArn).endpoint = "https://elsewhere.example.com/";
		aws.state.destinations.get(names.configurationSet).enabled = true;
		assert.deepEqual(await as(user, () => m.actions.checkOwnSesAction()), { ok: true, status: "active" }, "subscribed again");
	});

	test("disconnecting goes back to Clicksender's SES from the next send, and cleans up what it created in their AWS account", async () => {
		const user = await customer("own-leave@example.com", "own-leave");
		const { aws } = await connectActive(user);
		assert.deepEqual(await as(user, () => m.actions.disconnectOwnSesAction()), { ok: true });
		const names = getOwnSesNames(user.accountId);
		assert.equal(aws.state.tenants.has(names.tenantName), false);
		assert.equal(aws.state.configurationSets.has(names.configurationSet), false);
		assert.equal(aws.state.topics.size, 0);
		assert.equal(aws.state.identities.has(user.domain), false, "Clicksender created it, so it goes");
		const saved = await account(user);
		assert.equal(saved.ownSes, undefined);
		assert.equal((await m.Domain.findOne({ accountId: user.accountId }).lean()).ownSes, undefined);

		const platformBefore = sent.length;
		const ownBefore = ownAws.sent.length;
		await sendToReaders(user, 1);
		assert.equal(sent.length, platformBefore + 1);
		assert.equal(ownAws.sent.length, ownBefore);
		assert.match((await as(user, () => m.actions.disconnectOwnSesAction())).error, /isn't connected/);
	});

	test("an identity they already had in AWS stays theirs: its MAIL FROM untouched and kept on disconnect", async () => {
		const user = await customer("own-kept@example.com", "own-kept");
		const accessKeyId = newKey();
		const aws = addOwnAwsAccount(accessKeyId);
		aws.state.identities.set(user.domain, { verified: true, dkimStatus: "SUCCESS", mailFromStatus: "SUCCESS", mailFromDomain: `mail.${user.domain}` });
		assert.deepEqual(await connect(user, { accessKeyId }), { ok: true, status: "active" });
		assert.equal(aws.state.identities.get(user.domain).mailFromDomain, `mail.${user.domain}`);
		await as(user, () => m.actions.disconnectOwnSesAction());
		assert.ok(aws.state.identities.has(user.domain));
	});
});

describe("events", () => {
	const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
	const CERT_URL = "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-0123456789abcdef0123456789abcdef.pem";

	function signed(message) {
		const unsigned = { SigningCertURL: CERT_URL, SignatureVersion: "2", ...message };
		return { ...unsigned, Signature: crypto.createSign("RSA-SHA256").update(buildSigningString(unsigned)).sign(privateKey, "base64") };
	}

	function notification(topicArn, event) {
		return signed({ Type: "Notification", MessageId: crypto.randomUUID(), TopicArn: topicArn, Message: JSON.stringify(event), Timestamp: new Date().toISOString() });
	}

	function post(accountId, body) {
		return m.webhook.POST(jsonRequest(`/api/webhooks/ses-own/${accountId}`, { method: "POST", body }), { params: Promise.resolve({ accountId: String(accountId) }) });
	}

	function bounceOf(message, accountId = message.accountId) {
		return {
			eventType: "Bounce",
			mail: { messageId: message.providerMessageId, destination: [message.email], tags: { account_id: [String(accountId)], message_id: [String(message._id)] } },
			bounce: { bounceType: "Permanent", bounceSubType: "General", bouncedRecipients: [{ emailAddress: message.email }] },
		};
	}

	before(() => {
		const fetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => (String(input) === CERT_URL ? new Response(publicKey.export({ type: "spki", format: "pem" })) : fetch(input, init));
	});

	test("their topic's bounces land in their account only; another topic, account or tag is refused, and the never-email list stays Clicksender's", async () => {
		const alice = await customer("own-events-a@example.com", "own-events-a");
		const bob = await customer("own-events-b@example.com", "own-events-b");
		await connectActive(alice);
		await connectActive(bob);
		const id = await sendToReaders(alice, 2);
		const [first, second] = await m.Message.find({ accountId: alice.accountId, campaignId: id }).lean();
		const aliceTopic = (await account(alice)).ownSes.topicArn;
		const bobTopic = (await account(bob)).ownSes.topicArn;

		assert.equal((await post(alice.accountId, notification(bobTopic, bounceOf(first)))).status, 403, "bob's topic on alice's URL");
		assert.equal((await post(bob.accountId, notification(bobTopic, bounceOf(first)))).status, 200);
		assert.equal((await m.Message.findOne({ accountId: alice.accountId, _id: first._id }).lean()).status, "sent", "tagged with alice, on bob's URL: ignored");
		const forged = { ...notification(aliceTopic, bounceOf(first)), Message: JSON.stringify(bounceOf(second)) };
		assert.equal((await post(alice.accountId, forged)).status, 400, "a signature that doesn't match");
		assert.equal((await post("64f1a2b3c4d5e6f7a8b9c0d1", notification(aliceTopic, bounceOf(first)))).status, 404, "no such account");
		assert.equal((await post("not-an-id", notification(aliceTopic, bounceOf(first)))).status, 404);

		const suppressedBefore = await m.GlobalSuppression.countDocuments({});
		assert.equal((await post(alice.accountId, notification(aliceTopic, bounceOf(first)))).status, 200);
		assert.equal((await m.Message.findOne({ accountId: alice.accountId, _id: first._id }).lean()).status, "bounced");
		assert.ok(await m.Suppression.exists({ accountId: alice.accountId, email: first.email }));
		assert.equal(await m.GlobalSuppression.countDocuments({}), suppressedBefore, "nothing on the global list");
		assert.equal(await m.Suppression.countDocuments({ accountId: bob.accountId }), 0);
	});

	test("opens, clicks, and events without the email's SES id or for an email Clicksender's SES sent change nothing", async () => {
		const user = await customer("own-forged@example.com", "own-forged");
		const accessKeyId = newKey();
		addOwnAwsAccount(accessKeyId);
		await connect(user, { accessKeyId });
		const platformId = await sendToReaders(user, 1);
		verifyOwnIdentity(accessKeyId, user.domain);
		await as(user, () => m.actions.checkOwnSesAction());
		const ownId = await sendToReaders(user, 1);
		const [platform] = await m.Message.find({ accountId: user.accountId, campaignId: platformId }).lean();
		const [own] = await m.Message.find({ accountId: user.accountId, campaignId: ownId }).lean();
		assert.equal(own.via, "own");
		const topic = (await account(user)).ownSes.topicArn;
		const tags = (message) => ({ account_id: [String(user.accountId)], message_id: [String(message._id)] });

		const forged = [
			{ eventType: "Open", mail: { messageId: own.providerMessageId, tags: tags(own) }, open: { timestamp: new Date().toISOString() } },
			{ eventType: "Click", mail: { messageId: own.providerMessageId, tags: tags(own) }, click: { link: "https://example.org" } },
			{ ...bounceOf(own), mail: { destination: [own.email], tags: tags(own) } },
			{ ...bounceOf(own), mail: { ...bounceOf(own).mail, messageId: "someone-else" } },
			bounceOf(platform),
		];
		for (const event of forged) assert.equal((await post(user.accountId, notification(topic, event))).status, 200);
		for (const message of [own, platform]) {
			const fresh = await m.Message.findOne({ accountId: user.accountId, _id: message._id }).lean();
			assert.equal(fresh.status, "sent", String(message.via));
			assert.equal(fresh.openedAt ?? null, null);
		}
		assert.equal(await m.Suppression.countDocuments({ accountId: user.accountId }), 0);
	});

	test("one account's session can't reach another's connection", async () => {
		const carol = await customer("own-carol@example.com", "own-carol");
		const dave = await customer("own-dave@example.com", "own-dave");
		await connectActive(dave);
		assert.match((await as(carol, () => m.actions.disconnectOwnSesAction())).error, /isn't connected/);
		assert.equal((await account(dave)).ownSes.status, "active");
		assert.deepEqual(await as(carol, () => m.actions.checkOwnSesAction()), { ok: true, status: null });
	});
});

test("the Domains page's records and calls never carry the secret", () => {
	assert.equal(JSON.stringify(calls).includes(SECRET), false);
	assert.equal(state.failNext, null);
});
