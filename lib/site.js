import { APP_NAME, getSiteLinks } from "./config.js";

// Clicksender is built on MailCheap (AGPL-3.0). SOURCE_CODE_URL points at the code of the version this server runs;
// without it, the upstream repository.
const UPSTREAM_SOURCE_URL = "https://github.com/marclou/mailcheap";
export const SOURCE_URL = getSiteLinks().source ?? UPSTREAM_SOURCE_URL;

export const TAGLINE = "Newsletters that click";

// Pages leave openGraph to the public layout: a page's openGraph would replace the layout's, share image
// included. Social cards take the page's title and description from these, and "./" resolves to each page's own
// address.
export const SITE_OPEN_GRAPH = { type: "website", siteName: APP_NAME, locale: "en_US", url: "./" };

export function getPageMetadata({ title, description, path }) {
	return { title, description, alternates: { canonical: path } };
}
