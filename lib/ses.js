import "server-only";
import {
	CreateConfigurationSetCommand,
	CreateConfigurationSetEventDestinationCommand,
	CreateEmailIdentityCommand,
	CreateTenantCommand,
	CreateTenantResourceAssociationCommand,
	DeleteConfigurationSetCommand,
	DeleteEmailIdentityCommand,
	DeleteTenantCommand,
	DeleteTenantResourceAssociationCommand,
	GetAccountCommand,
	GetConfigurationSetEventDestinationsCommand,
	GetEmailIdentityCommand,
	GetTenantCommand,
	PutEmailIdentityMailFromAttributesCommand,
	SESv2Client,
	SendEmailCommand,
	UpdateReputationEntityCustomerManagedStatusCommand,
	UpdateReputationEntityPolicyCommand,
} from "@aws-sdk/client-sesv2";
import { CreateTopicCommand, DeleteTopicCommand, ListSubscriptionsByTopicCommand, SNSClient, SubscribeCommand } from "@aws-sdk/client-sns";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { isSendingEnabled } from "@/lib/config";

// Every call to AWS lives in this file, so tests replace it whole (tests/stubs/ses.mjs). Each one works in an SES
// context: the server's own AWS account by default, or a customer's own (createOwnSesContext, lib/own-ses.js).
const CACHE_TTL_MS = 5 * 60_000;
// Reads only: a send that timed out could still have gone out, and the SDK would retry it.
const READ_TIMEOUT_MS = 5000;
const EVENT_TYPES = ["SEND", "REJECT", "BOUNCE", "COMPLAINT", "DELIVERY", "DELIVERY_DELAY", "RENDERING_FAILURE"];
const cache = new Map();
const clients = new Map();

// Only Clicksender's own keys: never the default AWS chain (~/.aws, instance roles), which could belong to
// another AWS account. Vercel reserves the AWS_* names, hence SES_*.
const PLATFORM = Object.freeze({
	key: "platform",
	get region() {
		return process.env.SES_REGION || "us-east-1";
	},
	get credentials() {
		const { SES_ACCESS_KEY_ID: accessKeyId, SES_SECRET_ACCESS_KEY: secretAccessKey } = process.env;
		if (!accessKeyId || !secretAccessKey) throw new Error("SES is not configured (SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY)");
		return { accessKeyId, secretAccessKey };
	},
	get awsAccountId() {
		const id = process.env.SES_AWS_ACCOUNT_ID;
		if (!/^\d{12}$/.test(id ?? "")) throw new Error("SES is not configured (SES_AWS_ACCOUNT_ID)");
		return id;
	},
	get topicArn() {
		const topicArn = process.env.SES_SNS_TOPIC_ARN;
		if (!topicArn) throw new Error("SES is not configured (SES_SNS_TOPIC_ARN)");
		return topicArn;
	},
});

// A customer's own AWS account, from their decrypted keys (lib/own-ses.js). key: changes with the keys, so a client
// built with old ones is never used again. Never log it: it holds their secret.
export function createOwnSesContext({ key, region, accessKeyId, secretAccessKey, awsAccountId, topicArn = null }) {
	return Object.freeze({ key: `own:${key}`, region, credentials: { accessKeyId, secretAccessKey }, awsAccountId, topicArn });
}

function getClient(context, Client = SESv2Client) {
	const id = `${context.key}:${Client.name}`;
	if (!clients.has(id)) {
		if (clients.size > 500) clients.clear();
		clients.set(id, new Client({ region: context.region, credentials: context.credentials }));
	}
	return clients.get(id);
}

function read(command, context = PLATFORM) {
	return getClient(context).send(command, { abortSignal: AbortSignal.timeout(READ_TIMEOUT_MS) });
}

function write(command, context = PLATFORM) {
	return getClient(context).send(command);
}

// Creating what already exists is how retries land here: it counts as done.
async function writeOnce(command, context) {
	try {
		return await write(command, context);
	} catch (error) {
		if (error?.name === "AlreadyExistsException") return null;
		throw error;
	}
}

// Deleting what's gone already counts as done too.
async function deleteOnce(command, context) {
	try {
		await write(command, context);
	} catch (error) {
		if (error?.name !== "NotFoundException") throw error;
	}
}

export function getIdentityArn(identity, context = PLATFORM) {
	return `arn:aws:ses:${context.region}:${context.awsAccountId}:identity/${identity}`;
}

function getConfigurationSetArn(name, context) {
	return `arn:aws:ses:${context.region}:${context.awsAccountId}:configuration-set/${name}`;
}

function getReputationPolicyArn(policy, context) {
	return `arn:aws:ses:${context.region}:aws:reputation-policy/${policy}`;
}

async function cached(key, { fresh }, load) {
	const hit = cache.get(key);
	if (!fresh && hit && hit.expiresAt > Date.now()) return hit.promise;
	const entry = { promise: load(), expiresAt: Date.now() + CACHE_TTL_MS };
	cache.set(key, entry);
	const value = await entry.promise;
	if (value?.error && cache.get(key) === entry) cache.delete(key);
	return value;
}

// The AWS account as a whole, for the admin page.
export function getSesAccount({ fresh = false } = {}) {
	return cached("account", { fresh }, loadSesAccount);
}

async function loadSesAccount(context = PLATFORM) {
	try {
		const account = await read(new GetAccountCommand({}), context);
		return {
			productionAccess: Boolean(account.ProductionAccessEnabled),
			reviewStatus: account.Details?.ReviewDetails?.Status || null,
			sendingEnabled: Boolean(account.SendingEnabled),
			enforcementStatus: account.EnforcementStatus,
			max24HourSend: account.SendQuota?.Max24HourSend ?? 0,
			maxSendRate: account.SendQuota?.MaxSendRate ?? 0,
			sentLast24Hours: account.SendQuota?.SentLast24Hours ?? 0,
		};
	} catch (error) {
		return { error: error.message };
	}
}

// A customer's own AWS account as it is now: the server's own is getSesAccount, cached.
export function readSesAccount(context) {
	return loadSesAccount(context);
}

// Who the keys belong to and what their SES can do, before anything is created with them. Throws AWS's error when the
// keys don't work.
export async function inspectSesKeys({ region, accessKeyId, secretAccessKey }) {
	const credentials = { accessKeyId, secretAccessKey };
	const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
	const identity = await new STSClient({ region, credentials }).send(new GetCallerIdentityCommand({}), { abortSignal: signal });
	const account = await new SESv2Client({ region, credentials }).send(new GetAccountCommand({}), { abortSignal: AbortSignal.timeout(READ_TIMEOUT_MS) });
	return {
		awsAccountId: identity.Account,
		productionAccess: Boolean(account.ProductionAccessEnabled),
		sendingEnabled: Boolean(account.SendingEnabled),
		maxSendRate: account.SendQuota?.MaxSendRate ?? 0,
		max24HourSend: account.SendQuota?.Max24HourSend ?? 0,
	};
}

// The SNS topic a customer's own configuration set publishes to, subscribed to Clicksender's webhook for their account.
// Signature version 2 signs with SHA256. onCreated runs before the subscription, so the webhook knows the topic by the
// time SNS asks it to confirm.
export async function createEventsTopic(name, { endpoint, onCreated }, context) {
	const sns = getClient(context, SNSClient);
	const { TopicArn: topicArn } = await sns.send(new CreateTopicCommand({ Name: name, Attributes: { SignatureVersion: "2" } }));
	await onCreated?.(topicArn);
	await sns.send(new SubscribeCommand({ TopicArn: topicArn, Protocol: "https", Endpoint: endpoint }));
	return topicArn;
}

// Subscribing an endpoint that already is returns its subscription, so this is safe to repeat.
export async function subscribeEventsTopic(topicArn, endpoint, context) {
	await getClient(context, SNSClient).send(new SubscribeCommand({ TopicArn: topicArn, Protocol: "https", Endpoint: endpoint }));
}

// Whether a customer's own events still reach Clicksender: the configuration set publishes bounces, complaints and
// deliveries to their topic, and the topic has a confirmed subscription to the endpoint. subscription: "confirmed",
// "pending" or "missing".
export async function readOwnEventsSetup(configurationSet, { topicArn, endpoint }, context) {
	const { EventDestinations: destinations = [] } = await getClient(context, SESv2Client).send(
		new GetConfigurationSetEventDestinationsCommand({ ConfigurationSetName: configurationSet })
	);
	const publishes = destinations.some(
		({ Enabled, SnsDestination, MatchingEventTypes = [] }) =>
			Enabled && SnsDestination?.TopicArn === topicArn && ["BOUNCE", "COMPLAINT", "DELIVERY"].every((type) => MatchingEventTypes.includes(type))
	);
	const sns = getClient(context, SNSClient);
	let subscription = "missing";
	let NextToken;
	do {
		const page = await sns.send(new ListSubscriptionsByTopicCommand({ TopicArn: topicArn, NextToken }));
		for (const { Endpoint, SubscriptionArn } of page.Subscriptions ?? []) {
			if (Endpoint !== endpoint) continue;
			subscription = SubscriptionArn?.startsWith("arn:") ? "confirmed" : "pending";
			if (subscription === "confirmed") break;
		}
		NextToken = subscription === "confirmed" ? undefined : page.NextToken;
	} while (NextToken);
	return { publishes, subscription };
}

export async function deleteEventsTopic(topicArn, context) {
	try {
		await getClient(context, SNSClient).send(new DeleteTopicCommand({ TopicArn: topicArn }));
	} catch (error) {
		if (error?.name !== "NotFoundException" && error?.name !== "NotFound") throw error;
	}
}

// One configuration set per customer account: its events go to the SNS topic of /api/webhooks/ses, or for a customer's
// own AWS account, to their topic.
export async function createConfigurationSet(name, context = PLATFORM) {
	const { topicArn } = context;
	if (!topicArn) throw new Error("The SES context has no SNS topic");
	await writeOnce(new CreateConfigurationSetCommand({ ConfigurationSetName: name, ReputationOptions: { ReputationMetricsEnabled: true } }), context);
	await writeOnce(
		new CreateConfigurationSetEventDestinationCommand({
			ConfigurationSetName: name,
			EventDestinationName: "mailcheap-events",
			EventDestination: { Enabled: true, MatchingEventTypes: EVENT_TYPES, SnsDestination: { TopicArn: topicArn } },
		}),
		context
	);
}

// Each tenant keeps its own suppression list, like each account keeps its own in Clicksender.
export async function createTenant(name, { accountId }, context = PLATFORM) {
	await writeOnce(
		new CreateTenantCommand({
			TenantName: name,
			Tags: [{ Key: "account_id", Value: String(accountId) }],
			SuppressionAttributes: { SuppressionScope: "TENANT", SuppressedReasons: ["BOUNCE", "COMPLAINT"] },
		}),
		context
	);
	const { Tenant: tenant } = await read(new GetTenantCommand({ TenantName: name }), context);
	await write(
		new UpdateReputationEntityPolicyCommand({
			ReputationEntityType: "RESOURCE",
			ReputationEntityReference: tenant.TenantArn,
			ReputationEntityPolicy: getReputationPolicyArn("standard", context),
		}),
		context
	);
	return { tenantArn: tenant.TenantArn, sendingStatus: tenant.SendingStatus ?? null };
}

export async function associateTenantResources(tenantName, { identities = [], configurationSets = [] }, context = PLATFORM) {
	const arns = [...identities.map((identity) => getIdentityArn(identity, context)), ...configurationSets.map((name) => getConfigurationSetArn(name, context))];
	for (const arn of arns) await writeOnce(new CreateTenantResourceAssociationCommand({ TenantName: tenantName, ResourceArn: arn }), context);
}

export function dissociateTenantIdentity(tenantName, identity, context = PLATFORM) {
	return deleteOnce(new DeleteTenantResourceAssociationCommand({ TenantName: tenantName, ResourceArn: getIdentityArn(identity, context) }), context);
}

// An account's purge, once its identities are gone: SES drops the tenant's associations with it.
export async function deleteTenant(name, context = PLATFORM) {
	await deleteOnce(new DeleteTenantCommand({ TenantName: name }), context);
}

export async function deleteConfigurationSet(name, context = PLATFORM) {
	await deleteOnce(new DeleteConfigurationSetCommand({ ConfigurationSetName: name }), context);
}

// After an admin resumes an account that SES paused. REINSTATED lets it send while findings stay open.
export async function reinstateTenant(tenantArn) {
	await write(
		new UpdateReputationEntityCustomerManagedStatusCommand({
			ReputationEntityType: "RESOURCE",
			ReputationEntityReference: tenantArn,
			SendingStatus: "REINSTATED",
		})
	);
}

// Easy DKIM with 2048-bit keys, and a custom MAIL FROM so SPF aligns with the customer's domain.
// keepExisting: an identity the AWS account already had keeps its own MAIL FROM (a customer's own SES). created: whether
// this call made it.
export async function createDomainIdentity(domain, { configurationSet, mailFromDomain, keepExisting = false }, context = PLATFORM) {
	const result = await writeOnce(
		new CreateEmailIdentityCommand({
			EmailIdentity: domain,
			DkimSigningAttributes: { NextSigningKeyLength: "RSA_2048_BIT" },
			ConfigurationSetName: configurationSet,
		}),
		context
	);
	const created = result !== null;
	if (!created && keepExisting) return { created };
	await write(
		new PutEmailIdentityMailFromAttributesCommand({
			EmailIdentity: domain,
			MailFromDomain: mailFromDomain,
			BehaviorOnMxFailure: "USE_DEFAULT_VALUE",
		}),
		context
	);
	return { created };
}

export function deleteDomainIdentity(domain, context = PLATFORM) {
	return deleteOnce(new DeleteEmailIdentityCommand({ EmailIdentity: domain }), context);
}

function dnsRecords(domain, identity, region) {
	const dkim = (identity.DkimAttributes?.Tokens || []).map((token) => ({
		purpose: "dkim",
		type: "CNAME",
		name: `${token}._domainkey.${domain}`,
		value: `${token}.dkim.amazonses.com`,
	}));
	const mailFrom = identity.MailFromAttributes?.MailFromDomain;
	const bounce = mailFrom
		? [
				{ purpose: "mail-from", type: "MX", name: mailFrom, value: `10 feedback-smtp.${region}.amazonses.com` },
				{ purpose: "mail-from", type: "TXT", name: mailFrom, value: "v=spf1 include:amazonses.com ~all" },
			]
		: [];
	return [...dkim, ...bounce];
}

// One domain, read fresh: the domains page and "Check now" only ever ask for the account's own.
export async function getDomainIdentity(domain, context = PLATFORM) {
	try {
		const identity = await read(new GetEmailIdentityCommand({ EmailIdentity: domain }), context);
		return {
			verified: Boolean(identity.VerifiedForSendingStatus),
			dkimStatus: identity.DkimAttributes?.Status || "NOT_STARTED",
			mailFromStatus: identity.MailFromAttributes?.MailFromDomainStatus || null,
			records: dnsRecords(domain, identity, context.region),
		};
	} catch (error) {
		if (error?.name === "NotFoundException") return { missing: true };
		return { error: error.message };
	}
}

// Clicksender's own emails on a self-hosted server without Resend: from EMAIL_FROM, on any identity the AWS account
// verified, outside every tenant. SENDING_ENABLED is for customers' emails; sign-in codes go before sending is on.
export async function sendSesPlatformEmail({ from, to, subject, text, html, headers, replyTo }) {
	const result = await getClient(PLATFORM).send(
		new SendEmailCommand({
			FromEmailAddress: from,
			Destination: { ToAddresses: [to] },
			...(replyTo && { ReplyToAddresses: [replyTo] }),
			Content: {
				Simple: {
					Subject: { Data: subject, Charset: "UTF-8" },
					Body: { Text: { Data: text, Charset: "UTF-8" }, ...(html && { Html: { Data: html, Charset: "UTF-8" } }) },
					...(headers && { Headers: Object.entries(headers).map(([Name, Value]) => ({ Name, Value })) }),
				},
			},
		})
	);
	return { sesMessageId: result.MessageId };
}

export async function sendSesEmail({ from, to, replyTo, subject, html, text, headers = {}, tags = [], tenantName, configurationSet }, context = PLATFORM) {
	if (!isSendingEnabled()) throw new Error("Sending is off (SENDING_ENABLED is not true)");
	if (!tenantName || !configurationSet) throw new Error("Every email needs the account's SES tenant and configuration set");

	const result = await getClient(context).send(
		new SendEmailCommand({
			FromEmailAddress: from,
			Destination: { ToAddresses: [to] },
			ReplyToAddresses: replyTo ? [replyTo] : undefined,
			ConfigurationSetName: configurationSet,
			TenantName: tenantName,
			EmailTags: tags.map(({ name, value }) => ({ Name: name, Value: value })),
			Content: {
				Simple: {
					Subject: { Data: subject, Charset: "UTF-8" },
					Body: {
						Html: { Data: html, Charset: "UTF-8" },
						Text: { Data: text, Charset: "UTF-8" },
					},
					Headers: Object.entries(headers).map(([Name, Value]) => ({ Name, Value })),
				},
			},
		})
	);
	return { sesMessageId: result.MessageId };
}
