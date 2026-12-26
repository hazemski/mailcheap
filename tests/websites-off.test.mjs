import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { activate, addAuthor, as, catchRedirect, form, signIn, startTestApp } from "./helpers/app.mjs";

// Clicksender without newsletters' websites (WEBSITES_OFFERED off, lib/config.js): no newsletter's website can be turned
// on, so no issue gets a page or a Read online link, and the dashboard leaves the website out.
let app;
let m;

before(async () => {
	app = await startTestApp({ WEBSITES_OFFERED: "false" });
	m = {
		newsletters: await import("../app/(app)/newsletters/actions.js"),
		campaigns: await import("../app/(app)/campaigns/actions.js"),
		websitePage: await import("../app/(app)/newsletters/website/page.js"),
		websiteEditorPage: await import("../app/(app)/newsletters/website/editor/page.js"),
		runAction: (await import("../lib/actions/run-action.js")).runAction,
		archive: await import("../lib/archive-data.js"),
		rssRoute: await import("../app/archive/[slug]/rss/route.js"),
		sendingRules: await import("../lib/sending-rules.js"),
		Account: (await import("../models/Account.js")).default,
		Campaign: (await import("../models/Campaign.js")).default,
		Newsletter: (await import("../models/Newsletter.js")).default,
	};
});

after(async () => {
	await app?.stop();
	process.env.WEBSITES_OFFERED = "true";
});

async function setup(email) {
	const user = await signIn(email);
	await activate(user);
	const slug = email.split("@")[0].replace(/[^a-z0-9]/g, "-");
	const url = await as(user, () =>
		catchRedirect(
			m.newsletters.saveNewsletter(
				null,
				form({ name: `${slug} news`, slug, fromEmail: `hello@${slug}.mailcheapmail.com`, postalAddress: "1 Main St, Paris", archiveEnabled: "on" })
			)
		)
	);
	user.newsletterId = url.split("/").at(-1);
	user.slug = slug;
	await addAuthor(user);
	return user;
}

async function stored(user) {
	return m.Newsletter.findOne({ accountId: user.accountId, _id: user.newsletterId }).lean();
}

describe("no website can be turned on", () => {
	test("a new newsletter starts without one, even when the form asks for it", async () => {
		const user = await setup("websites-off-new@example.com");
		assert.equal((await stored(user)).archiveEnabled, false);
	});

	test("saving it on from the dashboard or the API keeps it off", async () => {
		const user = await setup("websites-off-save@example.com");
		const saved = await as(user, () =>
			m.newsletters.saveNewsletter(null, form({ id: user.newsletterId, section: "website-settings", archiveEnabled: "on" }))
		);
		assert.equal(saved.ok, true);
		assert.equal((await stored(user)).archiveEnabled, false, "dashboard");

		const account = await m.Account.findById(user.accountId).lean();
		const output = await m.runAction("update_newsletter", {
			account,
			user: { id: user.id },
			input: { id: user.newsletterId, archiveEnabled: true },
			via: "api",
		});
		assert.equal(output.archiveEnabled, false);
		assert.equal((await stored(user)).archiveEnabled, false, "API");
	});
});

describe("nothing is published", () => {
	test("an issue gets no page and its email no Read online link", async () => {
		const user = await setup("websites-off-issue@example.com");
		const url = await as(user, () => catchRedirect(m.campaigns.createCampaign(user.newsletterId)));
		const id = url.split("/").at(-1);
		await as(user, () => m.campaigns.saveCampaign(id, { subject: "Hello", previewText: "This week", body: "<p>Hello</p>" }));
		await m.Campaign.updateOne(
			{ accountId: user.accountId, _id: id },
			{ $set: { status: "sent", archiveSlug: "hello", startedAt: new Date(), finishedAt: new Date() } }
		);
		const campaign = await m.Campaign.findOne({ accountId: user.accountId, _id: id }).lean();
		const newsletter = await stored(user);
		assert.equal(m.sendingRules.getIssueWebUrl({ campaign, newsletter }), null, "no Read online link");
		assert.equal(await m.archive.getArchiveNewsletter(user.slug), null, "no website");
		const feed = await m.rssRoute.GET(new Request(`http://localhost:3000/archive/${user.slug}/rss`), { params: Promise.resolve({ slug: user.slug }) });
		assert.equal(feed.status, 404, "no RSS feed");
	});
});

describe("the dashboard leaves the website out", () => {
	test("its settings pages go back to Settings", async () => {
		const user = await setup("websites-off-pages@example.com");
		for (const page of [m.websitePage, m.websiteEditorPage]) {
			assert.equal(await as(user, () => catchRedirect(page.default())), "/newsletters");
		}
	});
});

describe("the help center", () => {
	test("search leaves out the website's sections", async () => {
		const { buildSearchIndex } = await import("../lib/search-index.js");
		const hrefs = (await buildSearchIndex({ env: { MAILCHEAP_CLOUD: "true" } })).map(({ href }) => href);
		assert.ok(hrefs.includes("/help/website#form-on-your-site"), "signup forms stay");
		for (const id of ["website", "own-domain", "analytics", "issue-pages", "rss"]) assert.equal(hrefs.includes(`/help/website#${id}`), false, id);
		assert.equal(hrefs.some((href) => href.startsWith("/help/website-analytics")), false);
	});
});
