import "server-only";
import crypto from "node:crypto";
import { scoped } from "@/lib/account-scope";
import { codedError } from "@/lib/account-state";
import { sendAlert } from "@/lib/alerts";
import { getAppUrl } from "@/lib/config";
import { decryptSecret, encryptSecret } from "@/lib/credentials";
import { connectDb } from "@/lib/db";
import { SEND_OUTCOMES, providerError } from "@/lib/email-provider/outcomes";
import { getSendErrorAction } from "@/lib/sending-rules";
import {
	OWN_SES_MAIL_FROM_PREFIX,
	OWN_SES_REGIONS,
	describeOwnKeysRefusal,
	getKeyHint,
	getOwnSesNames,
	isAccessKeyId,
	isOwnKeysRefusal,
	isOwnSesInCharge,
	isSecretAccessKey,
} from "@/lib/own-ses-rules";
import { isSharedSendingDomain } from "@/lib/sender-rules";
import {
	associateTenantResources,
	createConfigurationSet,
	createDomainIdentity,
	createEventsTopic,
	createOwnSesContext,
	createTenant,
	deleteConfigurationSet,
	deleteDomainIdentity,
	deleteEventsTopic,
	deleteTenant,
	dissociateTenantIdentity,
	getDomainIdentity,
	inspectSesKeys,
	readOwnEventsSetup,
	sendSesEmail,
	subscribeEventsTopic,
} from "@/lib/ses";
import Account from "@/models/Account";
import Domain from "@/models/Domain";

// A customer's own Amazon SES: Clicksender sends their emails with their IAM keys, from a tenant and configuration set
// it creates in their AWS account, and reads their events from an SNS topic there subscribed to
// /api/webhooks/ses-own/<accountId>. Statuses and names: lib/own-ses-rules.js. Their keys are only decrypted here,
// never logged, and never leave the server.
const CONTEXT_TTL_MS = 5 * 60_000;
const contexts = new Map();
// Their own SES's rate, within what send-rate.js accepts.
const MAX_LANE_RATE = 1000;

function credentialContext(accountId) {
	return `own-ses:${accountId}`;
}

function fail(message) {
	return codedError({ code: "validation_failed", message });
}

export function getOwnSesWebhookUrl(accountId) {
	return `${getAppUrl()}/api/webhooks/ses-own/${accountId}`;
}

async function loadAccount(accountId, { withKeys = false } = {}) {
	await connectDb();
	// Keys are select: false, and an inclusion of ownSes next to them collides.
	const query = Account.findById(accountId).select(withKeys ? "+ownSes.accessKeyId +ownSes.secretAccessKey" : { ownSes: 1 });
	return query.lean();
}

function toContext(accountId, ownSes) {
	const accessKeyId = decryptSecret(ownSes.accessKeyId, { context: credentialContext(accountId) });
	const secretAccessKey = decryptSecret(ownSes.secretAccessKey, { context: credentialContext(accountId) });
	const key = crypto.createHash("sha256").update(`${accountId}:${accessKeyId}:${ownSes.connectedAt?.toISOString?.() ?? ""}`).digest("hex").slice(0, 16);
	return createOwnSesContext({
		key,
		region: ownSes.region,
		accessKeyId,
		secretAccessKey,
		awsAccountId: ownSes.awsAccountId,
		topicArn: ownSes.topicArn ?? null,
	});
}

// The account's own SES context, cached a few minutes per server instance. Disconnecting forgets it here at once; other
// instances stop using it within the cache's time, and their sends find the account disconnected before that.
export async function getOwnSesContext(accountId) {
	const id = String(accountId);
	const hit = contexts.get(id);
	if (hit && hit.expiresAt > Date.now()) return hit.context;
	const account = await loadAccount(id, { withKeys: true });
	if (!account?.ownSes?.accessKeyId) throw new Error("The account's own Amazon SES isn't connected");
	const context = toContext(id, account.ownSes);
	contexts.set(id, { context, expiresAt: Date.now() + CONTEXT_TTL_MS });
	return context;
}

function forgetContext(accountId) {
	contexts.delete(String(accountId));
}

// What the dashboard and the API show: never the keys, only the last 4 characters of the access key ID.
export function describeOwnSes(account, domains = []) {
	const ownSes = account?.ownSes;
	if (!ownSes?.status) return { connected: false, status: null };
	return {
		connected: true,
		status: ownSes.status,
		statusReason: ownSes.statusReason ?? null,
		region: ownSes.region,
		keyHint: ownSes.keyHint ?? null,
		maxSendRate: ownSes.maxSendRate ?? null,
		connectedAt: ownSes.connectedAt ?? null,
		domains: domains
			.filter(({ domain }) => !isSharedSendingDomain(domain))
			.map(({ domain, ownSes: own }) => ({
				domain,
				verified: Boolean(own?.verified),
				records: own?.records ?? [],
				error: own?.error ?? null,
			})),
	};
}

// The account's own domains, without the shared addresses' subdomains: those always send through Clicksender.
function findOwnDomains(accountId) {
	return Domain.find(scoped(accountId)).select({ domain: 1, verified: 1, ownSes: 1 }).lean();
}

async function readKeys({ region, accessKeyId, secretAccessKey }) {
	if (!OWN_SES_REGIONS.includes(region)) throw fail("Pick the AWS region your Amazon SES sends from");
	if (!isAccessKeyId(accessKeyId)) throw fail("That access key ID doesn't look right: it starts with AKIA and has 20 characters");
	if (!isSecretAccessKey(secretAccessKey)) throw fail("That secret access key doesn't look right: it has 40 characters");
	let found;
	try {
		found = await inspectSesKeys({ region, accessKeyId, secretAccessKey });
	} catch (error) {
		if (isOwnKeysRefusal(error)) throw fail(`${describeOwnKeysRefusal(error)}. Check the key and the IAM policy, then try again.`);
		throw fail("AWS didn't answer. Try again in a minute.");
	}
	if (!found.sendingEnabled) throw fail("Sending is paused on this AWS account. Turn it back on in the SES console first.");
	if (!found.productionAccess) {
		throw fail("This SES account is still in the sandbox, where it only emails verified addresses. Request production access in the SES console first.");
	}
	return found;
}

// Saves the keys once AWS accepted them, then creates what sending needs in their AWS account. Pending until their
// domains are verified there too (checkOwnSes).
export async function connectOwnSes(account, { region, accessKeyId, secretAccessKey }) {
	await connectDb();
	const current = await loadAccount(account._id);
	if (current?.ownSes?.status) throw fail("Your Amazon SES is already connected. Disconnect it first to use other keys.");
	const found = await readKeys({ region, accessKeyId, secretAccessKey });
	const names = getOwnSesNames(account._id);
	const context = credentialContext(account._id);
	const ownSes = {
		status: "pending",
		region,
		accessKeyId: encryptSecret(accessKeyId, { context }),
		secretAccessKey: encryptSecret(secretAccessKey, { context }),
		keyHint: getKeyHint(accessKeyId),
		awsAccountId: found.awsAccountId,
		tenantName: names.tenantName,
		configurationSet: names.configurationSet,
		maxSendRate: found.maxSendRate,
		productionAccess: found.productionAccess,
		connectedAt: new Date(),
	};
	// Only while nothing is connected: two connects at once keep the first.
	const { modifiedCount } = await Account.updateOne({ _id: account._id, "ownSes.status": null }, { $set: { ownSes } });
	if (!modifiedCount) throw fail("Your Amazon SES is already connected. Disconnect it first to use other keys.");
	forgetContext(account._id);
	await setUpOwnSes(account._id);
	return checkOwnSes(account._id);
}

// The topic, configuration set and tenant in their AWS account. Each step is safe to repeat: a failed one is finished by
// the next check.
async function setUpOwnSes(accountId) {
	const account = await loadAccount(accountId);
	const ownSes = account?.ownSes;
	if (!ownSes?.status) return;
	try {
		let context = await getOwnSesContext(accountId);
		if (!ownSes.topicArn) {
			const { topicName } = getOwnSesNames(accountId);
			await createEventsTopic(
				topicName,
				{
					endpoint: getOwnSesWebhookUrl(accountId),
					onCreated: (topicArn) => Account.updateOne({ _id: accountId, "ownSes.status": { $ne: null } }, { $set: { "ownSes.topicArn": topicArn } }),
				},
				context
			);
			forgetContext(accountId);
			context = await getOwnSesContext(accountId);
		} else {
			await subscribeEventsTopic(ownSes.topicArn, getOwnSesWebhookUrl(accountId), context);
		}
		await createConfigurationSet(ownSes.configurationSet, context);
		if (!ownSes.tenantArn) {
			const { tenantArn } = await createTenant(ownSes.tenantName, { accountId }, context);
			await Account.updateOne({ _id: accountId, "ownSes.status": { $ne: null } }, { $set: { "ownSes.tenantArn": tenantArn } });
		}
		await associateTenantResources(ownSes.tenantName, { configurationSets: [ownSes.configurationSet] }, context);
		for (const domain of await findOwnDomains(accountId)) {
			if (!isSharedSendingDomain(domain.domain)) await addOwnDomain(accountId, domain.domain, context);
		}
	} catch (error) {
		if (isOwnKeysRefusal(error)) return markOwnSesBroken(accountId, error);
		console.error(`[own-ses] Setting up account ${accountId}'s Amazon SES failed: ${error?.name ?? "Error"}`);
		await Account.updateOne(
			{ _id: accountId, "ownSes.status": "pending" },
			{ $set: { "ownSes.statusReason": "Setting up your Amazon SES didn't finish. It's tried again at the next check." } }
		);
	}
}

// One domain in their AWS account, with its MAIL FROM on bounce-own.<domain> so both providers' records can be in DNS at
// once. An identity they had already keeps its own settings, and stays theirs when they disconnect.
async function addOwnDomain(accountId, domain, context) {
	const account = await loadAccount(accountId);
	const ownSes = account?.ownSes;
	if (!ownSes?.status) return;
	const { created } = await createDomainIdentity(
		domain,
		{ configurationSet: ownSes.configurationSet, mailFromDomain: `${OWN_SES_MAIL_FROM_PREFIX}.${domain}`, keepExisting: true },
		context
	);
	await associateTenantResources(ownSes.tenantName, { identities: [domain] }, context);
	if (created) await Domain.updateOne(scoped(accountId, { domain }), { $set: { "ownSes.createdByClicksender": true } });
}

// A domain added on the Domains page while their SES is connected goes there too. Never throws: the next check retries.
export async function addDomainToOwnSes(account, domain) {
	if (!account?.ownSes?.status || isSharedSendingDomain(domain)) return;
	try {
		await addOwnDomain(account._id, domain, await getOwnSesContext(account._id));
	} catch (error) {
		if (isOwnKeysRefusal(error)) await markOwnSesBroken(account._id, error);
		else console.error(`[own-ses] Adding a domain to account ${account._id}'s Amazon SES failed: ${error?.name ?? "Error"}`);
	}
}

// A domain removed from the account: from their AWS account too, when Clicksender created it there.
export async function removeDomainFromOwnSes(account, domain) {
	if (!account?.ownSes?.status) return;
	try {
		const context = await getOwnSesContext(account._id);
		await dissociateTenantIdentity(account.ownSes.tenantName, domain.domain, context);
		if (domain.ownSes?.createdByClicksender) await deleteDomainIdentity(domain.domain, context);
	} catch (error) {
		console.error(`[own-ses] Removing a domain from account ${account._id}'s Amazon SES failed: ${error?.name ?? "Error"}`);
	}
}

// Reads each domain in their AWS account and moves the connection: active once every domain verified at Clicksender is
// verified there too, and at least one is. A broken connection is tried again: their keys working again makes it
// pending or active.
export async function checkOwnSes(accountId) {
	await connectDb();
	let account = await loadAccount(accountId);
	if (!account?.ownSes?.status) return describeOwnSes(account);
	if (account.ownSes.status === "broken" || account.ownSes.statusReason) {
		const isBack = await recheckKeys(accountId);
		if (!isBack) return describeOwnSes(await loadAccount(accountId), await findOwnDomains(accountId));
		await setUpOwnSes(accountId);
		account = await loadAccount(accountId);
		if (account?.ownSes?.status === "broken") return describeOwnSes(account, await findOwnDomains(accountId));
	}
	let context;
	try {
		context = await getOwnSesContext(accountId);
	} catch {
		return describeOwnSes(account, await findOwnDomains(accountId));
	}
	const domains = (await findOwnDomains(accountId)).filter(({ domain }) => !isSharedSendingDomain(domain));
	for (const domain of domains) {
		const found = await getDomainIdentity(domain.domain, context);
		if (found.missing) {
			await addDomainToOwnSes(account, domain.domain);
			continue;
		}
		const ownSes = found.error
			? { ...domain.ownSes, error: "AWS didn't answer for this domain", checkedAt: new Date() }
			: {
					createdByClicksender: domain.ownSes?.createdByClicksender,
					verified: found.verified && found.dkimStatus === "SUCCESS",
					dkimStatus: found.dkimStatus,
					mailFromStatus: found.mailFromStatus,
					records: found.records,
					checkedAt: new Date(),
				};
		await Domain.updateOne(scoped(accountId, { _id: domain._id }), { $set: { ownSes } });
	}
	const events = await readEvents(accountId, account.ownSes, context);
	const fresh = await findOwnDomains(accountId);
	await updateStatus(accountId, fresh, events);
	return describeOwnSes(await loadAccount(accountId), fresh);
}

// Their keys again, after AWS refused them or setting up failed: true when they work.
async function recheckKeys(accountId) {
	const account = await loadAccount(accountId, { withKeys: true });
	let found;
	try {
		const { accessKeyId, secretAccessKey } = toContext(accountId, account.ownSes).credentials;
		found = await inspectSesKeys({ region: account.ownSes.region, accessKeyId, secretAccessKey });
	} catch (error) {
		if (isOwnKeysRefusal(error)) await markOwnSesBroken(accountId, error);
		return false;
	}
	if (!found.sendingEnabled || !found.productionAccess) {
		await markOwnSesBroken(accountId, { name: "SendingPausedException" });
		return false;
	}
	await Account.updateOne(
		{ _id: accountId, "ownSes.status": { $ne: null } },
		{ $set: { "ownSes.status": "pending", "ownSes.maxSendRate": found.maxSendRate, "ownSes.checkedAt": new Date() }, $unset: { "ownSes.statusReason": 1 } }
	);
	forgetContext(accountId);
	return true;
}

// Their bounces and complaints are what pauses a send that goes wrong, and they come from their own AWS account, where
// they can be turned off: null when AWS didn't say.
async function readEvents(accountId, ownSes, context) {
	if (!ownSes.topicArn) return { publishes: false, subscription: "missing" };
	try {
		return await readOwnEventsSetup(ownSes.configurationSet, { topicArn: ownSes.topicArn, endpoint: getOwnSesWebhookUrl(accountId) }, context);
	} catch (error) {
		if (isOwnKeysRefusal(error)) await markOwnSesBroken(accountId, error);
		else console.error(`[own-ses] Reading account ${accountId}'s Amazon SES events setup failed: ${error?.name ?? "Error"}`);
		return null;
	}
}

async function updateStatus(accountId, domains, events) {
	const own = domains.filter(({ domain }) => !isSharedSendingDomain(domain));
	const isVerified = own.some(({ ownSes }) => ownSes?.verified) && own.filter(({ verified }) => verified).every(({ ownSes }) => ownSes?.verified);
	const isReady = isVerified && events?.publishes && events.subscription === "confirmed";
	const account = await loadAccount(accountId);
	const status = account?.ownSes?.status;
	if (!status || status === "broken") return;
	if (status === "active" && events && (!events.publishes || events.subscription === "missing")) {
		return markOwnSesBroken(accountId, { name: "OwnEventsOff" });
	}
	await Account.updateOne({ _id: accountId, "ownSes.status": status }, { $set: { "ownSes.checkedAt": new Date() } });
	if (isReady && status === "pending") {
		const { modifiedCount } = await Account.updateOne(
			{ _id: accountId, "ownSes.status": "pending" },
			{ $set: { "ownSes.status": "active", "ownSes.activeAt": new Date() } }
		);
		if (modifiedCount) {
			await sendAlert({
				accountId,
				key: `own-ses-active:${accountId}`,
				title: "Your Amazon SES sends your emails now",
				detail: "Every domain is verified in your AWS account, so your emails go out with your own keys from now on.",
				path: "/domains",
			});
		}
	}
}

// AWS refused their keys or paused their account: sends wait, and the owner hears of it once.
export async function markOwnSesBroken(accountId, error) {
	const reason = describeOwnKeysRefusal(error);
	const { modifiedCount } = await Account.updateOne(
		{ _id: accountId, "ownSes.status": { $in: ["pending", "active"] } },
		{ $set: { "ownSes.status": "broken", "ownSes.statusReason": reason, "ownSes.checkedAt": new Date() } }
	);
	forgetContext(accountId);
	if (!modifiedCount) return;
	await sendAlert({
		accountId,
		key: `own-ses-broken:${accountId}`,
		title: "Your Amazon SES refused your emails",
		detail: `${reason}, so your sends are paused.`,
		action: "Fix it in AWS and click Check again on the Domains page, or disconnect your Amazon SES to send through Clicksender.",
		path: "/domains",
		isUrgent: true,
	});
}

// Back to the server's own SES from the next batch on. What Clicksender created in their AWS account goes, as far as their
// keys still allow: identities they had before stay.
export async function disconnectOwnSes(account) {
	await connectDb();
	const current = await loadAccount(account._id);
	const ownSes = current?.ownSes;
	if (!ownSes?.status) throw fail("Your Amazon SES isn't connected");
	const domains = await findOwnDomains(account._id);
	try {
		const context = await getOwnSesContext(account._id);
		for (const domain of domains) {
			await dissociateTenantIdentity(ownSes.tenantName, domain.domain, context).catch(() => {});
			if (domain.ownSes?.createdByClicksender) await deleteDomainIdentity(domain.domain, context).catch(() => {});
		}
		await deleteTenant(ownSes.tenantName, context).catch(() => {});
		await deleteConfigurationSet(ownSes.configurationSet, context).catch(() => {});
		if (ownSes.topicArn) await deleteEventsTopic(ownSes.topicArn, context).catch(() => {});
	} catch {
		// Keys AWS refuses, or that don't decrypt any more: what's left in their AWS account is theirs to delete.
	}
	await Account.updateOne({ _id: account._id }, { $unset: { ownSes: 1 } });
	await Domain.updateMany(scoped(account._id), { $unset: { ownSes: 1 } });
	forgetContext(account._id);
	return describeOwnSes(null);
}

function ownKeysError(error) {
	return providerError(SEND_OUTCOMES.ownKeysRefused, `${describeOwnKeysRefusal(error)}: sends wait until it's fixed in AWS`, {
		providerCode: "own_keys_refused",
	});
}

// The account's emails through its own SES: same interface as lib/email-provider's sending part.
export function getOwnSesProvider(account) {
	const accountId = String(account._id);
	return {
		id: "ses-own",
		name: "your Amazon SES",
		via: "own",
		async ensureTenant() {
			const fresh = await loadAccount(accountId);
			const ownSes = fresh?.ownSes;
			if (ownSes?.status === "broken") throw ownKeysError({ name: ownSes.statusReason?.includes("paused") ? "SendingPausedException" : "InvalidClientTokenId" });
			if (!ownSes?.tenantName || !ownSes.configurationSet) throw new Error("The account's own Amazon SES isn't connected");
			return { tenantName: ownSes.tenantName, configurationSet: ownSes.configurationSet };
		},
		getSendLane() {
			const rate = Math.max(1, Math.min(MAX_LANE_RATE, Math.floor(account.ownSes?.maxSendRate ?? 1)));
			return { name: `ses-own-${accountId}`, rate };
		},
		async sendEmail({ tenant, message, email, feedbackId }) {
			const context = await getOwnSesContext(accountId);
			const tags = [
				{ name: "message_id", value: String(message._id) },
				{ name: "account_id", value: accountId },
				{ name: "kind", value: message.kind },
				...(message.campaignId ? [{ name: "campaign_id", value: String(message.campaignId) }] : []),
			];
			try {
				const { sesMessageId } = await sendSesEmail(
					{
						...email,
						headers: { ...email.headers, "Feedback-ID": feedbackId },
						tags,
						tenantName: tenant.tenantName,
						configurationSet: tenant.configurationSet,
					},
					context
				);
				return { providerMessageId: sesMessageId };
			} catch (error) {
				if (isOwnKeysRefusal(error)) {
					await markOwnSesBroken(accountId, error);
					throw ownKeysError(error);
				}
				// Their AWS account's setup, which its owner fixes, never a refusal of Clicksender's.
				if (!error?.outcome && getSendErrorAction(error) === "pause") {
					throw providerError(SEND_OUTCOMES.ownSesRejected, `Your Amazon SES refused the email (${error?.name ?? "Error"}): fix it in AWS, then resume`, {
						providerCode: "own_ses_rejected",
					});
				}
				throw error;
			}
		},
	};
}

// Whether a from address's domain sends with the account's own keys: theirs, verified in their AWS account, while their SES
// is in charge. sender: lib/sender.js's resolved one.
export function isOwnRoute(account, sender) {
	return isOwnSesInCharge(account) && Boolean(sender?.identity) && !sender.isShared;
}

// The hourly cron (app/api/cron/clicksender): each connection checked again, so their keys, domains and events turning off in AWS pause their sends
// within the hour. Oldest check first.
const CHECKS_PER_RUN = 100;

export async function recheckOwnSesConnections() {
	await connectDb();
	const due = await Account.find({ "ownSes.status": { $in: ["pending", "active", "broken"] }, "ownSes.checkedAt": { $not: { $gt: new Date(Date.now() - 50 * 60_000) } } })
		.sort({ "ownSes.checkedAt": 1 })
		.limit(CHECKS_PER_RUN)
		.select({ _id: 1 })
		.lean();
	let checked = 0;
	for (const { _id } of due) {
		try {
			await checkOwnSes(_id);
			checked++;
		} catch (error) {
			console.error(`[own-ses] Checking account ${_id}'s Amazon SES failed: ${error?.name ?? "Error"}`);
		}
	}
	return { checked };
}
