import Link from "next/link";
import ArticleHelp from "@/components/ArticleHelp";
import LinkApp from "@/components/LinkApp";
import { getHelpHref, getHelpPageMetadata } from "@/lib/help";
import { OWN_SES_MAIL_FROM_PREFIX } from "@/lib/own-ses-rules";

export const metadata = getHelpPageMetadata("own-amazon-ses");

export default function OwnAmazonSesPage() {
	return (
		<ArticleHelp slug="own-amazon-ses">
			<p>
				Clicksender sends your emails for you, and your plan counts them. You can send them with your own Amazon SES account instead:
				AWS bills you for each email, and your plan&apos;s emails a month no longer apply. Subscriber limits still do.
			</p>

			<h2 id="before">Before you connect</h2>
			<p>
				You need an AWS account with Amazon SES out of the sandbox (in the SES console, request production access), and at least one
				domain of your own on the <LinkApp href="/domains">Domains page</LinkApp>. Shared addresses always send through Clicksender.
			</p>
			<p>
				In AWS IAM, create a user for Clicksender, attach the policy the Domains page shows (it lets Clicksender send, set up your
				domains and receive your bounces and complaints), and create an access key for it.
			</p>

			<h2 id="connect">Connecting</h2>
			<p>
				On the <LinkApp href="/domains">Domains page</LinkApp>, under Your own Amazon SES, pick the region your SES sends from and
				paste the access key ID and secret access key. Clicksender checks the keys, then creates a tenant, a configuration set and an
				events topic in your AWS account, and adds each of your domains there.
			</p>
			<p>
				Your keys are stored encrypted and are never shown again: the page only shows the key&apos;s last 4 characters. They can&apos;t
				be connected through the API or an AI assistant.
			</p>

			<h2 id="records">The extra DNS records</h2>
			<p>
				Each domain needs a few more records for your AWS account: 3 DKIM records, and a return path at{" "}
				<code>{OWN_SES_MAIL_FROM_PREFIX}.yourdomain.com</code>. Add them next to the ones your domain already has, and keep those:
				with both sets in DNS, you can disconnect and send through Clicksender again at any time without touching DNS.
			</p>
			<p>
				Until every verified domain is verified in your AWS account too, and the events topic&apos;s subscription is confirmed, your
				emails keep going through Clicksender. Click Check
				again once the records are in. When they&apos;re all found, your Amazon SES sends every email from then on, and you get a
				notification.
			</p>

			<h2 id="sending">While it sends</h2>
			<p>
				Every protection stays on: sends to new contacts go out in steps, bounces and complaints pause a send or block the account,
				and list cleanup works as before (<Link href={getHelpHref("deliverability")}>Bounces, complaints and pauses</Link>). Your
				emails go out at your AWS account&apos;s own sending rate.
			</p>
			<p>
				Newsletters can only send from domains verified in your AWS account. A newsletter still on a shared address has to move to
				one of your domains first.
			</p>
			<p>
				If AWS refuses your keys (a key deleted or rotated, a missing permission, or your account paused), your sends pause and you
				get an email. The same happens if the configuration set or the events topic Clicksender created stops sending your bounces
				and complaints: they&apos;re what pauses a send that goes wrong. Fix it in AWS and click Check again, or disconnect.
				Clicksender checks the connection every hour.
			</p>

			<h2 id="disconnect">Disconnecting</h2>
			<p>
				Disconnect sends your emails through Clicksender again from the next one, within your plan&apos;s emails a month. What
				Clicksender created in your AWS account is deleted while your keys still work, and your keys are forgotten. Domains that were
				already in your AWS account before you connected stay there.
			</p>
			<p>
				Plans made for your own Amazon SES cost less and include only a few emails through Clicksender, so after disconnecting you
				may need a bigger plan: <Link href={getHelpHref("plans")}>Plans and billing</Link>.
			</p>
		</ArticleHelp>
	);
}
