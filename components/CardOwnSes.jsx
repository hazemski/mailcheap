"use client";

import { useActionState, useId, useState, useTransition } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { checkOwnSesAction, connectOwnSesAction, disconnectOwnSesAction } from "@/app/(app)/domains/own-ses-actions";
import ButtonCopy from "@/components/ButtonCopy";
import LinkHelp from "@/components/LinkHelp";
import TableDnsRecords from "@/components/TableDnsRecords";
import TextStatus from "@/components/TextStatus";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "@/lib/toast";

const STATUSES = {
	pending: { label: "Waiting for your domains", tone: "wait" },
	active: { label: "Sending your emails", tone: "good" },
	broken: { label: "Refused by AWS", tone: "bad" },
};

// The account's own Amazon SES (lib/own-ses.js): connect its keys, then the records its domains need there, its status and
// disconnect. ownSes: describeOwnSes. Only its owner sees it.
export default function CardOwnSes({ ownSes, regions, policy }) {
	return (
		<section className="overflow-hidden rounded-xl bg-card shadow-border animate-enter">
			<div className="flex flex-col gap-1 p-4 sm:p-5">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<h2 className="font-semibold tracking-tight">Your own Amazon SES</h2>
					{ownSes.connected && <TextStatus {...STATUSES[ownSes.status]} className="text-xs" />}
				</div>
				<p className="text-sm text-pretty text-muted-foreground">
					{ownSes.connected
						? `Key ending in ${ownSes.keyHint}, ${ownSes.region}.`
						: "Send with your own AWS account's keys and pay AWS for your emails."}{" "}
					<LinkHelp article="own-amazon-ses" className="whitespace-nowrap" />
				</p>
			</div>
			{ownSes.connected ? <OwnSesConnected ownSes={ownSes} /> : <FormConnect regions={regions} policy={policy} />}
		</section>
	);
}

function FormConnect({ regions, policy }) {
	const id = useId();
	const [, action, isPending] = useActionState(async (previous, formData) => {
		const result = await connectOwnSesAction(previous, formData);
		if (result?.error) toast.error(result.error);
		else toast.success("Connected. Add the records below to each domain next.");
		return result;
	}, null);

	return (
		<form action={action} className="flex flex-col gap-4 border-t border-border/60 p-4 sm:p-5">
			<details className="text-sm">
				<summary className="cursor-pointer text-muted-foreground hover:text-foreground">IAM policy for its user</summary>
				<div className="mt-2 flex items-start gap-2">
					<pre className="max-h-64 flex-1 overflow-auto rounded-lg bg-muted/60 p-3 font-mono text-xs">{policy}</pre>
					<ButtonCopy value={policy} label="Copy policy" />
				</div>
			</details>
			<div className="grid gap-3 sm:grid-cols-[10rem_minmax(0,1fr)_minmax(0,1fr)]">
				<label className="flex flex-col gap-1.5 text-sm font-medium" htmlFor={`${id}-region`}>
					Region
					<select
						id={`${id}-region`}
						name="region"
						defaultValue="us-east-1"
						className="h-10 rounded-md border border-input bg-transparent px-2 font-mono text-sm shadow-xs outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
					>
						{regions.map((region) => (
							<option key={region} value={region}>
								{region}
							</option>
						))}
					</select>
				</label>
				<label className="flex flex-col gap-1.5 text-sm font-medium" htmlFor={`${id}-key`}>
					Access key ID
					<Input id={`${id}-key`} name="accessKeyId" required autoComplete="off" spellCheck={false} className="h-10 font-mono" />
				</label>
				<label className="flex flex-col gap-1.5 text-sm font-medium" htmlFor={`${id}-secret`}>
					Secret access key
					<Input id={`${id}-secret`} name="secretAccessKey" type="password" required autoComplete="off" spellCheck={false} className="h-10 font-mono" />
				</label>
			</div>
			<Button type="submit" disabled={isPending} className="h-10 self-start sm:min-w-32">
				{isPending && <Loader2 className="animate-spin" />}
				Connect
			</Button>
		</form>
	);
}

function OwnSesConnected({ ownSes }) {
	const [isChecking, startChecking] = useTransition();

	function check() {
		startChecking(async () => {
			const result = await checkOwnSesAction();
			if (result?.error) return void toast.error(result.error);
			toast.success(STATUSES[result.status]?.label ?? "Checked");
		});
	}

	return (
		<>
			{ownSes.statusReason && (
				<p className="border-t border-border/60 bg-muted/40 px-4 py-3 text-sm text-pretty sm:px-5">{ownSes.statusReason}.</p>
			)}
			{ownSes.domains.map((domain) => (
				<div key={domain.domain} className="flex flex-col gap-3 border-t border-border/60 px-4 py-3.5 sm:px-5">
					<div className="flex items-center justify-between gap-3 text-sm">
						<span className="truncate font-mono">{domain.domain}</span>
						<TextStatus {...(domain.verified ? { label: "Verified", tone: "good" } : { label: "Waiting for DNS", tone: "wait" })} className="text-xs" />
					</div>
					{!domain.verified && domain.records.length > 0 && (
						<TableDnsRecords records={domain.records.map(({ type, name, value }) => ({ type, host: name, value }))} />
					)}
				</div>
			))}
			<div className="flex flex-wrap items-center gap-2 border-t border-border/60 px-4 py-3 sm:px-5">
				<Button type="button" variant="outline" size="sm" onClick={check} disabled={isChecking}>
					{isChecking ? <Loader2 className="animate-spin" /> : <RefreshCw />}
					Check again
				</Button>
				<DialogDisconnect />
			</div>
		</>
	);
}

function DialogDisconnect() {
	const [isOpen, setIsOpen] = useState(false);
	const [isPending, startTransition] = useTransition();

	function disconnect() {
		startTransition(async () => {
			const result = await disconnectOwnSesAction();
			if (result?.error) return void toast.error(result.error);
			setIsOpen(false);
			toast.success("Disconnected. Your emails go through Clicksender again.");
		});
	}

	return (
		<Dialog open={isOpen} onOpenChange={setIsOpen}>
			<DialogTrigger asChild>
				<Button type="button" variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground">
					Disconnect
				</Button>
			</DialogTrigger>
			<DialogContent className="sm:max-w-sm">
				<DialogHeader>
					<DialogTitle>Disconnect your Amazon SES?</DialogTitle>
					<DialogDescription>
						Your next emails go through Clicksender and count toward your plan. What Clicksender created in your AWS account is deleted, and
						your keys are forgotten.
					</DialogDescription>
				</DialogHeader>
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="outline">Cancel</Button>
					</DialogClose>
					<Button variant="destructive" onClick={disconnect} disabled={isPending} className="min-w-24">
						{isPending ? <Loader2 className="animate-spin" /> : "Disconnect"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
