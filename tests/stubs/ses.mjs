import { findDnsRecord } from "./dns-broker.mjs";

// An in-memory SES: emails, tenants, identities and associations are kept here instead of going to AWS. state is the
// server's own AWS account; a customer's own (lib/own-ses.js) gets its own state in ownAccounts, by its keys.
export const sent = [];
// Clicksender's own emails, sent outside every tenant (a self-hosted server without Resend).
export const platformSent = [];
export const calls = [];
export const state = {
	configurationSets: new Set(),
	tenants: new Map(),
	identities: new Map(),
	associations: new Map(),
	reinstated: [],
	failNext: null,
};

function newState() {
	return { configurationSets: new Set(), tenants: new Map(), identities: new Map(), associations: new Map(), reinstated: [], topics: new Map(), destinations: new Map() };
}

// Customers' own AWS accounts, by access key ID: what inspectSesKeys finds, and their state. refused: AWS's error name
// for any call with these keys; rejectSend: the error name SES answers their next sends with.
export const ownAws = { accounts: new Map(), sent: [] };

export function addOwnAwsAccount(accessKeyId, { awsAccountId = "444455556666", productionAccess = true, sendingEnabled = true, maxSendRate = 20 } = {}) {
	const account = { awsAccountId, productionAccess, sendingEnabled, maxSendRate, refused: null, rejectSend: null, state: newState() };
	ownAws.accounts.set(accessKeyId, account);
	return account;
}

function ownAccountOf(context) {
	const account = ownAws.accounts.get(context.credentials.accessKeyId);
	if (!account) throw Object.assign(new Error("The security token included in the request is invalid."), { name: "UnrecognizedClientException" });
	if (account.refused) throw Object.assign(new Error("Refused"), { name: account.refused });
	return account;
}

function stateOf(context) {
	return context ? ownAccountOf(context).state : state;
}

export function createOwnSesContext({ key, region, accessKeyId, secretAccessKey, awsAccountId, topicArn = null }) {
	return Object.freeze({ key: `own:${key}`, region, credentials: { accessKeyId, secretAccessKey }, awsAccountId, topicArn });
}

export async function inspectSesKeys({ region, accessKeyId, secretAccessKey }) {
	call("inspectSesKeys", { region, accessKeyId });
	const account = ownAccountOf({ credentials: { accessKeyId, secretAccessKey } });
	const { awsAccountId, productionAccess, sendingEnabled, maxSendRate } = account;
	return { awsAccountId, productionAccess, sendingEnabled, maxSendRate, max24HourSend: 50_000 };
}

export async function readSesAccount(context) {
	const { productionAccess, sendingEnabled, maxSendRate } = ownAccountOf(context);
	return { productionAccess, sendingEnabled, maxSendRate, max24HourSend: 50_000, sentLast24Hours: 0 };
}

export async function createEventsTopic(name, { endpoint, onCreated }, context) {
	call("createEventsTopic", { name, endpoint });
	const own = ownAccountOf(context);
	const topicArn = `arn:aws:sns:${context.region}:${own.awsAccountId}:${name}`;
	await onCreated?.(topicArn);
	own.state.topics.set(topicArn, { endpoint, confirmed: true });
	return topicArn;
}

export async function subscribeEventsTopic(topicArn, endpoint, context) {
	call("subscribeEventsTopic", { topicArn, endpoint });
	const topic = ownAccountOf(context).state.topics.get(topicArn);
	if (topic) Object.assign(topic, { endpoint, confirmed: true });
}

export async function readOwnEventsSetup(configurationSet, { topicArn, endpoint }, context) {
	const { state: current } = ownAccountOf(context);
	const destination = current.destinations.get(configurationSet);
	const topic = current.topics.get(topicArn);
	return {
		publishes: Boolean(destination?.enabled && destination.topicArn === topicArn),
		subscription: topic?.endpoint !== endpoint ? "missing" : topic.confirmed ? "confirmed" : "pending",
	};
}

export async function deleteEventsTopic(topicArn, context) {
	call("deleteEventsTopic", topicArn);
	ownAccountOf(context).state.topics.delete(topicArn);
}

function call(name, args) {
	calls.push({ name, args });
	if (state.failNext?.name === name) {
		const { error, times = 1 } = state.failNext;
		state.failNext = times > 1 ? { ...state.failNext, times: times - 1 } : null;
		throw error;
	}
}

// Marks a domain as SES would once its DNS records are in.
export function verifyIdentity(domain) {
	const identity = state.identities.get(domain);
	Object.assign(identity, { verified: true, dkimStatus: "SUCCESS", mailFromStatus: "SUCCESS" });
}

export function getIdentityArn(identity, context) {
	return `arn:aws:ses:${context?.region ?? "us-east-1"}:${context?.awsAccountId ?? "111122223333"}:identity/${identity}`;
}

export async function sendSesEmail(email, context) {
	if (process.env.SENDING_ENABLED !== "true") throw new Error("Sending is off (SENDING_ENABLED is not true)");
	call("sendSesEmail", context ? { ...email, ownAccessKeyId: context.credentials.accessKeyId } : email);
	const { tenantName, configurationSet, from } = email;
	if (!tenantName || !configurationSet) throw new Error("Every email needs the account's SES tenant and configuration set");
	const current = stateOf(context);
	const associated = current.associations.get(tenantName) ?? new Set();
	const fromDomain = from.match(/@([^>\s]+)>?$/)?.[1];
	if (!associated.has(`identity/${fromDomain}`) || !associated.has(`configuration-set/${configurationSet}`)) {
		throw Object.assign(new Error(`${fromDomain} or ${configurationSet} is not associated with ${tenantName}`), { name: "NotFoundException" });
	}
	if (context) {
		const { rejectSend } = ownAccountOf(context);
		if (rejectSend) throw Object.assign(new Error("Email address is not verified."), { name: rejectSend });
		ownAws.sent.push(email);
		return { sesMessageId: `ses-own-${ownAws.sent.length}-${Date.now()}` };
	}
	sent.push(email);
	return { sesMessageId: `ses-${sent.length}-${Date.now()}` };
}

export async function sendSesPlatformEmail(email) {
	call("sendSesPlatformEmail", email);
	platformSent.push(email);
	return { sesMessageId: `ses-platform-${platformSent.length}` };
}

export async function getSesAccount() {
	return { productionAccess: true, sendingEnabled: true, max24HourSend: 50_000, maxSendRate: 14, sentLast24Hours: 0 };
}

export async function createConfigurationSet(name, context) {
	call("createConfigurationSet", name);
	if (context && !context.topicArn) throw new Error("The SES context has no SNS topic");
	stateOf(context).configurationSets.add(name);
	if (context && !stateOf(context).destinations.has(name)) stateOf(context).destinations.set(name, { topicArn: context.topicArn, enabled: true });
}

export async function createTenant(name, { accountId }, context) {
	call("createTenant", { name, accountId });
	const current = stateOf(context);
	if (!current.tenants.has(name)) current.tenants.set(name, { accountId, policy: "standard", suppression: "TENANT" });
	return { tenantArn: `arn:aws:ses:us-east-1:${context?.awsAccountId ?? "111122223333"}:tenant/${name}/tn-${name}`, sendingStatus: "ENABLED" };
}

export async function associateTenantResources(tenantName, { identities = [], configurationSets = [] }, context) {
	call("associateTenantResources", { tenantName, identities, configurationSets });
	const current = stateOf(context);
	// Like SES: an identity has to exist before it's associated.
	const missing = identities.find((identity) => !current.identities.has(identity));
	if (missing) throw Object.assign(new Error(`Identity <${missing}> does not exist`), { name: "NotFoundException" });
	const set = current.associations.get(tenantName) ?? new Set();
	for (const identity of identities) set.add(`identity/${identity}`);
	for (const name of configurationSets) set.add(`configuration-set/${name}`);
	current.associations.set(tenantName, set);
}

export async function dissociateTenantIdentity(tenantName, identity, context) {
	call("dissociateTenantIdentity", { tenantName, identity });
	stateOf(context).associations.get(tenantName)?.delete(`identity/${identity}`);
}

// Like SES, deleting a tenant drops its associations, never the identities themselves.
export async function deleteTenant(name, context) {
	call("deleteTenant", name);
	const current = stateOf(context);
	current.tenants.delete(name);
	current.associations.delete(name);
}

export async function deleteConfigurationSet(name, context) {
	call("deleteConfigurationSet", name);
	stateOf(context).configurationSets.delete(name);
	if (context) stateOf(context).destinations.delete(name);
}

export async function reinstateTenant(tenantArn) {
	call("reinstateTenant", tenantArn);
	state.reinstated.push(tenantArn);
}

export async function createDomainIdentity(domain, { configurationSet, mailFromDomain }, context) {
	call("createDomainIdentity", { domain, configurationSet, mailFromDomain, ...(context && { own: true }) });
	const current = stateOf(context);
	if (current.identities.has(domain)) return { created: false };
	current.identities.set(domain, { verified: false, dkimStatus: "PENDING", mailFromStatus: "PENDING", mailFromDomain, keyLength: "RSA_2048_BIT" });
	return { created: true };
}

export async function deleteDomainIdentity(domain, context) {
	call("deleteDomainIdentity", domain);
	stateOf(context).identities.delete(domain);
}

// Marks a domain in a customer's own AWS account as verified, as SES would once their records are in.
export function verifyOwnIdentity(accessKeyId, domain) {
	const identity = ownAws.accounts.get(accessKeyId).state.identities.get(domain);
	Object.assign(identity, { verified: true, dkimStatus: "SUCCESS", mailFromStatus: "SUCCESS" });
}

const tokens = ["tok1", "tok2", "tok3"];

// Records Clicksender published itself, on a Vercel-hosted zone: SES finds them like it would in DNS.
function isPublished(domain) {
	return tokens.every((token) => findDnsRecord(`${token}._domainkey.${domain}`, "CNAME")?.value === `${token}.dkim.amazonses.com`);
}

export async function getDomainIdentity(domain, context) {
	call("getDomainIdentity", domain);
	if (context) {
		const identity = ownAccountOf(context).state.identities.get(domain);
		if (!identity) return { missing: true };
		const ownTokens = ["own1", "own2", "own3"];
		return {
			verified: identity.verified,
			dkimStatus: identity.dkimStatus,
			mailFromStatus: identity.mailFromStatus,
			records: [
				...ownTokens.map((token) => ({ purpose: "dkim", type: "CNAME", name: `${token}._domainkey.${domain}`, value: `${token}.dkim.amazonses.com` })),
				{ purpose: "mail-from", type: "MX", name: identity.mailFromDomain, value: `10 feedback-smtp.${context.region}.amazonses.com` },
			],
		};
	}
	const identity = state.identities.get(domain);
	if (!identity) return { missing: true };
	if (!identity.verified && isPublished(domain)) verifyIdentity(domain);
	return {
		verified: identity.verified,
		dkimStatus: identity.dkimStatus,
		mailFromStatus: identity.mailFromStatus,
		records: [
			...tokens.map((token) => ({ purpose: "dkim", type: "CNAME", name: `${token}._domainkey.${domain}`, value: `${token}.dkim.amazonses.com` })),
			{ purpose: "mail-from", type: "MX", name: identity.mailFromDomain, value: "10 feedback-smtp.us-east-1.amazonses.com" },
			{ purpose: "mail-from", type: "TXT", name: identity.mailFromDomain, value: "v=spf1 include:amazonses.com ~all" },
		],
	};
}
