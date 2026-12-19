"use server";

import { revalidatePath } from "next/cache";
import { hasActiveSubscription } from "@/lib/account-state";
import { requireAccount } from "@/lib/auth";
import { isOwnSesOffered } from "@/lib/config";
import { checkOwnSes, connectOwnSes, disconnectOwnSes } from "@/lib/own-ses";
import { isRateLimited } from "@/lib/rate-limit";

// The account's own Amazon SES, from the dashboard only: its secret key never goes through the REST API or MCP, where an
// AI assistant would read it. requireAccount is the signed-in user's own account, so only its owner gets here.
const CONNECT_LIMIT = { name: "own-ses-connect", limit: 10, window: "1 h" };
const CHECK_LIMIT = { name: "own-ses-check", limit: 30, window: "1 h" };

function toError(error, label) {
	if (error?.code === "validation_failed") return { error: error.message };
	console.error(`[own-ses] ${label} failed: ${error?.name ?? "Error"}`);
	return { error: `${label} failed, try again in a minute` };
}

export async function connectOwnSesAction(_state, formData) {
	const { account } = await requireAccount();
	if (!isOwnSesOffered()) return { error: "Connecting your own Amazon SES isn't available" };
	if (!hasActiveSubscription(account)) return { error: "Pick a plan before connecting your Amazon SES" };
	if (await isRateLimited({ ...CONNECT_LIMIT, key: String(account._id) })) return { error: "Too many tries. Try again in an hour." };
	try {
		const ownSes = await connectOwnSes(account, {
			region: String(formData.get("region") ?? ""),
			accessKeyId: String(formData.get("accessKeyId") ?? "").trim(),
			secretAccessKey: String(formData.get("secretAccessKey") ?? "").trim(),
		});
		revalidatePath("/domains");
		return { ok: true, status: ownSes.status };
	} catch (error) {
		return toError(error, "Connecting your Amazon SES");
	}
}

export async function checkOwnSesAction() {
	const { account } = await requireAccount();
	if (await isRateLimited({ ...CHECK_LIMIT, key: String(account._id) })) return { error: "Too many checks. Try again in a few minutes." };
	try {
		const ownSes = await checkOwnSes(account._id);
		revalidatePath("/domains");
		return { ok: true, status: ownSes.status };
	} catch (error) {
		return toError(error, "Checking your Amazon SES");
	}
}

export async function disconnectOwnSesAction() {
	const { account } = await requireAccount();
	try {
		await disconnectOwnSes(account);
		revalidatePath("/domains");
		return { ok: true };
	} catch (error) {
		return toError(error, "Disconnecting your Amazon SES");
	}
}
