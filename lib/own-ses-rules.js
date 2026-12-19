// A customer's own Amazon SES (lib/own-ses.js): their keys, their AWS account and its bill, in place of the server's.
// pending: connected, while the account's domains are verified in their AWS account too; its emails still go through
// the server's SES. active: every email goes through their keys, and the plan's emails a month don't apply. broken:
// AWS refused their keys or paused their account, and sends wait until they fix it or disconnect.
export const OWN_SES_STATUSES = ["pending", "active", "broken"];

// Their identity's MAIL FROM, so its MX sits next to the server's bounce.<domain> instead of replacing it.
export const OWN_SES_MAIL_FROM_PREFIX = "bounce-own";

// The regions SES sends from that tenants exist in. A customer's AWS account picks one.
export const OWN_SES_REGIONS = [
	"us-east-1",
	"us-east-2",
	"us-west-1",
	"us-west-2",
	"ca-central-1",
	"eu-west-1",
	"eu-west-2",
	"eu-west-3",
	"eu-central-1",
	"eu-north-1",
	"eu-south-1",
	"ap-south-1",
	"ap-northeast-1",
	"ap-northeast-2",
	"ap-northeast-3",
	"ap-southeast-1",
	"ap-southeast-2",
	"sa-east-1",
];

const ACCESS_KEY_ID_PATTERN = /^(AKIA|ASIA)[A-Z0-9]{16}$/;
const SECRET_KEY_PATTERN = /^[A-Za-z0-9/+=]{40}$/;

export function isAccessKeyId(value) {
	return ACCESS_KEY_ID_PATTERN.test(String(value ?? ""));
}

export function isSecretAccessKey(value) {
	return SECRET_KEY_PATTERN.test(String(value ?? ""));
}

// What the dashboard shows of a key: its last 4 characters.
export function getKeyHint(accessKeyId) {
	return String(accessKeyId ?? "").slice(-4);
}

// Their keys send every email of the account: while it's active, and while it's broken until they fix or disconnect it.
export function isOwnSesInCharge(account) {
	const status = account?.ownSes?.status;
	return status === "active" || status === "broken";
}

// While their keys are in charge, every email goes out with them: from one of their own domains, verified in their AWS
// account. domains: the account's, with ownSes.verified.
export function getOwnSesSenderProblem(account, sender, domains = []) {
	if (!isOwnSesInCharge(account) || !sender?.identity) return null;
	if (sender.isShared) return "Your Amazon SES sends your emails, so use one of your own domains instead of the shared address";
	const domain = domains.find((item) => item.domain === sender.identity);
	if (!domain?.ownSes?.verified) return `${sender.identity} isn't verified in your Amazon SES yet. Add its records on the Domains page.`;
	return null;
}

// The names of what Clicksender creates in their AWS account. SES and SNS allow letters, digits, - and _.
export function getOwnSesNames(accountId) {
	const base = `clicksender-${accountId}`;
	return { tenantName: base, configurationSet: base, topicName: `${base}-events` };
}

// The policy their IAM user needs: sending, the tenant, its configuration set and identities, and the SNS topic its
// events reach Clicksender through.
export const OWN_SES_POLICY = {
	Version: "2012-10-17",
	Statement: [
		{
			Effect: "Allow",
			Action: [
				"ses:SendEmail",
				"ses:GetAccount",
				"ses:CreateTenant",
				"ses:GetTenant",
				"ses:DeleteTenant",
				"ses:TagResource",
				"ses:CreateTenantResourceAssociation",
				"ses:DeleteTenantResourceAssociation",
				"ses:UpdateReputationEntityPolicy",
				"ses:CreateConfigurationSet",
				"ses:CreateConfigurationSetEventDestination",
				"ses:GetConfigurationSetEventDestinations",
				"ses:DeleteConfigurationSet",
				"ses:CreateEmailIdentity",
				"ses:GetEmailIdentity",
				"ses:PutEmailIdentityMailFromAttributes",
				"ses:DeleteEmailIdentity",
				"sns:CreateTopic",
				"sns:SetTopicAttributes",
				"sns:GetTopicAttributes",
				"sns:Subscribe",
				"sns:ListSubscriptionsByTopic",
				"sns:DeleteTopic",
				"sts:GetCallerIdentity",
			],
			Resource: "*",
		},
	],
};

// AWS refusing the keys themselves, or the account behind them: nothing goes through them until their owner acts.
const REFUSED_ERRORS = new Set([
	"InvalidClientTokenId",
	"UnrecognizedClientException",
	"SignatureDoesNotMatch",
	"ExpiredTokenException",
	"AccessDeniedException",
	"AccessDenied",
	"AccountSuspendedException",
	"SendingPausedException",
	"NotAuthorizedException",
	"InvalidSignatureException",
]);

export function isOwnKeysRefusal(error) {
	return REFUSED_ERRORS.has(error?.name) || error?.Code === "InvalidClientTokenId";
}

// What the owner reads about a refusal, from AWS's error name only: its message can carry ARNs and account IDs.
export function describeOwnKeysRefusal(error) {
	switch (error?.name) {
		case "AccountSuspendedException":
			return "AWS suspended sending on your account";
		case "SendingPausedException":
			return "Sending is paused on your AWS account";
		case "OwnEventsOff":
			return "Your Amazon SES stopped sending its bounces and complaints to Clicksender";
		case "AccessDeniedException":
		case "AccessDenied":
		case "NotAuthorizedException":
			return "Your IAM user is missing a permission";
		default:
			return "AWS refused your access key";
	}
}
